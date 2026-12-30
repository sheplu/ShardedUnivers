import { WebSocket } from 'ws';
import { type FromShard, type PlayerState, type ToShard } from '../common/protocol.ts';
import { Sim } from './sim.ts';

const TICK_MS = 50;
/** The gateway pings every few seconds. Without any for this long it is gone, and so is the reason to run. */
const GATEWAY_SILENCE_MS = 20_000;

export interface ShardHandle {
  id: string;
  ws: WebSocket;
  /** Set once the gateway has sent the world. */
  sim: Sim | null;
}

export interface ShardOptions {
  url: string;
  id: string;
  token: string;
  onClose: () => void;
}

const round = (value: number): number => Math.round(value * 100) / 100;

/** Connects one simulation to the gateway and runs it until the connection ends. */
export function runShard({ url, id, token, onClose }: ShardOptions): ShardHandle {
  const target = new URL(url);
  target.searchParams.set('id', id);
  target.searchParams.set('token', token);
  const ws = new WebSocket(target, { perMessageDeflate: false });
  const handle: ShardHandle = { id, ws, sim: null };
  let lastTick = performance.now();
  let lastPing = performance.now();

  const send = (msg: FromShard): void => ws.send(JSON.stringify(msg), () => {});

  const tick = (): void => {
    const now = performance.now();
    if (now - lastPing > GATEWAY_SILENCE_MS) return ws.terminate();
    const { sim } = handle;
    if (!sim || ws.readyState !== WebSocket.OPEN) return;
    const strays = sim.tick(Math.min((now - lastTick) / 1000, 0.25));
    lastTick = now;
    const players: PlayerState[] = [...sim.players.values()].map((p) => ({ ...p, x: round(p.x), y: round(p.y) }));
    send({ t: 'snapshot', players, orbs: sim.takeOrbs(), tickMs: round(performance.now() - now) });
    // Last, so an orb is off the map before somebody who leaves with its point can be seen elsewhere.
    if (strays.players.length) send({ t: 'handoff', ...strays });
  };
  const timer = setInterval(tick, TICK_MS);

  ws.on('ping', () => (lastPing = performance.now()));
  ws.on('message', (data) => {
    const msg = JSON.parse(String(data)) as ToShard;
    if (msg.t === 'init') {
      handle.sim = new Sim({ world: msg.world, orbDensity: msg.orbDensity, id });
      return;
    }
    const { sim } = handle;
    if (!sim) return;
    switch (msg.t) {
      case 'resize': {
        const strays = sim.resize(msg.rect, msg.fillOrbs);
        if (strays.players.length || strays.orbs.length) send({ t: 'handoff', ...strays });
        if (!msg.rect) send({ t: 'drained' });
        break;
      }
      case 'adopt':
        for (const player of msg.players) sim.adoptPlayer(player);
        sim.adoptOrbs(msg.orbs);
        break;
      case 'input':
        sim.input(msg.id, msg.dx, msg.dy);
        break;
      case 'leave':
        sim.leave(msg.id);
        break;
    }
  });
  ws.on('error', () => ws.terminate());
  ws.on('close', () => {
    clearInterval(timer);
    onClose();
  });
  return handle;
}
