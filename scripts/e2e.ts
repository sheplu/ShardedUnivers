/** Runs the real compose stack under its own project name and checks it from the outside. Needs Docker. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import { contains } from '../src/common/geometry.ts';
import { type FromPlayer, type Status, type ToPlayer } from '../src/common/protocol.ts';

const PROJECT = 'shardedunivers-e2e';
const PORT = process.env.E2E_PORT ?? '18080';
const URL_BASE = `http://127.0.0.1:${PORT}`;
const BOTS = 150;
const WORLD = { w: 3200, h: 2000 };
/** Every setting, so that neither the shell nor an .env file changes what is tested. */
const env = {
  ...process.env,
  PORT,
  BIND: '127.0.0.1',
  SPLIT_AT: '20',
  MERGE_AT: '8',
  MAX_SHARDS: '16',
  MIN_REGION: '160',
  MAX_PLAYERS: '1000',
  MAX_BOTS: '400',
  WORLD_WIDTH: String(WORLD.w),
  WORLD_HEIGHT: String(WORLD.h),
  ORB_DENSITY: '60',
  SPLIT_COOLDOWN_MS: '1000',
  MERGE_COOLDOWN_MS: '2000',
};

/** Aborted when the test is over, so that nothing it started runs into the clean-up. */
const test = new AbortController();
let cleaning = false;
const sleep = (ms: number): Promise<void> => delay(ms, undefined, { signal: test.signal });
const timeLimit = (ms: number): AbortSignal => AbortSignal.any([test.signal, AbortSignal.timeout(ms)]);

const run = promisify(execFile);
/** The first build may have to download the base image, everything else is far quicker than this. */
const DOCKER_TIMEOUT_MS = 300_000;
const docker = async (...args: string[]): Promise<string> => {
  const options = { env, maxBuffer: 1e8, timeout: DOCKER_TIMEOUT_MS, ...(!cleaning && { signal: test.signal }) };
  return (await run('docker', args, options)).stdout.trim();
};
const compose = (...args: string[]): Promise<string> => docker('compose', '-p', PROJECT, ...args);
const lines = (text: string): string[] => text.split('\n').filter(Boolean);
const shardContainers = async (): Promise<string[]> =>
  lines(await docker('ps', '-a', '--filter', `label=shardedunivers.project=${PROJECT}`, '--format', '{{.Names}}'));

const status = async (): Promise<Status> => (await fetch(`${URL_BASE}/api/status`, { signal: timeLimit(3_000) })).json() as Promise<Status>;
const live = (s: Status): number => (s.regions.every((r) => r.live) ? s.regions.length : 0);
/** Most regions should be where most people are: count those that reach within 400 units of the gathering point. */
const regionsNearCrowd = (s: Status): number => {
  const at = s.bots.gather;
  if (!at) return 0;
  return s.regions.filter(({ rect: r }) => {
    const dx = Math.max(r.x - at.x, 0, at.x - r.x - r.w);
    const dy = Math.max(r.y - at.y, 0, at.y - r.y - r.h);
    return Math.hypot(dx, dy) < 400;
  }).length;
};

async function until(what: string, check: () => Promise<boolean>, seconds = 60): Promise<void> {
  const start = performance.now();
  while (performance.now() - start < seconds * 1000) {
    if (await check().catch(() => false)) {
      console.log(`ok  ${what} (${((performance.now() - start) / 1000).toFixed(1)} s)`);
      return;
    }
    await sleep(100);
  }
  console.log(JSON.stringify(await status().catch(String), null, 1));
  throw new Error(`not reached: ${what}`);
}

async function bots(count: number, gather: boolean): Promise<void> {
  const res = await fetch(`${URL_BASE}/api/bots`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ count, gather }),
    signal: timeLimit(3_000),
  });
  assert.equal(res.status, 200);
}

/** As many containers as regions, and nobody missing. */
const consistent = async (players: number): Promise<boolean> => {
  const s = await status();
  const containers = await shardContainers();
  const inRegions = s.regions.reduce((sum, r) => sum + r.players, 0);
  return live(s) > 0 && containers.length === s.regions.length && s.players === players && inRegions === players;
};

/** A player socket that fails the test when it is lost, instead of ending this process before the clean-up. */
class Visitor {
  id = '';
  /** Everybody this socket was last told about. */
  seen = new Map<string, { x: number; y: number; score: number }>();
  /** How many times `seen` was replaced. */
  states = 0;
  lost: string | null = null;
  readonly #ws = new WebSocket(`ws://127.0.0.1:${PORT}/play`);
  #leaving = false;

  constructor(hello: FromPlayer) {
    this.#ws.on('open', () => this.send(hello));
    this.#ws.on('error', (error) => (this.lost ??= error.message));
    this.#ws.on('close', (code) => {
      if (!this.#leaving) this.lost ??= `closed with code ${code}`;
    });
    this.#ws.on('message', (data) => {
      const msg = JSON.parse(String(data)) as ToPlayer;
      if (msg.t === 'joined') this.id = msg.id;
      if (msg.t !== 'state') return;
      this.seen = new Map(msg.players.map(([id, , x, y, score]) => [id, { x, y, score }]));
      this.states++;
      this.onState();
    });
  }

  onState(): void {}

  send(msg: FromPlayer): void {
    this.#ws.send(JSON.stringify(msg));
  }

  close(): void {
    this.#leaving = true;
    this.#ws.close();
  }
}

/** Walks across the whole map and notes anything that would look wrong on screen. */
class Walker extends Visitor {
  updates = 0;
  walked = 0;
  biggestStep = 0;
  longestGap = 0;
  /** Biggest drop in score. A crash may undo what was collected in the last instant, nothing more. */
  lostScore = 0;
  #seenAt = 0;
  #at: { x: number; y: number; score: number } | null = null;
  #heading = { dx: 0, dy: 0 };

  constructor() {
    super({ t: 'join', name: 'walker' });
  }

  override onState(): void {
    const me = this.seen.get(this.id);
    if (!me) return;
    const now = performance.now();
    if (this.#at) {
      const step = Math.hypot(me.x - this.#at.x, me.y - this.#at.y);
      this.walked += step;
      this.biggestStep = Math.max(this.biggestStep, step);
      this.longestGap = Math.max(this.longestGap, now - this.#seenAt);
      this.lostScore = Math.max(this.lostScore, this.#at.score - me.score);
    }
    this.updates++;
    this.#seenAt = now;
    this.#at = me;
    const bounce = (at: number, size: number, speed: number, first: number): number =>
      at < 50 ? Math.abs(speed || first) : at > size - 50 ? -Math.abs(speed || first) : speed || first;
    const dx = bounce(me.x, WORLD.w, this.#heading.dx, 0.8);
    const dy = bounce(me.y, WORLD.h, this.#heading.dy, 0.6);
    if (dx === this.#heading.dx && dy === this.#heading.dy) return;
    this.#heading = { dx, dy };
    this.send({ t: 'input', dx, dy });
  }

  check(): void {
    // Also counts the time since the last update, or a walker who vanished for good would go unnoticed.
    const gap = Math.max(this.longestGap, performance.now() - this.#seenAt);
    console.log(
      `    walker: ${this.updates} updates, ${this.walked.toFixed(0)} units, biggest step ${this.biggestStep.toFixed(1)}, longest gap ${gap.toFixed(0)} ms, score ${this.#at?.score}`,
    );
    assert.equal(this.lost, null, `the walker was disconnected: ${this.lost}`);
    assert.ok(this.updates > 50);
    assert.ok(gap < 1_000, `the walker saw nothing for ${gap} ms`);
    // 22 units per update at full speed. Anything near a region's size would be a visible jump.
    assert.ok(this.biggestStep < 90, `the walker jumped ${this.biggestStep} units`);
    assert.ok(this.walked / this.updates > 10, 'the walker keeps walking');
    assert.ok(this.lostScore <= 1, `the walker lost ${this.lostScore} points`);
  }
}

async function main(): Promise<void> {
  await compose('up', '--build', '--detach', '--quiet-pull');
  await until('one map on one server', async () => live(await status()) === 1 && (await consistent(0)));

  const me = new Walker();
  const watcher = new Visitor({ t: 'watch' });
  await bots(BOTS, false);
  await until(`${BOTS} players make it split at least 6 times`, async () => live(await status()) >= 7 && (await consistent(BOTS + 1)), 90);

  await bots(BOTS, true);
  await until(
    'servers follow a gathered crowd: at least 7, and 3 out of 4 near it',
    async () => {
      const s = await status();
      return live(s) >= 7 && regionsNearCrowd(s) >= s.regions.length * 0.75 && (await consistent(BOTS + 1));
    },
    90,
  );

  await sleep(3_000);
  me.check();

  // Walking about again: whoever stands still after a crash is then really stuck.
  await bots(BOTS, false);
  await sleep(3_000);
  for (const how of ['kill', 'pause'] as const) {
    // The busiest one, so that players really are on it.
    const busiest = (await status()).regions.sort((x, y) => y.players - x.players)[0]!;
    const victim = busiest.container!;
    const before = new Map([...watcher.seen].filter(([, p]) => contains(busiest.rect, p)));
    assert.ok(before.size > 5, `only ${before.size} players on the busiest server`);
    await docker(how, victim);
    await until(`docker ${how} of the server with ${busiest.players} players: replaced, nobody lost`, async () => {
      const s = await status();
      const replaced = s.regions.every((r) => r.container !== victim) && s.events.some((e) => e.text.startsWith(`${busiest.shard} is gone`));
      return replaced && !(await shardContainers()).includes(victim) && (await consistent(BOTS + 1));
    });
    // What the watcher has now may be from before the replacement.
    const { states } = watcher;
    await until('the watcher is up to date', async () => watcher.states >= states + 2, 5);
    const healed = watcher.seen;
    await until(`its ${before.size} players walk again`, async () =>
      [...before.keys()].every((id) => {
        const [from, now] = [healed.get(id), watcher.seen.get(id)];
        return from && now && Math.hypot(now.x - from.x, now.y - from.y) > 5;
      }), 10);
    // Checked now, on positions that only the new server can have sent.
    for (const [id, { score }] of before) {
      const now = watcher.seen.get(id)?.score ?? -Infinity;
      assert.ok(now >= score - 1, `player ${id} had ${score} points, now ${now}`);
    }
  }
  me.check();

  await bots(0, false);
  await until('everybody leaves: one server again', async () => live(await status()) === 1 && (await consistent(1)), 120);
  me.check();
  assert.equal(watcher.lost, null);
  for (const visitor of [me, watcher]) visitor.close();

  await bots(BOTS, false);
  await until('growing again', async () => live(await status()) >= 2);
}

const interrupted = new Promise<never>((_, reject) => {
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => reject(new Error(`stopped by ${signal}, cleaning up (again to leave everything running)`)));
  }
});
let failed = false;
const testing = main();
try {
  await Promise.race([testing, interrupted]);
} catch (error) {
  failed = true;
  console.error(error);
}
// Everything the test waits for ends now, so it cannot do anything more once the clean-up has begun.
test.abort();
await testing.catch(() => {});
cleaning = true;
if (failed) console.error(await compose('logs', '--tail', '60').catch(String));
// This project has its own image tag, so removing the image touches nothing else.
await compose('down', '--volumes', '--rmi', 'all');
const left = [...(await shardContainers()), ...lines(await docker('network', 'ls', '--filter', `name=${PROJECT}`, '--format', '{{.Name}}'))];
if (left.length) {
  console.error(`down left something behind: ${left.join(', ')}`);
  failed = true;
} else console.log('ok  down in the middle of growth leaves no container and no network');
console.log(failed ? 'FAILED' : 'all good');
process.exit(failed ? 1 : 0);
