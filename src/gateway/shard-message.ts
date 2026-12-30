import { type Point, type Rect, contains } from '../common/geometry.ts';
import { type FromShard, type Orb, type PlayerState } from '../common/protocol.ts';

type Fields = Record<string, unknown>;
type Thing = Fields & Point & { id: string };

const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null;

/** A list of things that each have their own id and a place on the map. */
function areThings(value: unknown, world: Rect): value is Thing[] {
  if (!Array.isArray(value)) return false;
  const onMap = value.every(
    (v) => isObject(v) && typeof v.id === 'string' && typeof v.x === 'number' && typeof v.y === 'number' && contains(world, v as Thing),
  );
  return onMap && new Set(value.map((v: Thing) => v.id)).size === value.length;
}

/**
 * Checks a whole message before anything is changed by it. A bad value that got into the gateway's tables would only
 * fail later, for everybody. Throws if anything is wrong. Of a player it checks what the gateway reads: it already knows
 * the name and has a newer input than the shard.
 */
export function parseShardMessage(text: string, world: Rect): FromShard {
  const msg: unknown = JSON.parse(text);
  if (!isObject(msg)) throw new Error('not a message');
  const arePlayers = (value: unknown): value is PlayerState[] =>
    areThings(value, world) && value.every((player) => Number.isFinite(player.score));
  const areOrbs = (value: unknown): value is Orb[] => areThings(value, world);
  const { t, players, orbs, tickMs } = msg;
  if (t === 'drained') return { t };
  if (t === 'handoff' && arePlayers(players) && areOrbs(orbs)) return { t, players, orbs };
  if (t === 'snapshot' && arePlayers(players) && (orbs === undefined || areOrbs(orbs))) {
    if (typeof tickMs === 'number' && Number.isFinite(tickMs)) return { t, players, tickMs, ...(orbs && { orbs }) };
  }
  throw new Error('not a valid message');
}
