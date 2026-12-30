import { readFileSync } from 'node:fs';
import http from 'node:http';
import { type AddressInfo } from 'node:net';
import { type RawData, WebSocket, WebSocketServer } from 'ws';
import { readJson, sendJson } from '../common/http.ts';
import {
  type BotOrders,
  type FromPlayer,
  type OrbView,
  type PlayerView,
  type Status,
  type ToPlayer,
  WORLD_FULL,
} from '../common/protocol.ts';
import { PLAYER_SPEED } from '../shard/sim.ts';
import { World, type WorldOptions } from './world.ts';

export interface GatewayOptions extends WorldOptions {
  playerPort: number;
  shardPort: number;
  maxPlayers: number;
  maxBots: number;
}

export interface Gateway {
  world: World;
  playerPort: number;
  shardPort: number;
  close(): Promise<void>;
}

interface Client {
  ws: WebSocket;
  /** Player id once joined. */
  id: string | null;
  /** Sees the whole map instead of its surroundings. */
  watching: boolean;
  alive: boolean;
  /** Messages received in the current second. */
  recent: number;
}

const STATE_MS = 100;
const STATUS_MS = 250;
const PING_MS = 10_000;
const SHARD_PING_MS = 5_000;
/** Half the width and height of what a player sees when it does not watch the whole map. */
const VIEW = { x: 480, y: 320 };
const MAX_MESSAGES_PER_SECOND = 60;
/** A client that cannot keep up skips updates instead of filling our memory. */
const MAX_BUFFERED = 512 * 1024;
const MAX_NAME = 16;

const PUBLIC = new URL('../../public/', import.meta.url);
const FILES: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
};

const round = (value: number): number => Math.round(value * 10) / 10;

function listen(server: http.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => resolve((server.address() as AddressInfo).port));
  });
}

/** Returns a valid message or null. Nothing a player sends is trusted. */
export function parsePlayerMessage(data: RawData): FromPlayer | null {
  let msg: unknown;
  try {
    msg = JSON.parse(String(data));
  } catch {
    return null;
  }
  if (typeof msg !== 'object' || msg === null) return null;
  const { t, name, dx, dy } = msg as Record<string, unknown>;
  if (t === 'watch') return { t };
  if (t === 'join' && typeof name === 'string') {
    // Control and formatting characters could be used to disturb the page or the logs.
    const clean = name.replace(/\p{C}/gu, '').trim().slice(0, MAX_NAME);
    return { t, name: clean || 'Anonymous' };
  }
  if (t === 'input' && typeof dx === 'number' && typeof dy === 'number' && Number.isFinite(dx) && Number.isFinite(dy)) {
    const length = Math.max(1, Math.hypot(dx, dy));
    return { t, dx: dx / length, dy: dy / length };
  }
  return null;
}

/** Everything that has a port: the page, the player sockets and the shard sockets. */
export async function startGateway(options: GatewayOptions): Promise<Gateway> {
  const world = new World(options);
  const clients = new Set<Client>();
  const bots: BotOrders = { revision: 0, count: 0, gather: null };
  // Bots are players too: more of them than fit would only knock on the door for ever.
  const maxBots = Math.min(options.maxBots, options.maxPlayers);
  const files = new Map(Object.entries(FILES).map(([path, f]) => [path, { ...f, body: readFileSync(new URL(f.file, PUBLIC)) }]));

  const status = (): Status => ({
    t: 'status',
    players: world.players.size,
    regions: world.regions(),
    activity: world.activity(),
    events: world.events,
    limits: {
      splitAt: options.limits.splitAt,
      mergeAt: options.limits.mergeAt,
      maxShards: options.limits.maxShards,
    },
    bots: { ...bots, max: maxBots },
  });

  async function setBots(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // A page on another site can only send this type after a preflight, which we do not answer.
    if (!req.headers['content-type']?.startsWith('application/json')) return sendJson(res, 415, { error: 'send JSON' });
    let body: { count?: unknown; gather?: unknown };
    try {
      body = (await readJson(req)) as typeof body;
    } catch {
      return sendJson(res, 400, { error: 'invalid JSON' });
    }
    const { count, gather } = body;
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0 || count > maxBots) {
      return sendJson(res, 400, { error: `count must be between 0 and ${maxBots}` });
    }
    if (typeof gather !== 'boolean') return sendJson(res, 400, { error: 'gather must be true or false' });
    bots.revision++;
    bots.count = count;
    if (!gather) bots.gather = null;
    else if (!bots.gather) {
      const { x, y, w, h } = options.world;
      bots.gather = { x: x + w * (0.2 + 0.6 * Math.random()), y: y + h * (0.25 + 0.5 * Math.random()) };
    }
    sendJson(res, 200, bots);
  }

  const playerServer = http.createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]!;
    const file = files.get(path);
    if (file && req.method === 'GET') {
      res.writeHead(200, {
        'content-type': file.type,
        'cache-control': 'no-cache',
        'content-security-policy': "default-src 'self'; connect-src 'self' ws: wss:",
        'x-content-type-options': 'nosniff',
      });
      res.end(file.body);
    } else if (path === '/api/status' && req.method === 'GET') sendJson(res, 200, status());
    else if (path === '/api/bots' && req.method === 'GET') sendJson(res, 200, bots);
    else if (path === '/api/bots' && req.method === 'POST') void setBots(req, res);
    else sendJson(res, 404, { error: 'not found' });
  });

  /* ---- players ---- */

  const players = new WebSocketServer({
    server: playerServer,
    path: '/play',
    maxPayload: 1024,
    perMessageDeflate: false,
    // Browsers let any site open a WebSocket to localhost, but always say which site it was. Bots send no origin.
    verifyClient: ({ origin, req }: { origin?: string; req: http.IncomingMessage }) => !origin || URL.parse(origin)?.host === req.headers.host,
  });
  /** For what is sent once and cannot be missed. */
  const send = (client: Client, msg: ToPlayer | string): void => {
    if (client.ws.readyState === WebSocket.OPEN) client.ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg), () => {});
  };
  /** For what is repeated anyway. */
  const update = (client: Client, msg: ToPlayer | string): void => {
    if (client.ws.bufferedAmount <= MAX_BUFFERED) send(client, msg);
  };

  players.on('connection', (ws) => {
    const client: Client = { ws, id: null, watching: false, alive: true, recent: 0 };
    clients.add(client);
    ws.on('error', () => ws.terminate());
    ws.on('pong', () => (client.alive = true));
    ws.on('close', () => {
      clients.delete(client);
      if (client.id) world.leave(client.id);
    });
    ws.on('message', (data) => {
      if (++client.recent > MAX_MESSAGES_PER_SECOND) return;
      const msg = parsePlayerMessage(data);
      if (!msg) return;
      if (msg.t === 'watch') client.watching = true;
      else if (msg.t === 'input') {
        if (client.id) world.input(client.id, msg.dx, msg.dy);
      } else if (!client.id) {
        if (world.players.size >= options.maxPlayers) return ws.close(WORLD_FULL, 'the world is full');
        client.id = world.join(msg.name);
        send(client, { t: 'joined', id: client.id });
      }
    });
    send(client, { t: 'welcome', world: options.world, speed: PLAYER_SPEED });
  });

  function broadcastState(): void {
    if (!clients.size) return;
    const everyone = [...world.players.values()].map(({ state: p }): PlayerView => [p.id, p.name, round(p.x), round(p.y), p.score]);
    const orbs = world.orbs().map((orb): OrbView => [orb.x, orb.y]);
    let whole: string | undefined;
    for (const client of clients) {
      if (client.watching) {
        whole ??= JSON.stringify({ t: 'state', players: everyone, orbs } satisfies ToPlayer);
        update(client, whole);
        continue;
      }
      const me = client.id ? world.players.get(client.id)?.state : undefined;
      if (!me) continue;
      const near = (x: number, y: number): boolean => Math.abs(x - me.x) <= VIEW.x && Math.abs(y - me.y) <= VIEW.y;
      update(client, {
        t: 'state',
        players: everyone.filter((p) => p[0] === me.id || near(p[2], p[3])),
        orbs: orbs.filter((orb) => near(orb[0], orb[1])),
      });
    }
  }

  function broadcastStatus(): void {
    let text: string | undefined;
    for (const client of clients) {
      if (client.watching) update(client, (text ??= JSON.stringify(status())));
    }
  }

  function pingPlayers(): void {
    for (const client of clients) {
      if (!client.alive) client.ws.terminate();
      client.alive = false;
      client.ws.ping(() => {});
    }
  }

  /* ---- shards, on a port that is never published ---- */

  const shardServer = http.createServer((_req, res) => sendJson(res, 404, { error: 'not found' }));
  const shards = new WebSocketServer({ server: shardServer, maxPayload: 16 * 1024 * 1024, perMessageDeflate: false });
  shards.on('connection', (ws, req) => {
    // Not `new URL`, which throws on some targets that HTTP allows, such as `//`.
    const params = URL.parse(req.url ?? '/', 'http://gateway')?.searchParams;
    world.attachShard(ws, params?.get('id') ?? '', params?.get('token') ?? '');
  });

  const playerPort = await listen(playerServer, options.playerPort);
  const shardPort = await listen(shardServer, options.shardPort);
  const timers = [
    setInterval(broadcastState, STATE_MS),
    setInterval(broadcastStatus, STATUS_MS),
    setInterval(pingPlayers, PING_MS),
    setInterval(() => shards.clients.forEach((ws) => ws.ping(() => {})), SHARD_PING_MS),
    setInterval(() => clients.forEach((client) => (client.recent = 0)), 1_000),
  ];

  return {
    world,
    playerPort,
    shardPort,
    async close() {
      timers.forEach(clearInterval);
      world.stop();
      for (const server of [players, shards]) server.clients.forEach((ws) => ws.terminate());
      await Promise.all([playerServer, shardServer].map((server) => new Promise((resolve) => server.close(resolve))));
    },
  };
}
