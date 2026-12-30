# ShardedUnivers

Proof of concept for a scalable universe using dynamic sharding: one map that splits itself across Docker containers as
players join, and shrinks back when they leave.

- The map starts on **one server**, in one container.
- When a region holds more than 40 players, a second container is started and the region is **cut in two**, where the
  players are. This repeats for every region that gets crowded.
- When two neighbours that came from the same cut are quiet, one takes over and the other container is removed.
- Players keep one connection and do not notice. If a container dies, a new one takes its region and its players.

## Run it

Needs Docker with Compose, nothing else.

```sh
docker compose up --build
```

Open <http://localhost:8080>, then:

1. Move the **Simulated players** slider. The map splits, and `docker ps` shows a container per region.
2. Tick **Gather them in one spot**. Servers concentrate around the crowd and empty regions merge.
3. **Join the map** and walk across borders.
4. Kill any server in the list, for example `docker kill shardedunivers-shard-s1`. Its region is served again about a
   second later, with the same players.
5. Move the slider back to 0: one server remains.

`docker compose down` also removes the shard containers. If the spawner itself was killed, the next start cleans up.

To see it split with a few real people: `SPLIT_AT=2 MERGE_AT=1 docker compose up --build`.
To let other computers in: `BIND=0.0.0.0 docker compose up --build`. There are no accounts, so only do this on a
network you trust.

## How it works

```
 browsers, bots ──ws──► gateway ◄──ws── shard s1   (one container
                           │    ◄──ws── shard s2    per region)
                           │http
                           ▼
                        spawner ──► Docker Engine
```

| Service | Role |
|---|---|
| `gateway` | Holds every player connection and the map of regions. Decides when to split, merge or replace a server, and routes each player to the server that owns its position. |
| `shard` | Simulates one rectangle of the map: movement, pickups, score. Created on demand, not listed in `compose.yaml`. |
| `spawner` | The only service that can talk to Docker. It creates and removes shard containers and does nothing else. |
| `bots` | Simulated people: real player connections that only use what a real player receives. |

**Splitting.** The new container starts first, while the old one keeps serving everybody. Once it is connected, the
gateway cuts the region at the median player position, and the old shard hands over whoever is on the other side.

**Handing over a player** works the same for a split, a merge, or somebody walking across a border. The shard stops
simulating the player and sends its state. The gateway records the new owner, then passes the state on with the player's
latest input. Each shard has a single ordered connection to the gateway, which makes all ownership changes one at a time,
so a player always has exactly one owner.

**When a shard dies** the gateway cuts it off, starts another one, and gives it the players and dots from its last known
state. A closed connection is noticed at once, a frozen container after 3 seconds.

The code to read first is [`src/gateway/world.ts`](src/gateway/world.ts).

## Settings

Environment variables for `docker compose up`:

| Variable | Default | Meaning |
|---|---|---|
| `PORT`, `BIND` | `8080`, `127.0.0.1` | Where the page is published |
| `SPLIT_AT` | 40 | A region with more players than this is split |
| `MERGE_AT` | 20 | Two neighbours with at most this many players together are merged. Must be lower than `SPLIT_AT` |
| `MAX_SHARDS` | 16 | No more splits at this number of regions |
| `MIN_REGION` | 160 | Smallest width or height of a region |
| `SPLIT_COOLDOWN_MS`, `MERGE_COOLDOWN_MS` | 2000, 6000 | How long a region is left alone after it changed |
| `WORLD_WIDTH`, `WORLD_HEIGHT` | 3200, 2000 | Size of the map |
| `ORB_DENSITY` | 60 | Dots per million square units. The gateway refuses to start with more than 10,000 on the map |
| `MAX_PLAYERS`, `MAX_BOTS` | 1000, 400 | Limits. Simulated players count as players |

## Development

Needs Node 24 or later. TypeScript runs directly, there is no build step.

```sh
npm ci
npm run typecheck
npm test        # the logic, and real shards over real sockets, without Docker
npm run e2e     # the real stack: grows, kills and pauses containers, shrinks, cleans up
```

## Known limits

This is a demo of the sharding, not a game server.

- **The gateway is one process.** All traffic goes through it, so it is what limits the total number of players, and if
  it stops, the world starts again from zero. Going further means several gateways and a shared region map.
- **One Docker host.** The spawner would have to talk to an orchestrator to spread shards over several machines.
- **A crowd in one point cannot be split.** Regions have a minimum size, and one that reaches it stays over the limit.
- **Shards do not interact across borders.** Players see each other everywhere, but a dot just across a border is only
  collected after stepping over.
- **A crash costs a moment.** Players of a lost shard freeze until its replacement is up, and return to their last known
  state.
- **The spawner holds the Docker socket**, which is equivalent to root on the host. It is on its own network, has no
  published port, and accepts only a shard id, but treat it accordingly.
