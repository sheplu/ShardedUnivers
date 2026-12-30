import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Rect, contains } from '../src/common/geometry.ts';
import { type PlayerState } from '../src/common/protocol.ts';
import { PLAYER_SPEED, Sim } from '../src/shard/sim.ts';

const WORLD: Rect = { x: 0, y: 0, w: 1000, h: 1000 };
const LEFT: Rect = { x: 0, y: 0, w: 500, h: 1000 };
const player = (over: Partial<PlayerState> = {}): PlayerState => ({ id: 'p', name: 'P', x: 100, y: 100, dx: 0, dy: 0, score: 0, ...over });
function sim(rect: Rect, orbDensity = 0): Sim {
  const s = new Sim({ world: WORLD, orbDensity, id: 's1' });
  s.resize(rect);
  return s;
}

test('moves at the expected speed and stops at every edge of the world', () => {
  const s = sim(WORLD);
  s.adoptPlayer(player({ dx: 1 }));
  s.tick(0.5);
  assert.equal(s.players.get('p')!.x, 100 + PLAYER_SPEED / 2);
  for (const [dx, dy] of [[1, 1], [-1, -1], [1, -1], [-1, 1]] as const) {
    s.input('p', dx, dy);
    for (let i = 0; i < 200; i++) assert.deepEqual(s.tick(0.05).players, []);
    assert.ok(contains(WORLD, s.players.get('p')!));
  }
});

test('hands a player over as soon as it crosses the border, with its input and score', () => {
  const s = sim(LEFT);
  s.adoptPlayer(player({ x: 499.9, dx: 1, score: 7 }));
  const strays = s.tick(0.01);
  assert.equal(strays.players.length, 1);
  assert.deepEqual({ dx: strays.players[0]!.dx, score: strays.players[0]!.score }, { dx: 1, score: 7 });
  assert.equal(s.players.size, 0);
  assert.deepEqual(s.tick(0.01).players, []);
});

test('a player standing exactly on the border belongs to the other side', () => {
  const s = sim(LEFT);
  s.adoptPlayer(player({ x: 500 }));
  assert.equal(s.tick(0.05).players.length, 1);
});

test('picks up an orb once', () => {
  const s = sim(WORLD);
  s.adoptOrbs([{ id: 'o1', x: 105, y: 100 }, { id: 'o2', x: 900, y: 900 }]);
  s.takeOrbs();
  s.adoptPlayer(player());
  s.tick(0.05);
  s.tick(0.05);
  assert.equal(s.players.get('p')!.score, 1);
  assert.deepEqual(s.takeOrbs()?.map((o) => o.id), ['o2']);
  assert.equal(s.takeOrbs(), undefined);
});

test('shrinking gives up exactly what is outside, draining gives up everything', () => {
  const s = sim(WORLD);
  s.adoptPlayer(player({ id: 'l', x: 499 }));
  s.adoptPlayer(player({ id: 'r', x: 500 }));
  s.adoptOrbs([{ id: 'ol', x: 10, y: 10 }, { id: 'or', x: 700, y: 10 }]);
  const strays = s.resize(LEFT);
  assert.deepEqual([strays.players.map((p) => p.id), strays.orbs.map((o) => o.id)], [['r'], ['or']]);
  const rest = s.resize(null);
  assert.deepEqual([rest.players.map((p) => p.id), rest.orbs.map((o) => o.id)], [['l'], ['ol']]);
  assert.equal(s.players.size + s.orbs.size, 0);
});

test('fills a region at once only when asked, then refills slowly', () => {
  const s = new Sim({ world: WORLD, orbDensity: 50, id: 's1' });
  s.resize(WORLD, true);
  assert.equal(s.orbs.size, 50);
  // One chance in four per tick: a random value just below 0.25 always adds an orb, one just above never does.
  for (const [value, orbs] of [[0.24, 20], [0.26, 0]] as const) {
    const fresh = new Sim({ world: WORLD, orbDensity: 50, id: 's1', random: () => value });
    fresh.resize(WORLD);
    for (let i = 0; i < 20; i++) fresh.tick(0.05);
    assert.equal(fresh.orbs.size, orbs);
  }
});
