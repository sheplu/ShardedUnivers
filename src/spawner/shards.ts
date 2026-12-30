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

const LABEL = 'shardedunivers.project';
const VALID_ID = /^s\d{1,6}$/;

/** Creates and removes shard containers. Callers choose an id and nothing else about the container. */
export class ShardContainers {
  #options: ShardContainersOptions;
  #creating = new Map<string, Promise<string>>();
  #stopping = false;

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
    await this.#options.docker.remove(this.#name(id));
  }

  /** Removes every shard container of this project, including leftovers of a run that ended badly. */
  async removeAll(): Promise<number> {
    await Promise.allSettled(this.#creating.values());
    const { docker, project } = this.#options;
    const found = await docker.list(`${LABEL}=${project}`);
    await Promise.all(found.map((container) => docker.remove(container.id)));
    return found.length;
  }

  /** Refuses new containers from now on and removes the existing ones. */
  async stop(): Promise<void> {
    this.#stopping = true;
    await this.removeAll();
  }

  #check(id: string): void {
    if (!VALID_ID.test(id)) throw new BadRequest('invalid shard id');
  }

  #name(id: string): string {
    return `${this.#options.project}-shard-${id}`;
  }

  async #create(id: string, token: string): Promise<string> {
    const { docker, image, network, gatewayUrl, project } = this.#options;
    const name = this.#name(id);
    const container = await docker.create(name, {
      Image: image,
      Cmd: ['node', 'src/shard/main.ts'],
      Env: [`SHARD_ID=${id}`, `SHARD_TOKEN=${token}`, `GATEWAY_URL=${gatewayUrl}`],
      User: 'node',
      Labels: { [LABEL]: project },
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
