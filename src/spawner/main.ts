import http from 'node:http';
import { envInt, envString } from '../common/config.ts';
import { BadRequest, readJson, sendJson } from '../common/http.ts';
import { Docker } from './docker.ts';
import { ShardContainers } from './shards.ts';

const shards = new ShardContainers({
  docker: new Docker(envString('DOCKER_SOCKET', '/var/run/docker.sock')),
  project: envString('PROJECT'),
  image: envString('SHARD_IMAGE'),
  network: envString('SHARD_NETWORK'),
  gatewayUrl: envString('GATEWAY_URL'),
});

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const path = new URL(req.url ?? '/', 'http://spawner').pathname;
  if (req.method === 'POST' && path === '/shards') {
    const { id, token } = (await readJson(req)) as { id?: unknown; token?: unknown };
    if (typeof id !== 'string' || typeof token !== 'string') throw new BadRequest('id and token are required');
    const container = await shards.create(id, token);
    console.log(`started ${container}`);
    return sendJson(res, 201, { container });
  }
  if (req.method === 'DELETE' && path === '/shards') {
    const removed = await shards.removeAll();
    if (removed) console.log(`removed ${removed} leftover containers`);
    return sendJson(res, 200, { removed });
  }
  const one = /^\/shards\/([^/]+)$/.exec(path);
  if (req.method === 'DELETE' && one) {
    await shards.remove(one[1]!);
    console.log(`removed ${one[1]}`);
    return sendJson(res, 200, {});
  }
  sendJson(res, 404, { error: 'not found' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    sendJson(res, error instanceof BadRequest ? 400 : 502, { error: message });
  });
});
server.listen(envInt('PORT', 7100, 1, 65535), () => console.log('spawner ready'));

// `docker compose down` does not know the shard containers. They must be gone before it removes the network.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    shards.stop().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error('could not remove every shard', error);
        process.exit(1);
      },
    );
  });
}
