import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Point, type Rect, contains, cutRect } from '../src/common/geometry.ts';
import { type Limits, chooseCut, nextAction } from '../src/gateway/policy.ts';
import { type Leaf, RegionTree } from '../src/gateway/regions.ts';

const WORLD: Rect = { x: 0, y: 0, w: 3200, h: 2000 };
const LIMITS: Limits = { splitAt: 40, mergeAt: 20, maxShards: 4, minRegion: 160, splitCooldownMs: 100, mergeCooldownMs: 500 };
const spread = (n: number, r: Rect = WORLD): Point[] =>
  Array.from({ length: n }, (_, i) => ({ x: r.x + ((i + 0.5) / n) * r.w, y: r.y + (((i * 7) % n) / n) * r.h }));
const share = (r: Rect, cut: NonNullable<ReturnType<typeof chooseCut>>, players: Point[]): number =>
  Math.min(...cutRect(r, cut).map((half) => players.filter((p) => contains(half, p)).length)) / players.length;

test('a cut follows the players, not the middle of the map', () => {
  const players = spread(40, { x: 0, y: 0, w: 800, h: 2000 });
  const cut = chooseCut(WORLD, players, 160)!;
  assert.equal(cut.axis, 'x');
  assert.ok(cut.at < 500, `cut at ${cut.at}`);
  assert.equal(share(WORLD, cut, players), 0.5);
});

test('uses the other axis when the longer one cannot separate the players', () => {
  const column = Array.from({ length: 40 }, (_, i) => ({ x: 1000, y: i * 50 }));
  assert.equal(chooseCut(WORLD, column, 160)!.axis, 'y');
});

test('takes the better axis when both are poor', () => {
  // 38 players in a corner no cut can enter, some to the right, more below.
  const players = [
    ...Array.from({ length: 30 }, () => ({ x: 10, y: 10 })),
    ...Array.from({ length: 5 }, () => ({ x: 3000, y: 10 })),
    ...Array.from({ length: 8 }, () => ({ x: 10, y: 1900 })),
  ];
  assert.equal(chooseCut(WORLD, players, 160)!.axis, 'y');
});

test('never makes a region smaller than the minimum and gives up on a crowd in one point', () => {
  const corner = Array.from({ length: 50 }, (_, i) => ({ x: i, y: i }));
  assert.equal(chooseCut(WORLD, corner, 160), null);
  assert.equal(chooseCut(WORLD, Array.from({ length: 50 }, () => ({ x: 900, y: 900 })), 160), null);
  assert.equal(chooseCut({ x: 0, y: 0, w: 300, h: 300 }, spread(50, { x: 0, y: 0, w: 300, h: 300 }), 160), null);
  assert.equal(chooseCut({ x: 0, y: 0, w: 300, h: 330 }, spread(50, { x: 0, y: 0, w: 300, h: 330 }), 160)?.axis, 'y');
  assert.equal(chooseCut(WORLD, [], 160), null);
});

test('separates two groups that each stand in one point', () => {
  for (const [left, right] of [[22, 21], [21, 22], [21, 20], [30, 11]] as const) {
    const players = [
      ...Array.from({ length: left }, () => ({ x: 1000, y: 500 })),
      ...Array.from({ length: right }, () => ({ x: 1600, y: 500 })),
    ];
    assert.deepEqual(chooseCut(WORLD, players, 160), { axis: 'x', at: 1300 }, `${left} and ${right}`);
  }
});

test('no whole number would have been a better place to cut', () => {
  const area: Rect = { x: 100, y: 0, w: 60, h: 10 };
  for (let round = 0; round < 500; round++) {
    // Few different positions, so that many players share one.
    const spots = Array.from({ length: 1 + Math.floor(Math.random() * 6) }, () => area.x + Math.random() * area.w);
    const players = Array.from({ length: 2 + Math.floor(Math.random() * 12) }, () => ({
      x: spots[Math.floor(Math.random() * spots.length)]!,
      y: 5,
    }));
    const best = Math.max(...Array.from({ length: 41 }, (_, i) => share(area, { axis: 'x', at: 110 + i }, players)));
    const cut = chooseCut(area, players, 10);
    const got = cut ? share(area, cut, players) : 0;
    assert.ok(cut === null || (cut.at >= 110 && cut.at <= 150));
    assert.equal(got, best < 0.1 ? 0 : best, JSON.stringify({ players, cut }));
  }
});

function setup(counts: number[]): { tree: RegionTree; next: (now: number, dead?: string) => ReturnType<typeof nextAction> } {
  const tree = new RegionTree(WORLD, 0);
  tree.leaves()[0]!.shard = 's0';
  for (let i = 1; i < counts.length; i++) {
    const leaf = tree.leaves().at(-1)!;
    tree.split(leaf, { axis: 'x', at: leaf.rect.x + leaf.rect.w / 2 }, leaf.shard!, `s${i}`, 0);
  }
  const playersIn = (leaf: Leaf): Point[] => spread(counts[Number(leaf.shard!.slice(1))]!, leaf.rect);
  return { tree, next: (now, dead) => nextAction(tree, (leaf) => leaf.shard !== dead, playersIn, LIMITS, now) };
}

test('splits only above the threshold, after the cooldown, and most crowded first', () => {
  assert.equal(setup([40]).next(1_000), null);
  assert.equal(setup([41]).next(50), null);
  assert.equal(setup([41]).next(1_000)?.kind, 'split');
  const action = setup([50, 90]).next(1_000);
  assert.equal(action?.kind === 'split' && action.leaf.shard, 's1');
});

test('respects the maximum number of shards', () => {
  assert.equal(setup([90, 90, 90, 90]).next(1_000), null);
});

test('merges quiet siblings into the busier one, after a longer cooldown', () => {
  assert.equal(setup([5, 9]).next(200), null);
  const action = setup([5, 9]).next(1_000);
  assert.equal(action?.kind === 'merge' && action.keep.shard, 's1');
  assert.equal(setup([11, 10]).next(1_000), null);
});

test('a dead region is neither split nor merged', () => {
  assert.equal(setup([90]).next(1_000, 's0'), null);
  assert.equal(setup([5, 9]).next(1_000, 's0'), null);
});

test('the two halves of a fresh split are too busy to merge back', () => {
  const players = spread(41);
  const cut = chooseCut(WORLD, players, 160)!;
  const tree = new RegionTree(WORLD, 0);
  tree.split(tree.leaves()[0]!, cut, 's0', 's1', 0);
  const action = nextAction(tree, () => true, (leaf) => players.filter((p) => contains(leaf.rect, p)), LIMITS, 1e6);
  assert.equal(action, null);
});
