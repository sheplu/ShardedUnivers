import { type Cut, type Point, type Rect } from '../common/geometry.ts';
import { type Leaf, type RegionTree } from './regions.ts';

export interface Limits {
  splitAt: number;
  mergeAt: number;
  maxShards: number;
  minRegion: number;
  splitCooldownMs: number;
  mergeCooldownMs: number;
}

export type Action =
  | { kind: 'split'; leaf: Leaf }
  | { kind: 'merge'; keep: Leaf; retire: Leaf };

/** A cut that leaves less than this share of players on one side is only used when nothing better exists. */
const GOOD_BALANCE = 0.3;
/** Below this the split would not relieve anybody. */
const MIN_BALANCE = 0.1;

/** The cut on one axis that shares the players most evenly, in the middle of the gap between the two groups. */
function cutOn(axis: 'x' | 'y', rect: Rect, players: readonly Point[], minRegion: number) {
  const start = rect[axis];
  const size = axis === 'x' ? rect.w : rect.h;
  if (size < minRegion * 2) return null;
  const inside = (at: number): number => Math.min(Math.max(at, start + minRegion), start + size - minRegion);
  const sorted = players.map((p) => p[axis]).sort((a, b) => a - b);
  const total = sorted.length;
  // Moving the cut to the right only ever adds players to the first half. So the best whole number is either the first
  // one that has at least half of them before it, or the one just below. They differ when players share a position.
  const past = Math.floor(sorted[Math.ceil(total / 2) - 1]!) + 1;
  const [best] = [past, past - 1]
    .map((at) => {
      const before = sorted.filter((v) => v < inside(at)).length;
      return { before, balance: Math.min(before, total - before) / total };
    })
    .sort((a, b) => b.balance - a.balance);
  const { before, balance } = best!;
  if (balance === 0) return null;
  const at = inside(Math.round((sorted[before - 1]! + sorted[before]!) / 2));
  return { cut: { axis, at } satisfies Cut, balance };
}

/** Where to split a region so both halves get a fair share of its players, or null if no cut would help. */
export function chooseCut(rect: Rect, players: readonly Point[], minRegion: number): Cut | null {
  if (players.length < 2) return null;
  const axes = rect.w >= rect.h ? (['x', 'y'] as const) : (['y', 'x'] as const);
  const options = axes.map((axis) => cutOn(axis, rect, players, minRegion)).filter((o) => o !== null);
  const good = options.find((o) => o.balance >= GOOD_BALANCE);
  if (good) return good.cut;
  const best = options.sort((a, b) => b.balance - a.balance)[0];
  return best && best.balance >= MIN_BALANCE ? best.cut : null;
}

/** Picks the next change among healthy regions: relieve crowds first, then save containers. */
export function nextAction(
  tree: RegionTree,
  isLive: (leaf: Leaf) => boolean,
  playersIn: (leaf: Leaf) => readonly Point[],
  limits: Limits,
  now: number,
): Action | null {
  const leaves = tree.leaves();
  if (leaves.length < limits.maxShards) {
    const crowded = leaves
      .filter(isLive)
      .map((leaf) => ({ leaf, players: playersIn(leaf) }))
      .filter(({ leaf, players }) => players.length > limits.splitAt && now - leaf.changedAt >= limits.splitCooldownMs)
      .sort((a, b) => b.players.length - a.players.length);
    for (const { leaf, players } of crowded) {
      if (chooseCut(leaf.rect, players, limits.minRegion)) return { kind: 'split', leaf };
    }
  }

  const quiet = tree
    .siblings()
    .filter(([a, b]) => isLive(a) && isLive(b))
    .map(([a, b]) => ({ a, b, na: playersIn(a).length, nb: playersIn(b).length }))
    .filter(
      ({ a, b, na, nb }) => na + nb <= limits.mergeAt && now - Math.max(a.changedAt, b.changedAt) >= limits.mergeCooldownMs,
    )
    .sort((p, q) => p.na + p.nb - (q.na + q.nb))[0];
  if (!quiet) return null;
  // The busier shard stays, so fewer players have to move.
  return quiet.na >= quiet.nb
    ? { kind: 'merge', keep: quiet.a, retire: quiet.b }
    : { kind: 'merge', keep: quiet.b, retire: quiet.a };
}
