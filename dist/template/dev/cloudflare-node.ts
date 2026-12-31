import { request as send, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';

/** Stands in for the part of Cloudflare's runtime that runs routes written as (req, res), which Node does not have. */
export const httpServerHandler = (server: Server) => ({
  async fetch(request: Request): Promise<Response> {
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
    const { port } = server.address() as AddressInfo;
    const { pathname, search } = new URL(request.url);
    const answer = await new Promise<IncomingMessage>((resolve, reject) => {
      const call = send({ port, host: '127.0.0.1', path: pathname + search, method: request.method, headers: Object.fromEntries(request.headers), agent: false }, resolve).on('error', reject);
      if (request.body) Readable.fromWeb(request.body as Parameters<typeof Readable.fromWeb>[0]).pipe(call);
      else call.end();
    });
    const headers = new Headers();
    for (let i = 0; i < answer.rawHeaders.length; i += 2) {
      // These describe the connection to this server only.
      if (!/^(?:connection|keep-alive|transfer-encoding|date)$/i.test(answer.rawHeaders[i]!)) headers.append(answer.rawHeaders[i]!, answer.rawHeaders[i + 1]!);
    }
    const isEmpty = [204, 304].includes(answer.statusCode!);
    return new Response(isEmpty ? null : Readable.toWeb(answer) as ReadableStream, { status: answer.statusCode, headers });
  },
});
