import { type IncomingMessage, type ServerResponse } from 'node:http';

const MAX_BODY = 1024;

/** The caller sent something wrong, as opposed to something failing here. */
export class BadRequest extends Error {}

export async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new BadRequest('request body too large');
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new BadRequest('invalid JSON');
  }
  if (typeof body !== 'object' || body === null) throw new BadRequest('a JSON object is expected');
  return body;
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}
