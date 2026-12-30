import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Docker } from '../src/spawner/docker.ts';
import { ShardContainers } from '../src/spawner/shards.ts';

/** A Docker Engine that only remembers containers, listening on a real unix socket. */
async function fakeDocker(t: TestContext, { createMs = 0, startStatus = 204, imageMs = 0, removeMs = 0 } = {}) {
  /** Containers that Docker refuses to remove, and how often it still will. */
  const refusals = new Map<string, number>();
  /** `asked` counts the look-ups that were answered with `id` as it was then. */
  const image = { id: 'sha256:first', asked: 0 };
  const dir = await mkdtemp(join(tmpdir(), 'spawner-'));
  const containers = new Map<string, { name: string; spec: Record<string, any> }>();
  let created = 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://docker');
    const answer = (status: number, body?: unknown): void => void res.writeHead(status).end(body ? JSON.stringify(body) : undefined);
    const id = url.pathname.split('/')[2]!;
    if (url.pathname === '/containers/create') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      await sleep(createMs);
      if ([...containers.values()].some((c) => c.name === url.searchParams.get('name'))) return answer(409, { message: 'name in use' });
      const Id = `c${++created}`;
      containers.set(Id, { name: url.searchParams.get('name')!, spec: JSON.parse(Buffer.concat(chunks).toString()) });
      answer(201, { Id });
    } else if (url.pathname === '/containers/json') {
      const labels = (JSON.parse(url.searchParams.get('filters')!).label as string[]).map((label) => label.split('=') as [string, string]);
      const matches = [...containers].filter(([, c]) => labels.every(([key, value]) => c.spec.Labels?.[key] === value));
      answer(200, matches.map(([Id, c]) => ({ Id, Names: [`/${c.name}`] })));
    } else if (url.pathname === '/images/img/json') {
      const Id = image.id;
      image.asked++;
      await sleep(imageMs);
      answer(Id ? 200 : 404, Id ? { Id } : { message: 'no such image' });
    } else if (req.method === 'POST') answer(startStatus, startStatus === 204 ? undefined : { message: 'no such network' });
    else {
      await sleep(removeMs);
      const found = [...containers].find(([key, c]) => key === id || c.name === id);
      const refuse = refusals.get(id) ?? 0;
      if (refuse) {
        refusals.set(id, refuse - 1);
        return answer(500, { message: 'device is busy' });
      }
      if (found) containers.delete(found[0]);
      answer(found ? 204 : 404);
    }
  });
  const socket = join(dir, 'docker.sock');
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  t.after(async () => {
    server.close();
    await rm(dir, { recursive: true });
  });
  const shards = new ShardContainers({ docker: new Docker(socket), project: 'demo', image: 'img', network: 'net', gatewayUrl: 'ws://g' });
  return { containers, shards, refusals, image };
}

test('creates a locked-down container and lets the caller choose nothing but the id', async (t) => {
  const { containers, shards } = await fakeDocker(t);
  assert.equal(await shards.create('s1', 'secret'), 'demo-shard-s1');
  const { spec } = containers.get('c1')!;
  assert.equal(spec.Image, 'sha256:first');
  assert.equal(spec.HostConfig.NetworkMode, 'net');
  assert.equal(spec.HostConfig.ReadonlyRootfs, true);
  assert.deepEqual(spec.HostConfig.CapDrop, ['ALL']);
  assert.equal(spec.HostConfig.Binds, undefined);
  for (const id of ['', 's', 'x1', 's1/../../x', 's1?force=1', '../s1']) {
    await assert.rejects(shards.create(id, 'x'), /invalid/);
    await assert.rejects(shards.remove(id), /invalid/);
  }
  assert.equal(containers.size, 1);
});

test('removing a shard that is still being created leaves nothing behind', async (t) => {
  const { containers, shards } = await fakeDocker(t, { createMs: 60 });
  const creating = shards.create('s1', 'x');
  await sleep(10);
  await shards.remove('s1');
  await creating;
  assert.equal(containers.size, 0);
  await shards.remove('s1');
});

test('stopping waits for creates in progress, removes all shards of this project only, and refuses new ones', async (t) => {
  const { containers, shards } = await fakeDocker(t, { createMs: 60 });
  containers.set('other', { name: 'x', spec: { Labels: { 'shardedunivers.project': 'another' } } });
  containers.set('old', { name: 'demo-shard-s7', spec: { Labels: { 'shardedunivers.project': 'demo' } } });
  const creating = shards.create('s1', 'x');
  await sleep(10);
  const stopping = shards.stop();
  await assert.rejects(shards.create('s2', 'x'), /stopping/);
  await Promise.all([creating, stopping]);
  assert.deepEqual([...containers.keys()], ['other']);
});

test('a container that cannot start is removed and the reason is passed on', async (t) => {
  const { containers, shards } = await fakeDocker(t, { startStatus: 404 });
  await assert.rejects(shards.create('s1', 'x'), /no such network/);
  assert.equal(containers.size, 0);
});

test('never touches a container that is not ours, even if it has the name we want', async (t) => {
  const { containers, shards } = await fakeDocker(t);
  containers.set('theirs', { name: 'demo-shard-s1', spec: {} });
  containers.set('neighbour', { name: 'x', spec: { Labels: { 'shardedunivers.project': 'another', 'shardedunivers.shard': 's1' } } });
  await assert.rejects(shards.create('s1', 'x'), /name in use/);
  await shards.remove('s1');
  await shards.removeAll();
  assert.deepEqual([...containers.keys()], ['theirs', 'neighbour']);
});

test('removing one shard leaves the others alone', async (t) => {
  const { containers, shards } = await fakeDocker(t);
  for (const id of ['s1', 's2', 's11']) await shards.create(id, 'x');
  await shards.remove('s1');
  assert.deepEqual([...containers.values()].map((c) => c.name), ['demo-shard-s2', 'demo-shard-s11']);
});

test('an image that is built again is not mixed into a running world', async (t) => {
  const { containers, shards, image } = await fakeDocker(t);
  await shards.create('s1', 'x');
  image.id = 'sha256:second';
  await shards.create('s2', 'x');
  assert.deepEqual([...containers.values()].map((c) => c.spec.Image), ['sha256:first', 'sha256:first']);
});

test('two shards that start together get the same image, and a failed look-up is not remembered', async (t) => {
  const { containers, shards, image } = await fakeDocker(t, { imageMs: 30 });
  image.id = '';
  await assert.rejects(shards.create('s1', 'x'), /no such image/);
  image.id = 'sha256:first';
  image.asked = 0;
  const both = [shards.create('s2', 'x')];
  while (!image.asked) await sleep(1);
  image.id = 'sha256:second';
  both.push(shards.create('s3', 'x'));
  await Promise.all(both);
  assert.deepEqual([...containers.values()].map((c) => c.spec.Image), ['sha256:first', 'sha256:first']);
});

test('a create that takes very long is waited for, not forgotten', async (t) => {
  const { containers, shards } = await fakeDocker(t, { createMs: 11_000 });
  const creating = shards.create('s1', 'x');
  await sleep(10);
  await shards.remove('s1');
  await creating;
  assert.equal(containers.size, 0);
});

test('stopping says so when docker is still creating a container', async (t) => {
  // Longer than the pause before one more try, which happens when the time is not quite over yet.
  const { containers, shards } = await fakeDocker(t, { createMs: 1_500 });
  const creating = shards.create('s1', 'x');
  await sleep(10);
  await assert.rejects(shards.stop(50), /still creating s1/);
  await creating;
  await shards.stop(50);
  assert.equal(containers.size, 0);
});

test('a container that resists does not save the others, and stopping tries again', async (t) => {
  const { containers, shards, refusals } = await fakeDocker(t);
  for (const id of ['s1', 's2', 's3']) await shards.create(id, 'x');
  refusals.set('c1', 1);
  await assert.rejects(shards.removeAll(), /busy/);
  assert.deepEqual([...containers.keys()], ['c1'], 'the others are already gone when it reports the failure');
  refusals.set('c1', 2);
  await shards.stop();
  assert.equal(containers.size, 0);
});

test('stopping gives up in the end, and says so', async (t) => {
  const { containers, shards, refusals } = await fakeDocker(t);
  await shards.create('s1', 'x');
  refusals.set('c1', 100);
  await assert.rejects(shards.stop(0), /busy/);
  assert.equal(containers.size, 1);
});

test('a container that is finished while others are being removed is removed too', async (t) => {
  const { containers, shards } = await fakeDocker(t, { createMs: 200, removeMs: 400 });
  containers.set('old', { name: 'demo-shard-s7', spec: { Labels: { 'shardedunivers.project': 'demo' } } });
  const creating = shards.create('s1', 'x');
  await sleep(10);
  // Gives up waiting for the create at 50 ms, lists only the old one, and is still removing it at 200 ms.
  await shards.stop(50);
  await creating;
  assert.deepEqual([...containers.keys()], []);
});
