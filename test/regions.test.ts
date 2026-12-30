import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Rect, clampToWorld, contains } from '../src/common/geometry.ts';
import { RegionTree } from '../src/gateway/regions.ts';

const WORLD: Rect = { x: 0, y: 0, w: 3200, h: 2000 };

test('leaves tile the world through random splits and merges', () => {
  const tree = new RegionTree(WORLD, 0);
  let next = 1;
  tree.leaves()[0]!.shard = 's0';
  const cuts: number[] = [];
  for (let step = 0; step < 400; step++) {
    const pairs = tree.siblings();
    if (pairs.length && Math.random() < 0.4) {
      const [a, b] = pairs[Math.floor(Math.random() * pairs.length)]!;
      tree.merge(a, b, a.shard!, step);
    } else {
      const leaves = tree.leaves();
      const leaf = leaves[Math.floor(Math.random() * leaves.length)]!;
      const axis = leaf.rect.w >= leaf.rect.h ? 'x' : 'y';
      const size = axis === 'x' ? leaf.rect.w : leaf.rect.h;
      if (size < 20) continue;
      const at = Math.round(leaf.rect[axis] + size * (0.3 + Math.random() * 0.4));
      cuts.push(at);
      tree.split(leaf, { axis, at }, leaf.shard!, `s${next++}`, step);
    }
    const leaves = tree.leaves();
    const area = leaves.reduce((sum, leaf) => sum + leaf.rect.w * leaf.rect.h, 0);
    assert.equal(area, WORLD.w * WORLD.h);
    assert.equal(new Set(leaves.map((leaf) => leaf.shard)).size, leaves.length);
    const points = [
      { x: 0, y: 0 },
      clampToWorld(WORLD, { x: 9999, y: 9999 }),
      { x: Math.random() * WORLD.w, y: Math.random() * WORLD.h },
      { x: Math.min(cuts.at(-1) ?? 0, WORLD.w - 1), y: Math.min(cuts.at(-1) ?? 0, WORLD.h - 1) },
    ];
    for (const p of points) {
      const owners = leaves.filter((leaf) => contains(leaf.rect, p));
      assert.equal(owners.length, 1, `${JSON.stringify(p)} has ${owners.length} owners`);
      assert.equal(tree.find(p), owners[0]);
    }
  }
});

test('only siblings merge, and a replaced region cannot be changed again', () => {
  const tree = new RegionTree(WORLD, 0);
  const root = tree.leaves()[0]!;
  const [a, b] = tree.split(root, { axis: 'x', at: 1600 }, 's1', 's2', 1);
  const [b1, b2] = tree.split(b, { axis: 'y', at: 1000 }, 's2', 's3', 2);
  assert.throws(() => tree.merge(a, b1, 's1', 3));
  assert.throws(() => tree.split(b, { axis: 'y', at: 500 }, 's2', 's4', 3));
  assert.equal(tree.has(b), false);
  assert.deepEqual(tree.merge(b1, b2, 's3', 4).rect, b.rect);
  assert.equal(tree.siblings().length, 1);
});
