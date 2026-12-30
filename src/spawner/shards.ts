import { setTimeout as sleep } from 'node:timers/promises';
import { BadRequest } from '../common/http.ts';
import { type Docker } from './docker.ts';

export interface ShardContainersOptions {
  docker: Docker;
  /** Compose project, used to name containers and to find the ones that belong to this stack. */
  project: string;
  image: string;
  network: string;
  gatewayUrl: string;
}

const PROJECT_LABEL = 'shardedunivers.project';
const SHARD_LABEL = 'shardedunivers.shard';
const VALID_ID = /^s\d{1,6}$/;

/** Creates and removes shard containers. Callers choose an id and nothing else about the container. */
export class ShardContainers {
  #options: ShardContainersOptions;
  #creating = new Map<string, Promise<string>>();
  #stopping = false;
  /** Looked up once: a tag that is built again must not mix two versions in one running world. */
  #imageId: Promise<string> | null = null;

  constructor(options: ShardContainersOptions) {
    this.#options = options;
  }

  async create(id: string, token: string): Promise<string> {
    this.#check(id);
    if (this.#stopping) throw new BadRequest('the spawner is stopping');
    if (this.#creating.has(id)) throw new BadRequest(`${id} is already being created`);
    const work = this.#create(id, token);
    this.#creating.set(id, work);
    try {
      return await work;
    } finally {
      this.#creating.delete(id);
    }
  }

  async remove(id: string): Promise<void> {
    this.#check(id);
    // Removing before the create has finished would miss the container.
    await this.#creating.get(id)?.catch(() => {});
    await this.#removeAllWith(`${SHARD_LABEL}=${id}`);
  }

  /** Removes every shard container of this project, including leftovers of a run that ended badly. */
  async removeAll(): Promise<number> {
    await Promise.allSettled(this.#creating.values());
    return this.#removeAllWith();
  }

  /**
   * Refuses new containers from now on and removes the existing ones, trying again for `patienceMs`. After that there
   * can be two more tries of 20 s each, to list and to remove. `stop_grace_period` in compose.yaml covers it all.
   */
  async stop(patienceMs = 45_000): Promise<void> {
    this.#stopping = true;
    const end = performance.now() + patienceMs;
    for (;;) {
      const created = Promise.allSettled(this.#creating.values());
      await Promise.race([created, sleep(Math.max(0, end - performance.now()), undefined, { ref: false })]);
      // Read before the containers are listed: one that is finished after that is not in the list.
      const creating = [...this.#creating.keys()];
      try {
        await this.#removeAllWith();
        if (!creating.length) return;
        throw new Error(`docker is still creating ${creating.join(', ')}`);
      } catch (error) {
        const justCreated = creating.length > 0 && !this.#creating.size;
        if (justCreated) continue;
        if (performance.now() >= end) throw error;
        await sleep(500);
      }
    }
  }

  /**
   * Finds containers by label, never by name: a container that is not ours may have taken the name we wanted.
   * One that cannot be removed does not keep the others from being removed.
   */
  async #removeAllWith(...labels: string[]): Promise<number> {
    const { docker, project } = this.#options;
    const found = await docker.list([`${PROJECT_LABEL}=${project}`, ...labels]);
    const results = await Promise.allSettled(found.map((container) => docker.remove(container)));
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
    return found.length;
  }

  #check(id: string): void {
    if (!VALID_ID.test(id)) throw new BadRequest('invalid shard id');
  }

  async #create(id: string, token: string): Promise<string> {
    const { docker, image, network, gatewayUrl, project } = this.#options;
    const name = `${project}-shard-${id}`;
    this.#imageId ??= docker.imageId(image).catch((error: unknown) => {
      this.#imageId = null;
      throw error;
    });
    const container = await docker.create(name, {
      Image: await this.#imageId,
      Cmd: ['node', 'src/shard/main.ts'],
      Env: [`SHARD_ID=${id}`, `SHARD_TOKEN=${token}`, `GATEWAY_URL=${gatewayUrl}`],
      User: 'node',
      Labels: { [PROJECT_LABEL]: project, [SHARD_LABEL]: id },
      HostConfig: {
        AutoRemove: true,
        Init: true,
        NetworkMode: network,
        ReadonlyRootfs: true,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
        Memory: 192 * 1024 * 1024,
        NanoCpus: 500_000_000,
        PidsLimit: 64,
        LogConfig: { Type: 'json-file', Config: { 'max-size': '1m', 'max-file': '1' } },
      },
    });
    try {
      await docker.start(container);
    } catch (error) {
      // Auto-remove only applies to containers that ran.
      await docker.remove(container).catch(() => {});
      throw error;
    }
    return name;
  }
}
