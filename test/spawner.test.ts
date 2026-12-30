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
async function fakeDocker(t: TestContext, { createMs = 0, startStatus = 204 } = {}) {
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
      const Id = `c${++created}`;
      containers.set(Id, { name: url.searchParams.get('name')!, spec: JSON.parse(Buffer.concat(chunks).toString()) });
      answer(201, { Id });
    } else if (url.pathname === '/containers/json') {
      const [label] = JSON.parse(url.searchParams.get('filters')!).label as string[];
      const [key, value] = label!.split('=') as [string, string];
      answer(200, [...containers].filter(([, c]) => c.spec.Labels?.[key] === value).map(([Id, c]) => ({ Id, Names: [`/${c.name}`] })));
    } else if (req.method === 'POST') answer(startStatus, startStatus === 204 ? undefined : { message: 'no such network' });
    else {
      const found = [...containers].find(([key, c]) => key === id || c.name === id);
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
  return { containers, shards };
}

test('creates a locked-down container and lets the caller choose nothing but the id', async (t) => {
  const { containers, shards } = await fakeDocker(t);
  assert.equal(await shards.create('s1', 'secret'), 'demo-shard-s1');
  const { spec } = containers.get('c1')!;
  assert.equal(spec.Image, 'img');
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
