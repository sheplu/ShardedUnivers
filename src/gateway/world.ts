import { setTimeout as sleep } from 'node:timers/promises';
import { type WebSocket } from 'ws';
import { type Point, type Rect } from '../common/geometry.ts';
import {
  type EventInfo,
  type FromShard,
  type Orb,
  type PlayerState,
  type RegionInfo,
  type ToShard,
} from '../common/protocol.ts';
import { type Limits, chooseCut, nextAction } from './policy.ts';
import { type Leaf, RegionTree } from './regions.ts';
import { parseShardMessage } from './shard-message.ts';

/** Starts and stops the processes that run shards. In production these are containers. */
export interface Spawner {
  /** Resolves with a name to show to people. The shard then connects back with this id and token. */
  create(id: string, token: string): Promise<string>;
  /** Also valid while `create` is still running, and for a shard that is already gone. */
  remove(id: string): Promise<void>;
}

export interface WorldOptions {
  world: Rect;
  orbDensity: number;
  limits: Limits;
  spawner: Spawner;
  /** How long a new container may take to connect. */
  spawnTimeoutMs?: number;
  /** A shard that sends nothing for this long is considered dead. */
  silenceMs?: number;
  drainTimeoutMs?: number;
  retryDelayMs?: number;
  /** How often the map is checked for something to do. */
  reconcileMs?: number;
  log?: (text: string) => void;
}

interface Player {
  /** Last known state; dx and dy are the latest input the gateway saw. This is what recovery starts from. */
  state: PlayerState;
  /** The one shard that may simulate this player, or null while its region has none. */
  shard: string | null;
}

interface Link {
  id: string;
  container: string;
  ws: WebSocket;
  orbs: Orb[];
  tickMs: number;
  lastSeen: number;
  drain: NodeJS.Timeout | null;
}

const MAX_EVENTS = 40;
/** One shard may have to hold and report them all, many times per second. */
const MAX_ORBS = 10_000;

/**
 * Owns the map: which shard serves which region, and which shard holds which player.
 *
 * Every shard talks only to this class, over one ordered socket each. All ownership changes happen in synchronous
 * steps here, so there is always exactly one owner per player and no shard-to-shard protocol.
 */
export class World {
  readonly players = new Map<string, Player>();
  readonly events: EventInfo[] = [];
  #options: Required<WorldOptions>;
  #tree: RegionTree;
  #links = new Map<string, Link>();
  /** Orbs in regions that have no server right now. They wait here like the players do in their table. */
  #waitingOrbs: Orb[] = [];
  /** Whether the map got its first orbs. After that they are only moved around and refilled, never created in bulk. */
  #filled = false;
  #waiting = new Map<string, { token: string; connected: (link: Link) => void }>();
  #recovering = new Set<Leaf>();
  /** Shard a second container is being started for. */
  #splitting: string | null = null;
  #lastShard = 0;
  #lastPlayer = 0;
  #retryAt = 0;
  #lastReconcile = performance.now();
  #timer: NodeJS.Timeout | null = null;

  constructor(options: WorldOptions) {
    this.#options = {
      spawnTimeoutMs: 8_000,
      silenceMs: 3_000,
      drainTimeoutMs: 5_000,
      retryDelayMs: 2_000,
      reconcileMs: 250,
      log: () => {},
      ...options,
    };
    const { world, limits, orbDensity } = this.#options;
    if (limits.mergeAt >= limits.splitAt) throw new Error('MERGE_AT must be lower than SPLIT_AT');
    if (Math.min(world.w, world.h) < limits.minRegion * 2) throw new Error('the world is too small for MIN_REGION');
    if ((world.w * world.h * orbDensity) / 1e6 > MAX_ORBS) {
      throw new Error(`this world would have more than ${MAX_ORBS} orbs: lower ORB_DENSITY, WORLD_WIDTH or WORLD_HEIGHT`);
    }
    this.#tree = new RegionTree(world, performance.now());
  }

  start(): void {
    this.#lastReconcile = performance.now();
    this.#timer = setInterval(() => this.#reconcile(), this.#options.reconcileMs);
    this.#reconcile();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    this.#waiting.clear();
    for (const link of this.#links.values()) {
      if (link.drain) clearTimeout(link.drain);
      link.ws.terminate();
    }
    this.#links.clear();
  }

  /* ---- players ---- */

  join(name: string): string {
    const { world } = this.#options;
    // Never used again, or a message still on its way about somebody who left could be taken for a new player's. It is
    // not a secret either: what a player may do depends on its socket.
    const id = `p${++this.#lastPlayer}`;
    const at: Point = { x: world.x + Math.random() * world.w, y: world.y + Math.random() * world.h };
    const player: Player = { state: { id, name, ...at, dx: 0, dy: 0, score: 0 }, shard: null };
    this.players.set(id, player);
    this.#assign([player]);
    return id;
  }

  input(id: string, dx: number, dy: number): void {
    const player = this.players.get(id);
    if (!player) return;
    player.state.dx = dx;
    player.state.dy = dy;
    // If the player is on its way to another shard this one is lost, but `adopt` carries the state we just updated.
    this.#send(player.shard, { t: 'input', id, dx, dy });
  }

  leave(id: string): void {
    const player = this.players.get(id);
    if (!player) return;
    this.players.delete(id);
    this.#send(player.shard, { t: 'leave', id });
  }

  /* ---- what clients can see ---- */

  orbs(): Orb[] {
    return [...this.#links.values()].flatMap((link) => link.orbs).concat(this.#waitingOrbs);
  }

  regions(): RegionInfo[] {
    const { splitAt, minRegion } = this.#options.limits;
    const byShard = this.#playersByShard();
    return this.#tree.leaves().map((leaf) => {
      const link = this.#linkOf(leaf);
      const players = byShard.get(leaf.shard ?? '') ?? [];
      return {
        shard: leaf.shard,
        container: link?.container ?? null,
        live: link !== undefined,
        rect: leaf.rect,
        players: players.length,
        stuck: players.length > splitAt && !chooseCut(leaf.rect, players, minRegion),
        tickMs: link?.tickMs ?? 0,
      };
    });
  }

  activity(): string | null {
    if (this.#recovering.size) return 'Starting a server for a region that has none';
    if (this.#splitting) return `${this.#splitting} is crowded, starting a second server`;
    for (const link of this.#links.values()) if (link.drain) return `Moving players out of ${link.id}`;
    return null;
  }

  /* ---- shard sockets ---- */

  /** Accepts a shard connection if it is one we asked for and are still waiting for. */
  attachShard(ws: WebSocket, id: string, token: string): void {
    ws.on('error', () => ws.terminate());
    const waiting = this.#waiting.get(id);
    if (!waiting || waiting.token !== token) {
      ws.close(4001, 'unexpected shard');
      return;
    }
    this.#waiting.delete(id);
    const link: Link = { id, container: id, ws, orbs: [], tickMs: 0, lastSeen: performance.now(), drain: null };
    this.#links.set(id, link);
    ws.on('message', (data) => {
      // Once dropped, a shard has no say any more, even if its messages were already on their way.
      if (!this.#isCurrent(link)) return;
      try {
        this.#onMessage(link, parseShardMessage(String(data), this.#options.world));
      } catch (error) {
        // One broken shard must not take the whole world down with it.
        this.#drop(link, `sent something invalid: ${String(error)}`);
      }
    });
    ws.on('close', () => this.#drop(link, 'connection lost'));
    this.#send(id, { t: 'init', world: this.#options.world, orbDensity: this.#options.orbDensity });
    waiting.connected(link);
  }

  #onMessage(link: Link, msg: FromShard): void {
    if (msg.t !== 'drained' && msg.orbs?.length) this.#filled = true;
    switch (msg.t) {
      case 'snapshot':
        link.lastSeen = performance.now();
        link.tickMs = msg.tickMs;
        if (msg.orbs) link.orbs = msg.orbs;
        for (const seen of msg.players) this.#update(link, seen);
        break;
      case 'handoff': {
        const moving = msg.players.map((seen) => this.#update(link, seen)).filter((p) => p !== null);
        const gone = new Set(msg.orbs.map((orb) => orb.id));
        if (gone.size) link.orbs = link.orbs.filter((orb) => !gone.has(orb.id));
        this.#assign(moving, msg.orbs);
        break;
      }
      case 'drained':
        this.#drop(link, 'drained');
        break;
    }
  }

  /** Records what a shard says about a player, unless that shard does not own the player (any more). */
  #update(link: Link, seen: PlayerState): Player | null {
    const player = this.players.get(seen.id);
    if (!player || player.shard !== link.id) return null;
    player.state.x = seen.x;
    player.state.y = seen.y;
    player.state.score = seen.score;
    return player;
  }

  /** Gives players and orbs to whoever owns their position. Without a live owner, they wait here. */
  #assign(players: Player[], orbs: readonly Orb[] = []): void {
    const parcels = new Map<Link, { players: PlayerState[]; orbs: Orb[] }>();
    const parcelFor = (at: Point): { players: PlayerState[]; orbs: Orb[] } | null => {
      const link = this.#linkOf(this.#tree.find(at));
      if (!link) return null;
      let parcel = parcels.get(link);
      if (!parcel) parcels.set(link, (parcel = { players: [], orbs: [] }));
      return parcel;
    };
    for (const player of players) {
      player.shard = this.#tree.find(player.state).shard;
      parcelFor(player.state)?.players.push(player.state);
    }
    for (const orb of orbs) (parcelFor(orb)?.orbs ?? this.#waitingOrbs).push(orb);
    for (const [link, parcel] of parcels) {
      // Show the orbs at their new home at once instead of blinking until its next snapshot.
      if (parcel.orbs.length) link.orbs = [...link.orbs, ...parcel.orbs];
      this.#send(link.id, { t: 'adopt', ...parcel });
    }
  }

  /** The only way a shard stops being part of the world, whatever the reason. */
  #drop(link: Link, reason: string): void {
    if (!this.#isCurrent(link)) return;
    this.#links.delete(link.id);
    link.ws.terminate();
    if (link.drain) clearTimeout(link.drain);
    const leaf = this.#tree.leafOf(link.id);
    if (leaf) {
      leaf.shard = null;
      this.#log(`${link.id} is gone (${reason}), its region needs a new server`);
    }
    this.#assign([...this.players.values()].filter((player) => player.shard === link.id), link.orbs);
    void this.#remove(link.id);
  }

  /* ---- topology ---- */

  #reconcile(): void {
    const now = performance.now();
    const stalled = now - this.#lastReconcile > this.#options.reconcileMs + 1_000;
    this.#lastReconcile = now;
    for (const link of [...this.#links.values()]) {
      // If this process was the one asleep, shards had no chance to be heard: give them a fresh deadline.
      if (stalled) link.lastSeen = now;
      else if (now - link.lastSeen > this.#options.silenceMs) this.#drop(link, 'no answer');
    }
    if (now < this.#retryAt) return;

    for (const leaf of this.#tree.leaves()) {
      if (!this.#linkOf(leaf) && !this.#recovering.has(leaf)) void this.#recover(leaf);
    }
    if (this.#splitting) return;
    const byShard = this.#playersByShard();
    const action = nextAction(
      this.#tree,
      (leaf) => this.#linkOf(leaf) !== undefined,
      (leaf) => byShard.get(leaf.shard ?? '') ?? [],
      this.#options.limits,
      now,
    );
    if (action?.kind === 'split') void this.#split(action.leaf);
    if (action?.kind === 'merge') this.#merge(action.keep, action.retire);
  }

  async #recover(leaf: Leaf): Promise<void> {
    this.#recovering.add(leaf);
    try {
      const link = await this.#startShard();
      leaf.shard = link.id;
      leaf.changedAt = performance.now();
      this.#send(link.id, { t: 'resize', rect: leaf.rect, fillOrbs: !this.#filled });
      const orbs = this.#waitingOrbs;
      this.#waitingOrbs = [];
      this.#assign([...this.players.values()].filter((player) => player.shard === null), orbs);
      const whole = this.#tree.leaves().length === 1;
      this.#log(`${link.id} now serves ${whole ? 'the whole map' : 'the region that had no server'}`);
    } catch (error) {
      this.#failed(error);
    } finally {
      this.#recovering.delete(leaf);
    }
  }

  async #split(leaf: Leaf): Promise<void> {
    const { limits } = this.#options;
    const from = leaf.shard;
    this.#splitting = from;
    const startedAt = performance.now();
    try {
      const link = await this.#startShard();
      // The old shard kept serving everybody meanwhile, so look again before changing anything.
      const old = this.#linkOf(leaf);
      const crowd = [...this.players.values()].filter((p) => p.shard === from).map((p) => p.state);
      const cut = chooseCut(leaf.rect, crowd, limits.minRegion);
      if (!this.#tree.has(leaf) || !old || old.id !== from || crowd.length <= limits.mergeAt || !cut) {
        this.#log(`${from} no longer needs to split, ${link.id} is not used`);
        this.#drop(link, 'not needed');
        return;
      }
      const [first, second] = this.#tree.split(leaf, cut, old.id, link.id, performance.now());
      // Even if the old shard has not said so yet.
      this.#filled = true;
      this.#send(link.id, { t: 'resize', rect: second.rect, fillOrbs: false });
      this.#send(old.id, { t: 'resize', rect: first.rect, fillOrbs: false });
      const took = Math.round(performance.now() - startedAt);
      this.#log(`${from} had ${crowd.length} players: split with ${link.id} in ${took} ms`);
    } catch (error) {
      this.#failed(error);
    } finally {
      this.#splitting = null;
    }
  }

  #merge(keep: Leaf, retire: Leaf): void {
    const survivor = this.#linkOf(keep);
    const leaving = this.#linkOf(retire);
    if (!survivor || !leaving) return;
    const merged = this.#tree.merge(keep, retire, survivor.id, performance.now());
    this.#send(survivor.id, { t: 'resize', rect: merged.rect, fillOrbs: false });
    this.#send(leaving.id, { t: 'resize', rect: null, fillOrbs: false });
    leaving.drain = setTimeout(() => this.#drop(leaving, 'too slow to hand over'), this.#options.drainTimeoutMs);
    this.#log(`${survivor.id} takes over from ${leaving.id}, both were quiet`);
  }

  /** Starts a shard and waits until it is connected. It serves nothing until it gets a region. */
  async #startShard(): Promise<Link> {
    const id = `s${++this.#lastShard}`;
    const token = crypto.randomUUID();
    let timer: NodeJS.Timeout | undefined;
    const connected = new Promise<Link>((resolve) => this.#waiting.set(id, { token, connected: resolve }));
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${id} did not connect in time`)), this.#options.spawnTimeoutMs);
      // Not a reason to keep a stopped gateway running.
      timer.unref();
    });
    try {
      const [link, container] = await Promise.race([
        Promise.all([connected, this.#options.spawner.create(id, token)]),
        timeout,
      ]);
      if (!this.#isCurrent(link)) throw new Error(`${id} stopped right after it started`);
      link.container = container;
      return link;
    } catch (error) {
      this.#waiting.delete(id);
      const link = this.#links.get(id);
      if (link) this.#drop(link, 'start failed');
      else void this.#remove(id);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Tries until it works: a frozen container never stops by itself, even when nobody talks to it any more. */
  async #remove(id: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.#options.spawner.remove(id);
      } catch (error) {
        if (attempt === 1) this.#log(`could not remove ${id} yet, trying again: ${String(error)}`);
      }
      await sleep(this.#options.retryDelayMs, undefined, { ref: false });
      if (!this.#timer) return;
    }
  }

  #failed(error: unknown): void {
    this.#retryAt = performance.now() + this.#options.retryDelayMs;
    this.#log(`could not start a server: ${error instanceof Error ? error.message : String(error)}`);
  }

  /* ---- helpers ---- */

  #isCurrent(link: Link): boolean {
    return this.#links.get(link.id) === link;
  }

  #linkOf(leaf: Leaf): Link | undefined {
    return leaf.shard === null ? undefined : this.#links.get(leaf.shard);
  }

  #playersByShard(): Map<string, PlayerState[]> {
    const out = new Map<string, PlayerState[]>();
    for (const { shard, state } of this.players.values()) {
      if (shard === null) continue;
      const list = out.get(shard);
      if (list) list.push(state);
      else out.set(shard, [state]);
    }
    return out;
  }

  #send(shard: string | null, msg: ToShard): void {
    const link = shard === null ? undefined : this.#links.get(shard);
    if (link) link.ws.send(JSON.stringify(msg), () => {});
  }

  #log(text: string): void {
    this.events.unshift({ at: Date.now(), text });
    this.events.length = Math.min(this.events.length, MAX_EVENTS);
    this.#options.log(text);
  }
}
