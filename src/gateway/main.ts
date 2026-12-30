import { setTimeout as sleep } from 'node:timers/promises';
import { envInt, envString } from '../common/config.ts';
import { startGateway } from './server.ts';
import { SpawnerClient } from './spawner-client.ts';

const spawner = new SpawnerClient(envString('SPAWNER_URL'));

const gateway = await startGateway({
  playerPort: envInt('PORT', 8080, 1, 65535),
  shardPort: envInt('SHARD_PORT', 7000, 1, 65535),
  world: { x: 0, y: 0, w: envInt('WORLD_WIDTH', 3200, 400, 100_000), h: envInt('WORLD_HEIGHT', 2000, 400, 100_000) },
  orbDensity: envInt('ORB_DENSITY', 60, 0, 1_000),
  maxPlayers: envInt('MAX_PLAYERS', 1_000, 1, 10_000),
  maxBots: envInt('MAX_BOTS', 400, 0, 5_000),
  limits: {
    splitAt: envInt('SPLIT_AT', 40, 1, 10_000),
    mergeAt: envInt('MERGE_AT', 20, 0, 10_000),
    maxShards: envInt('MAX_SHARDS', 16, 1, 200),
    minRegion: envInt('MIN_REGION', 160, 50, 10_000),
    splitCooldownMs: envInt('SPLIT_COOLDOWN_MS', 2_000, 0, 600_000),
    mergeCooldownMs: envInt('MERGE_COOLDOWN_MS', 6_000, 0, 600_000),
  },
  spawner,
  log: (text) => console.log(text),
});

// Shards of a previous run cannot reconnect: their ids mean nothing to this process.
for (;;) {
  try {
    await spawner.removeAll();
    break;
  } catch (error) {
    console.log(`waiting for the spawner: ${error instanceof Error ? error.message : String(error)}`);
    await sleep(500);
  }
}
gateway.world.start();
console.log(`gateway ready on port ${gateway.playerPort}`);
