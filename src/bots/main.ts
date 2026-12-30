import { WebSocket } from 'ws';
import { envString } from '../common/config.ts';
import { type Point, type Rect } from '../common/geometry.ts';
import { type BotOrders, type FromPlayer, type ToPlayer, WORLD_FULL } from '../common/protocol.ts';

/** How far around the gathering point each bot picks its own spot. A crowd on one exact point could not be split. */
const GATHER_RADIUS = 400;
/** How far from its spot a gathered bot goes for an orb. */
const ROAM_RADIUS = 120;
const STEER_MS = 200;
const JOINS_PER_POLL = 15;
const POLL_MS = 250;
/** Updates come many times per second. A bot that hears nothing for this long is not in the world, whatever its socket says. */
const SILENCE_MS = 10_000;
/** How long to wait before asking again when the world is full. */
const FULL_MS = 5_000;

const gatewayUrl = envString('GATEWAY_URL');
let orders: BotOrders = { revision: 0, count: 0, gather: null };
let joinAgainAt = 0;

/** A simulated person: a real player socket, using only what a real player receives. */
class Bot {
  readonly ws: WebSocket;
  #id: string | null = null;
  #world: Rect | null = null;
  #target: Point | null = null;
  #steeredAt = 0;
  /** When the gateway last said anything, or when this bot started to connect. */
  heardAt = performance.now();
  /** Own spot in a gathered crowd, evenly spread over a disc. */
  readonly #spot: Point;

  constructor(name: string) {
    const angle = Math.random() * Math.PI * 2;
    const radius = GATHER_RADIUS * Math.sqrt(Math.random());
    this.#spot = { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius };
    this.ws = new WebSocket(`${gatewayUrl.replace(/^http/, 'ws')}/play`, { perMessageDeflate: false });
    this.ws.on('open', () => this.#send({ t: 'join', name }));
    this.ws.on('message', (data) => this.#onMessage(JSON.parse(String(data)) as ToPlayer));
    this.ws.on('error', () => this.ws.terminate());
    this.ws.on('close', (code) => {
      bots.delete(this);
      if (code === WORLD_FULL) joinAgainAt = performance.now() + FULL_MS;
    });
  }

  #send(msg: FromPlayer): void {
    this.ws.send(JSON.stringify(msg), () => {});
  }

  #onMessage(msg: ToPlayer): void {
    this.heardAt = performance.now();
    if (msg.t === 'welcome') this.#world = msg.world;
    if (msg.t === 'joined') this.#id = msg.id;
    if (msg.t !== 'state' || performance.now() - this.#steeredAt < STEER_MS) return;
    const me = msg.players.find((p) => p[0] === this.#id);
    if (!me) return;
    this.#steeredAt = performance.now();
    const at = { x: me[2], y: me[3] };
    const orbs = msg.orbs.map(([x, y]) => ({ x, y }));
    const goal = this.#chooseGoal(at, orbs);
    const distance = Math.hypot(goal.x - at.x, goal.y - at.y);
    this.#send({ t: 'input', dx: (goal.x - at.x) / Math.max(distance, 1), dy: (goal.y - at.y) / Math.max(distance, 1) });
  }

  #chooseGoal(at: Point, orbs: Point[]): Point {
    const far = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);
    const nearest = (list: Point[]): Point | undefined => list.sort((a, b) => far(a, at) - far(b, at))[0];
    if (orders.gather) {
      const home = this.#inWorld({ x: orders.gather.x + this.#spot.x, y: orders.gather.y + this.#spot.y });
      return nearest(orbs.filter((orb) => far(orb, home) < ROAM_RADIUS)) ?? home;
    }
    const close = nearest(orbs.filter((orb) => far(orb, at) < 150));
    if (close) return close;
    if (!this.#target || far(this.#target, at) < 40 || Math.random() < 0.01) {
      const world = this.#world!;
      this.#target = { x: world.x + Math.random() * world.w, y: world.y + Math.random() * world.h };
    }
    return this.#target;
  }

  #inWorld(p: Point): Point {
    const world = this.#world!;
    return {
      x: Math.min(Math.max(p.x, world.x + 10), world.x + world.w - 10),
      y: Math.min(Math.max(p.y, world.y + 10), world.y + world.h - 10),
    };
  }
}

const bots = new Set<Bot>();
let named = 0;

async function poll(): Promise<void> {
  try {
    const res = await fetch(`${gatewayUrl}/api/bots`, { signal: AbortSignal.timeout(2_000) });
    if (res.ok) orders = (await res.json()) as BotOrders;
  } catch {
    // The gateway is starting or restarting: keep the last orders and try again.
  }
  for (const bot of bots) if (performance.now() - bot.heardAt > SILENCE_MS) bot.ws.terminate();
  const joins = performance.now() < joinAgainAt ? 0 : JOINS_PER_POLL;
  for (let i = 0; i < joins && bots.size < orders.count; i++) bots.add(new Bot(`bot-${++named}`));
  for (const bot of [...bots].slice(orders.count)) bot.ws.terminate();
  setTimeout(() => void poll(), POLL_MS);
}

void poll();
console.log('bots ready');
