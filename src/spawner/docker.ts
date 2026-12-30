import http from 'node:http';

/** Minimal Docker Engine client over the unix socket: just what the spawner needs. */
export class Docker {
  #socketPath: string;

  constructor(socketPath: string) {
    this.#socketPath = socketPath;
  }

  async create(name: string, spec: object): Promise<string> {
    const res = await this.#call('POST', `/containers/create?name=${encodeURIComponent(name)}`, spec);
    if (res.status !== 201) throw new Error(`docker create ${name}: ${res.status} ${res.message}`);
    return (res.body as { Id: string }).Id;
  }

  async start(id: string): Promise<void> {
    const res = await this.#call('POST', `/containers/${encodeURIComponent(id)}/start`);
    if (res.status !== 204 && res.status !== 304) throw new Error(`docker start: ${res.status} ${res.message}`);
  }

  /** Kills and removes a container. Not an error if it is already gone or being removed. */
  async remove(id: string): Promise<void> {
    const res = await this.#call('DELETE', `/containers/${encodeURIComponent(id)}?force=true`);
    if (![204, 404, 409].includes(res.status)) throw new Error(`docker remove: ${res.status} ${res.message}`);
  }

  async list(label: string): Promise<{ id: string; name: string }[]> {
    const filters = encodeURIComponent(JSON.stringify({ label: [label] }));
    const res = await this.#call('GET', `/containers/json?all=true&filters=${filters}`);
    if (res.status !== 200) throw new Error(`docker list: ${res.status} ${res.message}`);
    return (res.body as { Id: string; Names: string[] }[]).map((c) => ({
      id: c.Id,
      name: (c.Names[0] ?? c.Id).replace(/^\//, ''),
    }));
  }

  #call(method: string, path: string, body?: object): Promise<{ status: number; message: string; body: unknown }> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request(
        {
          socketPath: this.#socketPath,
          method,
          path,
          // Shorter than the spawner's stop_grace_period, so a stuck create cannot prevent the final clean-up.
          timeout: 20_000,
          headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {},
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('error', reject);
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString();
            let parsed: unknown = null;
            try {
              parsed = text ? JSON.parse(text) : null;
            } catch {
              // Not JSON: keep the raw text as the message.
            }
            const message = (parsed as { message?: string } | null)?.message ?? text;
            resolve({ status: res.statusCode ?? 0, message, body: parsed });
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error('docker did not answer in time')));
      req.on('error', reject);
      req.end(payload);
    });
  }
}
