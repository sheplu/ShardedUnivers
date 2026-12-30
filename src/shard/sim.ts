import { type Point, type Rect, clampToWorld, contains } from '../common/geometry.ts';
import { type Orb, type PlayerState } from '../common/protocol.ts';

export const PLAYER_SPEED = 220;
export const PICKUP_RADIUS = 18;
const REFILL_PER_SECOND = 5;

export interface SimOptions {
  world: Rect;
  /** Orbs per million square units. */
  orbDensity: number;
  /** Prefix for orb ids, unique per shard. */
  id: string;
  random?: () => number;
}

export interface Strays {
  players: PlayerState[];
  orbs: Orb[];
}

/** Everything that lives in one region of the map. Knows nothing about sockets or other shards. */
export class Sim {
  readonly players = new Map<string, PlayerState>();
  readonly orbs = new Map<string, Orb>();
  #rect: Rect | null = null;
  #options: SimOptions;
  #random: () => number;
  #orbCount = 0;
  /** Set when the orb list changed since the last call to takeOrbs. */
  #orbsChanged = true;

  constructor(options: SimOptions) {
    this.#options = options;
    this.#random = options.random ?? Math.random;
  }

  get rect(): Rect | null {
    return this.#rect;
  }

  /** Changes the region served. Returns what no longer belongs here; null means give up everything. */
  resize(rect: Rect | null, fillOrbs = false): Strays {
    this.#rect = rect;
    if (rect && fillOrbs) while (this.orbs.size < this.#orbTarget(rect)) this.#addOrb(rect);
    return this.#takeStrays(true);
  }

  adoptPlayer(player: PlayerState): void {
    this.players.set(player.id, { ...player });
  }

  adoptOrbs(orbs: readonly Orb[]): void {
    for (const orb of orbs) this.orbs.set(orb.id, orb);
    if (orbs.length) this.#orbsChanged = true;
  }

  input(id: string, dx: number, dy: number): void {
    const player = this.players.get(id);
    if (!player) return;
    player.dx = dx;
    player.dy = dy;
  }

  leave(id: string): void {
    this.players.delete(id);
  }

  /** Advances the region and returns the players that walked out of it. */
  tick(seconds: number): Strays {
    const rect = this.#rect;
    if (!rect) return { players: [], orbs: [] };
    for (const player of this.players.values()) {
      const p = clampToWorld(this.#options.world, {
        x: player.x + player.dx * PLAYER_SPEED * seconds,
        y: player.y + player.dy * PLAYER_SPEED * seconds,
      });
      player.x = p.x;
      player.y = p.y;
      for (const orb of this.orbs.values()) {
        if (Math.hypot(orb.x - p.x, orb.y - p.y) > PICKUP_RADIUS) continue;
        this.orbs.delete(orb.id);
        this.#orbsChanged = true;
        player.score += 1;
      }
    }
    // Refill slowly: a freshly split shard must not refill before its share of orbs arrives.
    if (this.orbs.size < this.#orbTarget(rect) && this.#random() < REFILL_PER_SECOND * seconds) this.#addOrb(rect);
    return this.#takeStrays(false);
  }

  /** The full orb list if it changed since the last call. */
  takeOrbs(): Orb[] | undefined {
    if (!this.#orbsChanged) return undefined;
    this.#orbsChanged = false;
    return [...this.orbs.values()];
  }

  #orbTarget(rect: Rect): number {
    return Math.round((rect.w * rect.h * this.#options.orbDensity) / 1e6);
  }

  #addOrb(rect: Rect): void {
    const at: Point = { x: rect.x + this.#random() * rect.w, y: rect.y + this.#random() * rect.h };
    const p = clampToWorld(this.#options.world, { x: Math.round(at.x), y: Math.round(at.y) });
    if (!contains(rect, p)) return;
    const id = `${this.#options.id}-${++this.#orbCount}`;
    this.orbs.set(id, { id, ...p });
    this.#orbsChanged = true;
  }

  #takeStrays(withOrbs: boolean): Strays {
    const rect = this.#rect;
    const out: Strays = { players: [], orbs: [] };
    for (const player of this.players.values()) {
      if (rect && contains(rect, player)) continue;
      this.players.delete(player.id);
      out.players.push(player);
    }
    if (!withOrbs) return out;
    for (const orb of this.orbs.values()) {
      if (rect && contains(rect, orb)) continue;
      this.orbs.delete(orb.id);
      this.#orbsChanged = true;
      out.orbs.push(orb);
    }
    return out;
  }
}
