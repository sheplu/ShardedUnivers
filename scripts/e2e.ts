/** Runs the real compose stack under its own project name and checks it from the outside. Needs Docker. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import { type Status, type ToPlayer } from '../src/common/protocol.ts';

const PROJECT = 'shardedunivers-e2e';
const PORT = process.env.E2E_PORT ?? '18080';
const URL_BASE = `http://127.0.0.1:${PORT}`;
const BOTS = 150;
const env = {
  ...process.env,
  PORT,
  BIND: '127.0.0.1',
  SPLIT_AT: '20',
  MERGE_AT: '8',
  MAX_SHARDS: '16',
  SPLIT_COOLDOWN_MS: '1000',
  MERGE_COOLDOWN_MS: '2000',
};

const run = promisify(execFile);
const docker = async (...args: string[]): Promise<string> => (await run('docker', args, { env, maxBuffer: 1e8 })).stdout.trim();
const compose = (...args: string[]): Promise<string> => docker('compose', '-p', PROJECT, ...args);
const lines = (text: string): string[] => text.split('\n').filter(Boolean);
const shardContainers = async (): Promise<string[]> =>
  lines(await docker('ps', '-a', '--filter', `label=shardedunivers.project=${PROJECT}`, '--format', '{{.Names}}'));

const status = async (): Promise<Status> => (await fetch(`${URL_BASE}/api/status`, { signal: AbortSignal.timeout(3_000) })).json() as Promise<Status>;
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

/** A player who walks across the whole map and notes anything that would look wrong on screen. */
function walker(): { biggestStep: number; longestGap: number; updates: number; score: number; lostScore: boolean; close: () => void } {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/play`);
  const seen = { biggestStep: 0, longestGap: 0, updates: 0, score: 0, lostScore: false, close: () => ws.close() };
  let id = '';
  let seenAt = 0;
  let at: { x: number; y: number } | null = null;
  let heading = { dx: 0.8, dy: 0.6 };
  ws.on('open', () => ws.send(JSON.stringify({ t: 'join', name: 'walker' })));
  ws.on('message', (data) => {
    const msg = JSON.parse(String(data)) as ToPlayer;
    if (msg.t === 'joined') {
      id = msg.id;
      ws.send(JSON.stringify({ t: 'input', ...heading }));
    }
    if (msg.t !== 'state' || !id) return;
    const me = msg.players.find((p) => p[0] === id);
    if (!me) return;
    const now = performance.now();
    if (at) seen.longestGap = Math.max(seen.longestGap, now - seenAt);
    seenAt = now;
    const [, , x, y, score] = me;
    if (at) seen.biggestStep = Math.max(seen.biggestStep, Math.hypot(x - at.x, y - at.y));
    if (score < seen.score) seen.lostScore = true;
    seen.score = score;
    seen.updates++;
    at = { x, y };
    const turned = {
      dx: x < 50 ? Math.abs(heading.dx) : x > 3150 ? -Math.abs(heading.dx) : heading.dx,
      dy: y < 50 ? Math.abs(heading.dy) : y > 1950 ? -Math.abs(heading.dy) : heading.dy,
    };
    if (turned.dx === heading.dx && turned.dy === heading.dy) return;
    heading = turned;
    ws.send(JSON.stringify({ t: 'input', ...heading }));
  });
  return seen;
}

async function main(): Promise<void> {
  await compose('up', '--build', '--detach', '--quiet-pull');
  await until('one map on one server', async () => live(await status()) === 1 && (await consistent(0)));

  const me = walker();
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
  console.log(`    walker: ${me.updates} updates, biggest step ${me.biggestStep.toFixed(1)} units, longest gap ${me.longestGap.toFixed(0)} ms, score ${me.score}`);
  assert.ok(me.longestGap < 1_000, `the walker saw nothing for ${me.longestGap} ms`);
  assert.equal(me.lostScore, false, 'the walker never loses score');
  assert.ok(me.updates > 50);
  // 22 units per update at full speed. Anything near a region's size would be a visible jump.
  assert.ok(me.biggestStep < 90, `the walker jumped ${me.biggestStep} units`);

  for (const how of ['kill', 'pause'] as const) {
    // The busiest one, so that players really are on it.
    const busiest = (await status()).regions.sort((x, y) => y.players - x.players)[0]!;
    const victim = busiest.container!;
    await docker(how, victim);
    await until(`docker ${how} of the server with ${busiest.players} players: replaced, nobody lost`, async () => {
      const s = await status();
      const replaced = s.regions.every((r) => r.container !== victim) && s.events.some((e) => e.text.startsWith(`${busiest.shard} is gone`));
      return replaced && !(await shardContainers()).includes(victim) && (await consistent(BOTS + 1));
    });
  }

  await bots(0, false);
  await until('everybody leaves: one server again', async () => live(await status()) === 1 && (await consistent(1)), 120);
  me.close();

  await bots(BOTS, false);
  await until('growing again', async () => live(await status()) >= 2);
}

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  console.error(error);
  console.error(await compose('logs', '--tail', '60').catch(String));
}
await compose('down', '--volumes');
const left = [...(await shardContainers()), ...lines(await docker('network', 'ls', '--filter', `name=${PROJECT}`, '--format', '{{.Name}}'))];
if (left.length) {
  console.error(`down left something behind: ${left.join(', ')}`);
  failed = true;
} else console.log('ok  down in the middle of growth leaves no container and no network');
console.log(failed ? 'FAILED' : 'all good');
process.exit(failed ? 1 : 0);
