import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type AddressInfo } from 'node:net';
import { type TestContext, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { type FromPlayer, type FromShard, type Status, type ToPlayer, type ToShard, WORLD_FULL } from '../src/common/protocol.ts';
import { type Gateway, startGateway } from '../src/gateway/server.ts';
import { type ShardHandle, runShard } from '../src/shard/server.ts';

/* The real gateway, real shards and real player sockets, all in this process instead of in containers. */

interface Stack {
  gateway: Gateway;
  shards: Map<string, ShardHandle>;
  started: () => number;
}

async function startStack(t: TestContext, maxPlayers = 200): Promise<Stack> {
  const shards = new Map<string, ShardHandle>();
  let started = 0;
  const gateway = await startGateway({
    playerPort: 0,
    shardPort: 0,
    maxPlayers,
    maxBots: 100,
    world: { x: 0, y: 0, w: 2000, h: 1200 },
    orbDensity: 0,
    limits: { splitAt: 10, mergeAt: 4, maxShards: 12, minRegion: 100, splitCooldownMs: 100, mergeCooldownMs: 200 },
    spawner: {
      create: async (id, token) => {
        started++;
        await sleep(20);
        const url = `ws://127.0.0.1:${gateway.shardPort}`;
        shards.set(id, runShard({ url, id, token, onClose: () => shards.delete(id) }));
        return `local-${id}`;
      },
      remove: async (id) => shards.get(id)?.ws.terminate(),
    },
    // A shard killed before it connects is only noticed by this timeout.
    spawnTimeoutMs: 1_000,
    silenceMs: 1_000,
    reconcileMs: 20,
    retryDelayMs: 50,
  });
  t.after(() => gateway.close());
  gateway.world.start();
  return { gateway, shards, started: () => started };
}

/** Updates come every 100 ms, whatever happens to the shards. Generous, for slow machines. */
const MAX_GAP_MS = 1_000;

class TestPlayer {
  readonly ws: WebSocket;
  id = '';
  /** Longest time without an update that shows this player, in ms. */
  longestGap = 0;
  #seenAt = 0;
  biggestStep = 0;
  at: { x: number; y: number } | null = null;

  constructor(port: number, name: string) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/play`);
    this.ws.on('open', () => this.send({ t: 'join', name }));
    this.ws.on('message', (data) => {
      const msg = JSON.parse(String(data)) as ToPlayer;
      if (msg.t === 'joined') this.id = msg.id;
      if (msg.t !== 'state' || !this.id) return;
      const me = msg.players.find((p) => p[0] === this.id);
      if (!me) return;
      const now = performance.now();
      if (this.#seenAt) this.longestGap = Math.max(this.longestGap, now - this.#seenAt);
      this.#seenAt = now;
      const at = { x: me[2], y: me[3] };
      if (this.at) this.biggestStep = Math.max(this.biggestStep, Math.hypot(at.x - this.at.x, at.y - this.at.y));
      this.at = at;
    });
  }

  /** Also counts the time since the last update, so a player who vanished for good is noticed. */
  get gap(): number {
    return Math.max(this.longestGap, performance.now() - this.#seenAt);
  }

  send(msg: FromPlayer): void {
    this.ws.send(JSON.stringify(msg));
  }

  wander(): void {
    const angle = Math.random() * Math.PI * 2;
    this.send({ t: 'input', dx: Math.cos(angle), dy: Math.sin(angle) });
  }
}

async function until(done: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    if (done()) return;
    await sleep(10);
  }
  assert.fail(`timed out waiting: ${what}`);
}

/** Why the other side closed a socket. Fails instead of waiting forever if it does not. */
async function closeCode(ws: WebSocket): Promise<number> {
  let code: number | null = null;
  ws.once('close', (value) => (code = value));
  await until(() => code !== null, 'the socket is closed', 5_000);
  return code!;
}

/** Null when every player is simulated exactly once, by the shard the gateway believes in. */
function mismatch({ gateway, shards }: Stack, expected: number): string | null {
  const seen = new Map<string, string[]>();
  for (const [shard, { sim }] of shards) {
    for (const id of sim?.players.keys() ?? []) seen.set(id, [...(seen.get(id) ?? []), shard]);
  }
  if (gateway.world.players.size !== expected) return `${gateway.world.players.size} players in the table`;
  if (seen.size !== expected) return `${seen.size} players simulated`;
  for (const [id, { shard }] of gateway.world.players) {
    const owners = seen.get(id) ?? [];
    if (owners.length !== 1 || owners[0] !== shard) return `${id} is on [${owners.join()}], expected ${shard}`;
  }
  return null;
}

/** Walking players are in flight now and then, so ask for one clean moment rather than for this very moment. */
async function settled(stack: Stack, expected: number): Promise<void> {
  let last: string | null = '';
  await until(() => (last = mismatch(stack, expected)) === null, `players match`, 5_000).catch(() => assert.fail(String(last)));
}

const regions = (stack: Stack): number => stack.gateway.world.regions().filter((r) => r.live).length;

async function join(stack: Stack, count: number): Promise<TestPlayer[]> {
  const players = Array.from({ length: count }, (_, i) => new TestPlayer(stack.gateway.playerPort, `p${i}`));
  await until(() => players.every((p) => p.id !== '' && p.at !== null), `${count} players joined`);
  return players;
}

test('grows from one shard to many and back, with every player kept exactly once', async (t) => {
  const stack = await startStack(t);
  await until(() => regions(stack) === 1, 'first shard');
  const players = await join(stack, 60);
  const walking = setInterval(() => players.forEach((p) => p.ws.readyState === WebSocket.OPEN && p.wander()), 150);
  t.after(() => clearInterval(walking));

  await until(() => regions(stack) >= 6, 'at least 6 shards');
  await settled(stack, 60);
  // Scores live in the shards, so they prove that the state itself travels.
  for (const { sim } of stack.shards.values()) {
    // A shard that has only just started has no simulation yet.
    for (const p of sim?.players.values() ?? []) p.score = 1000 + players.findIndex((q) => q.id === p.id);
  }
  await sleep(2_000);
  await settled(stack, 60);

  const [stay, go] = [players.slice(0, 3), players.slice(3)];
  for (const p of go) p.ws.close();
  await until(() => regions(stack) === 1 && stack.shards.size === 1, 'back to one shard');
  await settled(stack, 3);
  for (const p of stay) {
    assert.equal(stack.gateway.world.players.get(p.id)!.state.score, 1000 + players.indexOf(p));
    assert.ok(p.gap < MAX_GAP_MS, `invisible for ${p.gap} ms`);
    // 220 units per second and an update every 100 ms: 22 units, with room for a slow test machine.
    assert.ok(p.biggestStep < 120, `jumped ${p.biggestStep} units`);
  }
});

test('killing shards at random never loses or doubles a player', async (t) => {
  const stack = await startStack(t);
  const players = await join(stack, 40);
  const walking = setInterval(() => players.forEach((p) => p.wander()), 150);
  t.after(() => clearInterval(walking));
  await until(() => regions(stack) >= 3, 'some shards');
  for (let i = 0; i < 12; i++) {
    const all = [...stack.shards.values()];
    all[Math.floor(Math.random() * all.length)]?.ws.terminate();
    await sleep(Math.random() * 150);
  }
  await until(() => stack.gateway.world.regions().every((r) => r.live), 'healed');
  await settled(stack, 40);
  assert.ok(players.every((p) => p.gap < MAX_GAP_MS));
});

test('a frozen shard is replaced and its stale copies are cut off', async (t) => {
  const stack = await startStack(t);
  const players = await join(stack, 5);
  await settled(stack, 5);
  const [frozen] = stack.shards.values();
  // Stop reading and writing without closing, like a paused container.
  frozen!.ws.pause();
  frozen!.ws.send = () => {};
  await until(() => regions(stack) === 1 && stack.started() === 2, 'replacement');
  await settled(stack, 5);
  assert.equal(stack.shards.has(frozen!.id), false);
  assert.ok(players.every((p) => p.gap < MAX_GAP_MS));
});

test('bad messages only hurt the one who sends them', async (t) => {
  const stack = await startStack(t);
  const [good] = await join(stack, 1);
  const open = async (): Promise<WebSocket> => {
    const ws = new WebSocket(`ws://127.0.0.1:${stack.gateway.playerPort}/play`);
    ws.on('error', () => {});
    await new Promise((resolve) => ws.once('open', resolve));
    return ws;
  };
  const ws = await open();
  for (const bad of ['', '{', 'null', '[]', '42', '{"t":"nope"}', '{"t":"input","dx":"1","dy":null}', '{"t":"input","dx":1e999,"dy":0}']) ws.send(bad);
  ws.send(Buffer.from([0xff, 0xfe, 0x00]));
  ws.send(JSON.stringify({ t: 'join', name: '\u202e<b>x</b>\u0000'.padEnd(200, 'y') }));
  await until(() => stack.gateway.world.players.size === 2, 'joined after the noise');
  const joined = [...stack.gateway.world.players.values()].at(-1)!.state;
  assert.equal(joined.name, '<b>x</b>yyyyyyyy');
  ws.send(JSON.stringify({ t: 'input', dx: 500, dy: 0 }));
  await until(() => joined.dx !== 0, 'input');
  assert.equal(joined.dx, 1);

  const big = await open();
  big.send('x'.repeat(5_000));
  assert.equal(await closeCode(big), 1009);
  await settled(stack, 2);
  assert.equal(good!.ws.readyState, WebSocket.OPEN);
  assert.ok(good!.gap < MAX_GAP_MS);
});

test('a stranger on the shard port cannot do any harm', async (t) => {
  const stack = await startStack(t);
  const [good] = await join(stack, 1);
  for (const target of ['//', '/', '/?id=s1&token=x', '/?id=s2', '//?id=%ff']) {
    const ws = new WebSocket(`ws://127.0.0.1:${stack.gateway.shardPort}${target}`);
    ws.on('error', () => {});
    assert.equal(await closeCode(ws), 4001, target);
  }
  await settled(stack, 1);
  assert.equal(good!.ws.readyState, WebSocket.OPEN);
});

test('a player whose connection is too slow for updates still learns that it joined', async (t) => {
  const stack = await startStack(t);
  t.mock.getter(WebSocket.prototype, 'bufferedAmount', () => 1e9);
  const player = new TestPlayer(stack.gateway.playerPort, 'slow');
  await until(() => player.id !== '', 'joined');
  await sleep(300);
  assert.equal(player.at, null, 'updates are skipped');
  t.mock.restoreAll();
  await until(() => player.at !== null, 'updates again');
});

test('only our own page can open a player socket from a browser', async (t) => {
  const stack = await startStack(t);
  const host = `127.0.0.1:${stack.gateway.playerPort}`;
  const opens = (origin: string): Promise<boolean> =>
    new Promise((resolve) => {
      const ws = new WebSocket(`ws://${host}/play`, { origin });
      ws.on('open', () => resolve(true));
      ws.on('error', () => resolve(false));
    });
  assert.equal(await opens(`http://${host}`), true);
  assert.equal(await opens('http://evil.example'), false);
  assert.equal(await opens('null'), false);
});

test('a player who does not fit is told so', async (t) => {
  const stack = await startStack(t, 1);
  await join(stack, 1);
  const extra = new TestPlayer(stack.gateway.playerPort, 'extra');
  assert.equal(await closeCode(extra.ws), WORLD_FULL);
  await settled(stack, 1);
});

test('the bot controls validate what they get', async (t) => {
  const stack = await startStack(t);
  const url = `http://127.0.0.1:${stack.gateway.playerPort}/api/bots`;
  const post = async (body: string, type = 'application/json'): Promise<number> =>
    (await fetch(url, { method: 'POST', headers: { 'content-type': type }, body })).status;
  assert.equal(await post('{"count":50,"gather":true}'), 200);
  const orders = (await (await fetch(url)).json()) as { count: number; gather: { x: number } | null };
  assert.equal(orders.count, 50);
  assert.ok(orders.gather && orders.gather.x > 0);
  for (const bad of ['{"count":101,"gather":false}', '{"count":-1,"gather":false}', '{"count":1.5,"gather":false}', '{"count":1}', 'x', 'null', `"${'x'.repeat(3000)}"`]) {
    assert.equal(await post(bad), 400, bad.slice(0, 40));
  }
  assert.equal(await post('{"count":1,"gather":false}', 'text/plain'), 415);
});

test('every bot order gets a higher number, and no more bots than players are allowed', async (t) => {
  const stack = await startStack(t, 7);
  const base = `http://127.0.0.1:${stack.gateway.playerPort}/api`;
  const order = async (count: number): Promise<{ status: number; revision?: number }> => {
    const res = await fetch(`${base}/bots`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ count, gather: false }) });
    return { ...((await res.json()) as object), status: res.status };
  };
  const [first, second] = [await order(3), await order(7)];
  assert.ok(second.revision! > first.revision!);
  assert.equal((await order(8)).status, 400);
  const { bots } = (await (await fetch(`${base}/status`)).json()) as Status;
  assert.deepEqual(bots, { revision: second.revision, count: 7, gather: null, max: 7 });
});

test('a point is off the map before the player who took it shows up elsewhere', async (t) => {
  // One shard on its own: this test plays the gateway.
  const server = new WebSocketServer({ port: 0 });
  t.after(() => server.close());
  await once(server, 'listening');
  const shard = runShard({ url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, id: 's1', token: 'x', onClose: () => {} });
  t.after(() => shard.ws.terminate());
  const [ws] = (await once(server, 'connection')) as [WebSocket];
  const heard: FromShard[] = [];
  ws.on('message', (data) => heard.push(JSON.parse(String(data)) as FromShard));
  const say = (msg: ToShard): void => ws.send(JSON.stringify(msg));
  say({ t: 'init', world: { x: 0, y: 0, w: 1000, h: 1000 }, orbDensity: 0 });
  say({ t: 'resize', rect: { x: 0, y: 0, w: 500, h: 1000 }, fillOrbs: false });
  say({ t: 'adopt', players: [{ id: 'p', name: 'P', x: 499.99, y: 5, dx: 1, dy: 0, score: 0 }], orbs: [{ id: 'o', x: 499, y: 5 }] });
  await until(() => heard.some((m) => m.t === 'handoff'), 'the player crosses', 5_000);
  const at = heard.findIndex((m) => m.t === 'handoff');
  const [before, handoff] = [heard[at - 1]!, heard[at]!];
  assert.ok(handoff.t === 'handoff' && handoff.players[0]!.score === 1);
  assert.deepEqual(before.t === 'snapshot' && before.orbs, []);
});
