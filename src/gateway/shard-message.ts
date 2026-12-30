import { type Point } from '../common/geometry.ts';
import { type FromShard, type Orb, type PlayerState } from '../common/protocol.ts';

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null;
const isThing = (value: unknown): value is Fields & Point & { id: string } =>
  isObject(value) && typeof value.id === 'string' && Number.isFinite(value.x) && Number.isFinite(value.y);
const areOrbs = (value: unknown): value is Orb[] => Array.isArray(value) && value.every(isThing);
/** Only what the gateway reads: it already knows the name and has a newer input than the shard. */
const arePlayers = (value: unknown): value is PlayerState[] =>
  Array.isArray(value) && value.every((player) => isThing(player) && Number.isFinite(player.score));

/**
 * Checks a whole message before anything is changed by it. A bad value that got into the gateway's tables would only
 * fail later, for everybody. Throws if anything is wrong.
 */
export function parseShardMessage(text: string): FromShard {
  const msg: unknown = JSON.parse(text);
  if (!isObject(msg)) throw new Error('not a message');
  const { t, players, orbs, tickMs } = msg;
  if (t === 'drained') return { t };
  if (t === 'handoff' && arePlayers(players) && areOrbs(orbs)) return { t, players, orbs };
  if (t === 'snapshot' && arePlayers(players) && (orbs === undefined || areOrbs(orbs)) && typeof tickMs === 'number') {
    return { t, players, tickMs, ...(orbs && { orbs }) };
  }
  throw new Error('not a valid message');
}
