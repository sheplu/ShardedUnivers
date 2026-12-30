import { type Spawner } from './world.ts';

/** Talks to the spawner service, the only one allowed to use Docker. */
export class SpawnerClient implements Spawner {
  #url: string;

  constructor(url: string) {
    this.#url = url;
  }

  async create(id: string, token: string): Promise<string> {
    const body = (await this.#call('POST', '/shards', { id, token })) as { container: string };
    return body.container;
  }

  async remove(id: string): Promise<void> {
    await this.#call('DELETE', `/shards/${id}`);
  }

  async removeAll(): Promise<void> {
    await this.#call('DELETE', '/shards');
  }

  async #call(method: string, path: string, body?: object): Promise<unknown> {
    const res = await fetch(this.#url + path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : null,
      signal: AbortSignal.timeout(40_000),
    });
    const answer = (await res.json()) as { error?: string };
    if (!res.ok) throw new Error(answer.error ?? `spawner answered ${res.status}`);
    return answer;
  }
}
