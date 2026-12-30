import { type Point, type Rect } from './geometry.ts';

export interface PlayerState {
  id: string;
  name: string;
  x: number;
  y: number;
  /** Direction the player is pushing, each between -1 and 1. */
  dx: number;
  dy: number;
  score: number;
}

export interface Orb {
  id: string;
  x: number;
  y: number;
}

/* ---- gateway <-> shard, one ordered WebSocket per shard ---- */

export type ToShard =
  /** Always first: the constants of this world. */
  | { t: 'init'; world: Rect; orbDensity: number }
  /** Serve this rectangle from now on; null means hand everything over and answer `drained`. */
  | { t: 'resize'; rect: Rect | null; fillOrbs: boolean }
  | { t: 'adopt'; players: PlayerState[]; orbs: Orb[] }
  | { t: 'input'; id: string; dx: number; dy: number }
  | { t: 'leave'; id: string };

export type FromShard =
  /** Position and score of every player here. `orbs` is the full list, sent only when it changed. */
  | { t: 'snapshot'; players: PlayerState[]; orbs?: Orb[]; tickMs: number }
  /** These left this shard's region and are no longer simulated here. */
  | { t: 'handoff'; players: PlayerState[]; orbs: Orb[] }
  | { t: 'drained' };

/* ---- player <-> gateway ---- */

/** Close code for a player who tries to join when there is no room. */
export const WORLD_FULL = 4003;

export type FromPlayer =
  | { t: 'join'; name: string }
  | { t: 'input'; dx: number; dy: number }
  /** Ask for the whole map instead of only what is near the player. */
  | { t: 'watch' };

export interface RegionInfo {
  shard: string | null;
  container: string | null;
  live: boolean;
  rect: Rect;
  players: number;
  /** Over the limit, but too small or too crowded in one point to be cut again. */
  stuck: boolean;
  tickMs: number;
}

export interface EventInfo {
  at: number;
  text: string;
}

export interface Status {
  t: 'status';
  players: number;
  regions: RegionInfo[];
  /** What the gateway is doing right now, if anything. */
  activity: string | null;
  events: EventInfo[];
  limits: { splitAt: number; mergeAt: number; maxShards: number };
  bots: BotOrders & { max: number };
}

/** What the bots service should be doing. It polls the gateway for this. */
export interface BotOrders {
  /** Goes up with every order, to tell an old status from a new one. */
  revision: number;
  count: number;
  /** Where to crowd together, or null to roam the whole map. */
  gather: Point | null;
}

/** [id, name, x, y, score] */
export type PlayerView = [string, string, number, number, number];
/** [x, y] */
export type OrbView = [number, number];

export type ToPlayer =
  | { t: 'welcome'; world: Rect; speed: number }
  | { t: 'joined'; id: string }
  | { t: 'state'; players: PlayerView[]; orbs: OrbView[] }
  | Status;
