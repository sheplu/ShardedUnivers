import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { type TestContext, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { type WebSocket } from 'ws';
import { type FromShard, type Orb, type PlayerState, type ToShard } from '../src/common/protocol.ts';
import { type Limits } from '../src/gateway/policy.ts';
import { World } from '../src/gateway/world.ts';

/* Shards driven by hand, so every message arrives exactly when a test wants it to. */

const LIMITS: Limits = { splitAt: 4, mergeAt: 2, maxShards: 8, minRegion: 100, splitCooldownMs: 0, mergeCooldownMs: 0 };

class PuppetShard extends EventEmitter {
  readonly id: string;
  readonly got: ToShard[] = [];
  open = true;

  constructor(id: string) {
    super();
    this.id = id;
  }

  send(data: string): void {
    this.got.push(JSON.parse(data) as ToShard);
  }

  close(): void {
    this.terminate();
  }

  terminate(): void {
    if (!this.open) return;
    this.open = false;
    this.emit('close');
  }

  say(msg: FromShard): void {
    this.emit('message', JSON.stringify(msg));
  }

  /** Players this shard would be simulating, from the messages it got and what it already handed off. */
  adopted(): PlayerState[] {
    return this.got.filter((m) => m.t === 'adopt').flatMap((m) => m.players);
  }

  ids(): string[] {
    return this.adopted().map((p) => p.id);
  }

  resizes(): (Extract<ToShard, { t: 'resize' }>['rect'])[] {
    return this.got.filter((m) => m.t === 'resize').map((m) => m.rect);
  }
}

interface Setup {
  world: World;
  shards: Map<string, PuppetShard>;
  removed: string[];
  /** When `connect` is false, new shards are requested but do not connect until `connect` is called. */
  auto: { connect: boolean; remove: boolean };
  connect: (id: string) => PuppetShard;
  shard: (id: string) => Promise<PuppetShard>;
  joinAt: (x: number, y?: number) => string;
}

function setup(t: TestContext, { silenceMs = 60_000, connectFirst = true } = {}): Setup {
  const shards = new Map<string, PuppetShard>();
  const tokens = new Map<string, string>();
  const removed: string[] = [];
  const auto = { connect: connectFirst, remove: true };
  const connect = (id: string): PuppetShard => {
    const shard = new PuppetShard(id);
    shards.set(id, shard);
    world.attachShard(shard as unknown as WebSocket, id, tokens.get(id)!);
    return shard;
  };
  const world = new World({
    world: { x: 0, y: 0, w: 1000, h: 1000 },
    orbDensity: 0,
    limits: LIMITS,
    spawner: {
      create: async (id, token) => {
        tokens.set(id, token);
        if (auto.connect) queueMicrotask(() => connect(id));
        return `container-${id}`;
      },
      remove: async (id) => {
        if (!auto.remove) throw new Error('spawner is away');
        removed.push(id);
      },
    },
    spawnTimeoutMs: 150,
    silenceMs,
    drainTimeoutMs: 100,
    retryDelayMs: 20,
    reconcileMs: 5,
  });
  t.after(() => world.stop());
  world.start();
  return {
    world,
    shards,
    removed,
    auto,
    connect,
    shard: async (id) => {
      await until(() => shards.has(id) && shards.get(id)!.resizes().length > 0, `${id} has a region`);
      return shards.get(id)!;
    },
    joinAt: (x, y = 500) => {
      const { random } = Math;
      const values = [x / 1000, y / 1000];
      Math.random = () => values.shift() ?? random();
      try {
        return world.join('P');
      } finally {
        Math.random = random;
      }
    },
  };
}

async function until(done: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (done()) return;
    await sleep(5);
  }
  assert.fail(`timed out waiting: ${what}`);
}

const state = (s: Setup, id: string, over: Partial<PlayerState> = {}): PlayerState => ({ ...s.world.players.get(id)!.state, ...over });
const handoff = (players: PlayerState[], orbs: Orb[] = []): FromShard => ({ t: 'handoff', players, orbs });
const snapshot = (players: PlayerState[], orbs?: Orb[]): FromShard => ({ t: 'snapshot', players, tickMs: 0, ...(orbs && { orbs }) });
const orb = (id: string, x: number): Orb => ({ id, x, y: 10 });
const byId = (orbs: Orb[]): Orb[] => orbs.toSorted((a, b) => a.id.localeCompare(b.id));
/** Orbs a shard was given. */
const given = (shard: PuppetShard): Orb[] => byId(shard.got.filter((m) => m.t === 'adopt').flatMap((m) => m.orbs));
const fills = (shard: PuppetShard): boolean[] => shard.got.filter((m) => m.t === 'resize').map((m) => m.fillOrbs);

/** Two regions cut at x = 500: s1 on the left, s2 on the right, all handoffs done. */
async function twoShards(s: Setup): Promise<{ s1: PuppetShard; s2: PuppetShard; left: string[]; right: string[] }> {
  const s1 = await s.shard('s1');
  const left = [100, 200, 400].map((x) => s.joinAt(x));
  const right = [600, 800, 900].map((x) => s.joinAt(x));
  const s2 = await s.shard('s2');
  s1.say(handoff(right.map((id) => state(s, id))));
  assert.deepEqual(s2.ids(), right);
  return { s1, s2, left, right };
}

test('players who join before any server exists are adopted by the first one', async (t) => {
  const s = setup(t, { connectFirst: false });
  const id = s.joinAt(300);
  assert.equal(s.world.players.get(id)!.shard, null);
  await sleep(20);
  s.connect('s1');
  const s1 = await s.shard('s1');
  assert.deepEqual(s1.ids(), [id]);
  assert.equal(s1.got[0]!.t, 'init');
  assert.equal(s1.got[1]!.t, 'resize');
});

test('a split cuts the region in two, and the old shard is only told to resize', async (t) => {
  const s = setup(t);
  const { s1, s2, left, right } = await twoShards(s);
  assert.deepEqual(s1.resizes().at(-1), { x: 0, y: 0, w: 500, h: 1000 });
  assert.deepEqual(s2.resizes(), [{ x: 500, y: 0, w: 500, h: 1000 }]);
  assert.deepEqual(s1.ids(), [...left, ...right], 'nobody was adopted by s1 a second time');
  assert.deepEqual(s.world.regions().map((r) => [r.shard, r.players]), [['s1', 3], ['s2', 3]]);
});

test('orbs move to the shard that owns their position and never show twice', async (t) => {
  const s = setup(t);
  const { s1, s2 } = await twoShards(s);
  const [here, there] = [{ id: 's1-1', x: 10, y: 10 }, { id: 's1-2', x: 510, y: 10 }];
  s1.say({ t: 'snapshot', players: [], orbs: [here, there], tickMs: 0 });
  s1.say(handoff([], [there]));
  assert.deepEqual(s2.got.at(-1), { t: 'adopt', players: [], orbs: [there] });
  assert.deepEqual(s.world.orbs(), [here, there]);
});

test('input sent while a player is between two shards is not lost', async (t) => {
  const s = setup(t);
  const { s1, s2, left } = await twoShards(s);
  const id = left[0]!;
  // The shard has handed the player off with its old input, the gateway has not read that yet.
  const inFlight = handoff([state(s, id, { x: 501, dx: 0, dy: 0, score: 9 })]);
  s.world.input(id, 0, -1);
  s1.say(inFlight);
  const copy = s2.adopted().at(-1)!;
  assert.deepEqual([copy.id, copy.dx, copy.dy, copy.score], [id, 0, -1, 9]);
});

test('a player who disconnects while in flight is not adopted, and one just adopted is removed', async (t) => {
  const s = setup(t);
  const { s1, s2, left } = await twoShards(s);
  const [gone, moved] = left as [string, string];
  const before = s2.ids().length;
  const inFlight = handoff([state(s, gone, { x: 501 })]);
  s.world.leave(gone);
  s1.say(inFlight);
  assert.equal(s2.ids().length, before);
  s1.say(handoff([state(s, moved, { x: 501 })]));
  s.world.leave(moved);
  assert.deepEqual(s2.got.at(-1), { t: 'leave', id: moved });
});

test('a shard cannot speak for players it does not own', async (t) => {
  const s = setup(t);
  const { s1, s2, right } = await twoShards(s);
  const id = right[0]!;
  const adoptions = s2.ids().length;
  s1.say(snapshot([state(s, id, { x: 1, score: 99 })]));
  s1.say(handoff([state(s, id, { x: 700, score: 99 })]));
  assert.equal(s.world.players.get(id)!.state.score, 0);
  assert.equal(s2.ids().length, adoptions);
});

test('a silent shard is replaced, and what it says later is ignored', async (t) => {
  const s = setup(t, { silenceMs: 60 });
  const s1 = await s.shard('s1');
  const id = s.joinAt(300);
  s1.say(snapshot([state(s, id, { x: 310, score: 5 })]));
  const s2 = await s.shard('s2');
  assert.equal(s1.open, false);
  assert.ok(s.removed.includes('s1'));
  assert.deepEqual(s2.adopted().map((p) => [p.id, p.x, p.score]), [[id, 310, 5]]);
  const heard = s2.got.length;
  s1.say(handoff([state(s, id, { x: 900, score: 77 })], [{ id: 's1-1', x: 10, y: 10 }]));
  s1.say(snapshot([state(s, id, { x: 900, score: 77 })]));
  assert.equal(s2.got.length, heard);
  assert.deepEqual(s.world.orbs(), []);
  assert.equal(s.world.players.get(id)!.state.score, 5);
  assert.equal(s2.ids().length, 1);
});

test('a target that dies before its first snapshot loses nothing', async (t) => {
  const s = setup(t);
  const { s1, s2, left } = await twoShards(s);
  const id = left[0]!;
  s1.say(handoff([state(s, id, { x: 520, score: 12 })]));
  s2.terminate();
  const s3 = await s.shard('s3');
  assert.equal(s3.ids().length, 4);
  const copy = s3.adopted().find((p) => p.id === id)!;
  assert.deepEqual([copy.x, copy.score], [520, 12]);
  assert.equal(s.world.players.get(id)!.shard, 's3');
});

test('the crowded shard dies while its second half is being started', async (t) => {
  const s = setup(t);
  const s1 = await s.shard('s1');
  s.auto.connect = false;
  const ids = [100, 200, 400, 600, 800].map((x) => s.joinAt(x));
  await until(() => s.world.activity()?.includes('crowded') ?? false, 'split started');
  s1.terminate();
  s.auto.connect = true;
  await until(() => s.shards.has('s3'), 'recovery does not wait for the split');
  const late = s.connect('s2');
  assert.deepEqual(late.resizes(), []);
  await until(() => ids.every((id) => s.world.players.get(id)!.shard !== null), 'all have a server');
  await until(() => s.removed.includes('s2'), 'the unused shard is removed');
});

test('the old shard dies right after the cut, before handing anybody over', async (t) => {
  const s = setup(t);
  const s1 = await s.shard('s1');
  const ids = [100, 200, 400, 600, 800, 900].map((x) => s.joinAt(x));
  const s2 = await s.shard('s2');
  s1.terminate();
  assert.deepEqual(s2.ids(), ids.slice(3), 'the right half moves at once');
  const s3 = await s.shard('s3');
  assert.deepEqual(s3.ids(), ids.slice(0, 3), 'the left half waits for the replacement');
});

/** Everybody but two players leaves, so s1 takes over and s2 starts to drain. */
async function merging(s: Setup): Promise<{ s1: PuppetShard; s2: PuppetShard; a: string; b: string }> {
  const { s1, s2, left, right } = await twoShards(s);
  for (const id of [...left.slice(1), ...right.slice(1)]) s.world.leave(id);
  await until(() => s2.resizes().at(-1) === null, 's2 is told to drain');
  assert.deepEqual(s1.resizes().at(-1), { x: 0, y: 0, w: 1000, h: 1000 });
  return { s1, s2, a: left[0]!, b: right[0]! };
}

test('a merge moves players to the survivor and removes the other container', async (t) => {
  const s = setup(t);
  const { s1, s2, a, b } = await merging(s);
  s2.say(handoff([state(s, b, { score: 3 })]));
  s2.say({ t: 'drained' });
  assert.deepEqual([s1.ids().at(-1), s1.adopted().at(-1)!.score], [b, 3]);
  assert.deepEqual([a, b].map((id) => s.world.players.get(id)!.shard), ['s1', 's1']);
  assert.equal(s2.open, false);
  assert.ok(s.removed.includes('s2'));
  assert.equal(s.world.regions().length, 1);
});

for (const how of ['dies', 'never finishes'] as const) {
  test(`a draining shard that ${how} does not keep its players`, async (t) => {
    const s = setup(t);
    const { s1, s2, b } = await merging(s);
    if (how === 'dies') s2.terminate();
    await until(() => s.world.players.get(b)!.shard === 's1', 'player moved');
    assert.equal(s1.ids().at(-1), b);
    s2.say(handoff([state(s, b, { x: 5 })]));
    assert.equal(s1.ids().filter((id) => id === b).length, 2, 'once at join, once now');
    assert.equal(s.world.activity(), null);
  });
}

test('the survivor of a merge dies while the other shard is still draining', async (t) => {
  const s = setup(t);
  const { s1, s2, a, b } = await merging(s);
  s1.terminate();
  s2.say(handoff([state(s, b, { score: 4 })]));
  s2.say({ t: 'drained' });
  const s3 = await s.shard('s3');
  assert.deepEqual(s3.resizes(), [{ x: 0, y: 0, w: 1000, h: 1000 }]);
  assert.deepEqual(new Set(s3.ids()), new Set([a, b]));
  assert.equal(s3.adopted().find((p) => p.id === b)!.score, 4);
});

test('a container that never connects is given up, and the region tries again', async (t) => {
  const s = setup(t);
  const s1 = await s.shard('s1');
  s.auto.connect = false;
  for (const x of [100, 200, 400, 600, 800]) s.joinAt(x);
  await until(() => s.removed.includes('s2'), 's2 is given up');
  assert.equal(s1.open, true);
  const late = s.connect('s2');
  assert.equal(late.open, false, 'too late, refused');
  s.auto.connect = true;
  assert.deepEqual((await s.shard('s3')).resizes().length, 1);
});

test('a split is called off when the crowd leaves in the meantime', async (t) => {
  const s = setup(t);
  await s.shard('s1');
  s.auto.connect = false;
  const ids = [100, 200, 400, 600, 800].map((x) => s.joinAt(x));
  await until(() => s.world.activity() !== null, 'split started');
  for (const id of ids.slice(2)) s.world.leave(id);
  const s2 = s.connect('s2');
  await until(() => s.removed.includes('s2'), 's2 is not used');
  assert.deepEqual(s2.resizes(), []);
  assert.equal(s.world.regions().length, 1);
});

test('a shard that sends garbage is replaced and nobody else is affected', async (t) => {
  const p = (over: string): string => `{"t":"snapshot","tickMs":1,"players":[{"id":"ID","name":"P","x":700,"y":5,"score":3},{${over}}]}`;
  for (const bad of [
    'not json',
    'null',
    '{"t":"nonsense"}',
    '{"t":"snapshot","tickMs":1}',
    '{"t":"snapshot","players":[]}',
    '{"t":"snapshot","tickMs":1,"players":[],"orbs":[null]}',
    '{"t":"snapshot","tickMs":1,"players":[],"orbs":[{"id":"o","x":"1","y":1}]}',
    '{"t":"snapshot","tickMs":1,"players":[],"orbs":{}}',
    '{"t":"handoff","players":[null],"orbs":[]}',
    '{"t":"handoff","players":[]}',
    '{"t":"snapshot","tickMs":1e999,"players":[]}',
    '{"t":"snapshot","tickMs":1,"players":[],"orbs":[{"id":"o","x":1,"y":1},{"id":"o","x":2,"y":1}]}',
    '{"t":"snapshot","tickMs":1,"players":[],"orbs":[{"id":"o","x":1000,"y":1}]}',
    p('"id":"x","x":-1,"y":0,"score":0'),
    p('"id":"x","x":1e999,"y":0,"score":0'),
    p('"id":"x","x":1,"y":0'),
    p('"x":1,"y":0,"score":0'),
  ]) {
    const s = setup(t);
    const { s1, s2, left, right } = await twoShards(s);
    s2.emit('message', bad.replace('ID', right[0]!));
    assert.equal(s2.open, false, bad);
    assert.equal(s.world.players.get(right[0]!)!.state.score, 0, 'nothing of a bad message is used');
    assert.ok(s.world.orbs().every((o) => Number.isFinite(o.x)));
    assert.equal(s1.open, true);
    const s3 = await s.shard('s3');
    assert.deepEqual(s3.ids(), right);
    assert.ok(left.every((id) => s.world.players.get(id)!.shard === 's1'));
  }
});

test('only the very first server creates orbs in bulk, even if it dies at once', async (t) => {
  const s = setup(t);
  const s1 = await s.shard('s1');
  s1.say(snapshot([], []));
  s1.terminate();
  const s2 = await s.shard('s2');
  assert.deepEqual([fills(s1), fills(s2)], [[true], [true]], 'nothing existed yet');
  s2.say(snapshot([], [orb('a', 100), orb('b', 900)]));
  s2.terminate();
  assert.deepEqual(byId(s.world.orbs()), [orb('a', 100), orb('b', 900)], 'still shown while there is no server');
  const s3 = await s.shard('s3');
  assert.deepEqual(fills(s3), [false]);
  assert.deepEqual(given(s3), [orb('a', 100), orb('b', 900)]);
  assert.deepEqual(byId(s.world.orbs()), [orb('a', 100), orb('b', 900)]);
});

test('orbs first heard of in a handoff count as existing', async (t) => {
  const s = setup(t);
  const s1 = await s.shard('s1');
  for (const x of [100, 200, 400, 600, 800, 900]) s.joinAt(x);
  const s2 = await s.shard('s2');
  s2.terminate();
  s1.say(handoff([], [orb('b', 900)]));
  const s3 = await s.shard('s3');
  assert.deepEqual([fills(s3), given(s3)], [[false], [orb('b', 900)]]);
});

test('a half that is replaced before the first orbs are heard of is not filled a second time', async (t) => {
  const s = setup(t);
  const s1 = await s.shard('s1');
  for (const x of [100, 200, 400, 600, 800, 900]) s.joinAt(x);
  const s2 = await s.shard('s2');
  s2.terminate();
  const s3 = await s.shard('s3');
  s1.say(handoff([], [orb('b', 900)]));
  assert.deepEqual([fills(s1)[0], fills(s3), given(s3)], [true, [false], [orb('b', 900)]]);
});

test('no orb is lost or doubled when a shard dies in the middle of a split', async (t) => {
  const all = [orb('a', 100), orb('b', 900)];
  for (const victim of ['old', 'new'] as const) {
    const s = setup(t);
    const s1 = await s.shard('s1');
    s1.say(snapshot([], all));
    for (const x of [100, 200, 400, 600, 800, 900]) s.joinAt(x);
    const s2 = await s.shard('s2');
    // The cut is made, but s1 has not handed anything over yet.
    if (victim === 'old') s1.terminate();
    else {
      s2.terminate();
      s1.say(handoff([], [all[1]!]));
    }
    assert.deepEqual(byId(s.world.orbs()), all, victim);
    const s3 = await s.shard('s3');
    assert.deepEqual(given(s3), [victim === 'old' ? all[0] : all[1]]);
    assert.deepEqual(byId(s.world.orbs()), all, victim);
  }
});

test('no orb is lost or doubled when the survivor of a merge dies, whoever is faster', async (t) => {
  const all = [orb('a', 100), orb('b', 900)];
  for (const first of ['handoff', 'recovery'] as const) {
    const s = setup(t);
    const { s1, s2, b } = await merging(s);
    s1.say(snapshot([], [all[0]!]));
    s2.say(snapshot([state(s, b)], [all[1]!]));
    s1.terminate();
    if (first === 'recovery') await s.shard('s3');
    s2.say(handoff([state(s, b)], [all[1]!]));
    s2.say({ t: 'drained' });
    const s3 = await s.shard('s3');
    assert.deepEqual(given(s3), all, first);
    assert.deepEqual(fills(s3), [false]);
    assert.deepEqual(byId(s.world.orbs()), all, first);
  }
});

test('a container that could not be removed is removed later', async (t) => {
  const s = setup(t);
  const s1 = await s.shard('s1');
  s.auto.remove = false;
  s1.terminate();
  await s.shard('s2');
  await sleep(60);
  assert.deepEqual(s.removed, []);
  assert.equal(s.world.events.filter((e) => e.text.includes('could not remove s1')).length, 1, 'said once, not at every try');
  s.auto.remove = true;
  await until(() => s.removed.includes('s1'), 's1 is removed');
  await sleep(60);
  assert.deepEqual(s.removed, ['s1']);
});

test('a late message about somebody who left cannot hit a new player', async (t) => {
  const s = setup(t);
  const { s1, s2, left } = await twoShards(s);
  const gone = left[0]!;
  const inFlight = handoff([state(s, gone, { x: 501, score: 9 })]);
  s.world.leave(gone);
  const fresh = Array.from({ length: 1_000 }, () => {
    const id = s.world.join('P');
    s.world.leave(id);
    return id;
  });
  const next = s.joinAt(100);
  const adoptions = s2.ids().length;
  s1.say(inFlight);
  assert.equal(new Set([...left, ...fresh, next]).size, left.length + 1_001, 'no id is used twice');
  assert.equal(s.world.players.get(next)!.shard, 's1');
  assert.equal(s2.ids().length, adoptions);
});

test('refuses a shard nobody asked for or with a wrong token', async (t) => {
  const s = setup(t, { connectFirst: false });
  const intrude = (id: string, token: string): void => {
    const intruder = new PuppetShard(id);
    s.world.attachShard(intruder as unknown as WebSocket, id, token);
    assert.equal(intruder.open, false);
    assert.deepEqual(intruder.got, []);
  };
  intrude('s1', 'wrong token for a shard we are waiting for');
  s.connect('s1');
  const s1 = await s.shard('s1');
  intrude('s1', 'x');
  intrude('s99', 'x');
  intrude('', '');
  assert.equal(s1.open, true);
});

test('refuses settings that cannot work', () => {
  const make = (limits: Partial<Limits>, orbDensity = 0): World =>
    new World({
      world: { x: 0, y: 0, w: 1000, h: 1000 },
      orbDensity,
      limits: { ...LIMITS, ...limits },
      spawner: { create: async () => '', remove: async () => {} },
    });
  assert.throws(() => make({ mergeAt: 4 }), /MERGE_AT/);
  assert.throws(() => make({ minRegion: 501 }), /MIN_REGION/);
  assert.throws(() => make({}, 10_001), /ORB_DENSITY/);
  make({}, 10_000);
});
