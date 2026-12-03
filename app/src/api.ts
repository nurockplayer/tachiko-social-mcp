import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import { HubError } from './hub.ts';
import type { Hub } from './hub.ts';
import { instagramOrigin, instagramSnapshotSchema } from './instagram.ts';
import { modeSchema } from './store.ts';

export const revisionSchema = z.object({ revision: z.number().int().positive() });
export const textSchema = z.string().refine(text => text.trim().length > 0);
export const limitSchema = z.number().int().min(1).max(500);
const editSchema = revisionSchema.extend({ text: textSchema });
const contactSchema = z.strictObject({
  mode: modeSchema.optional(), auto_draft: z.boolean().optional(), profile: z.string().optional(),
});

async function body<T>(request: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new HubError(415, 'Expected application/json');
  }
  let input = '';
  request.setEncoding('utf8');
  for await (const chunk of request) input += chunk;
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    throw new HubError(400, 'Malformed JSON');
  }
  return schema.parse(value);
}

const webRoot = new URL('../web/', import.meta.url);
const assets: Record<string, [string, string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

export function createApi(hub: Hub, approvers: string[]) {
  async function route(request: IncomingMessage) {
    const host = `127.0.0.1:${request.socket.localPort}`;
    if (request.headers.host !== host) {
      throw new HubError(403, 'Expected loopback origin');
    }
    const url = new URL(request.url ?? '/', `http://${host}`);
    const path = url.pathname;
    const method = request.method;
    if (method === 'POST' && path === '/api/ingest/instagram') {
      if (request.headers.origin !== instagramOrigin) throw new HubError(403, 'Expected Instagram extension origin');
      hub.ingestInstagram(await body(request, instagramSnapshotSchema));
      return { ok: true };
    }
    if (request.headers.origin && request.headers.origin !== `http://${host}`) {
      throw new HubError(403, 'Expected loopback origin');
    }
    const name = request.headers['x-tachiko-mcp-client'];
    const actor = typeof name === 'string' && approvers.includes(name) ? 'mcp-approver' : 'mcp';

    if (method === 'GET' && path === '/health') return { ok: true };
    if (method === 'GET' && path === '/chats') return hub.store.chats();
    if (method === 'GET' && path === '/instagram/signals') return hub.store.instagramSignals();
    if (method === 'GET' && path === '/drafts') {
      return hub.store.drafts(url.searchParams.get('chat') ?? undefined);
    }
    if (method === 'GET' && path === '/messages/search') {
      const query = z.string().min(1).parse(url.searchParams.get('q'));
      const limit = limitSchema.parse(Number(url.searchParams.get('limit') ?? 100));
      return hub.store.search(query, url.searchParams.get('chat') ?? undefined, limit);
    }

    const chatRoute = /^\/chats\/([^/]+)\/(messages|load-thread|contact|drafts|send)$/.exec(path);
    if (chatRoute) {
      const chatId = decodeURIComponent(chatRoute[1]);
      const action = chatRoute[2];
      if (method === 'GET' && action === 'messages') {
        const limit = url.searchParams.get('limit');
        const thread = hub.thread(chatId);
        return limit === null ? thread : thread.slice(-limitSchema.parse(Number(limit)));
      }
      if (method === 'POST' && action === 'load-thread') return hub.loadThread(chatId);
      if (method === 'POST' && action === 'drafts') return hub.createDraft(chatId);
      if (method === 'GET' && action === 'contact') return hub.contact(chatId);
      if (method === 'PATCH' && action === 'contact') return hub.setContact(chatId, await body(request, contactSchema));
      if (method === 'POST' && action === 'send') {
        const { text } = await body(request, z.object({ text: textSchema }));
        return hub.sendMessage(chatId, text, actor);
      }
    }

    const draftRoute = /^\/drafts\/([^/]+)(?:\/(regenerate|approve|reject))?$/.exec(path);
    if (draftRoute) {
      const [, id, action] = draftRoute;
      if (method === 'PATCH' && !action) {
        const { revision, text } = await body(request, editSchema);
        return hub.edit(id, revision, text);
      }
      if (method === 'POST' && action) {
        const { revision } = await body(request, revisionSchema);
        switch (action) {
          case 'regenerate': return hub.regenerate(id, revision);
          case 'approve': return hub.approve(id, revision, 'review');
          case 'reject': return hub.reject(id, revision);
        }
      }
    }

    const mcpApprove = /^\/mcp\/drafts\/([^/]+)\/approve$/.exec(path);
    if (method === 'POST' && mcpApprove) {
      const { revision } = await body(request, revisionSchema);
      return hub.approve(mcpApprove[1], revision, actor);
    }
    throw new HubError(404, 'Route not found');
  }

  return createServer(async (request, response) => {
    const asset = request.method === 'GET' ? assets[(request.url ?? '').split('?')[0]] : undefined;
    if (asset) {
      if (request.headers.host !== `127.0.0.1:${request.socket.localPort}`) {
        response.writeHead(403).end();
        return;
      }
      response.writeHead(200, { 'content-type': asset[1], 'cache-control': 'no-cache' });
      response.end(await readFile(new URL(asset[0], webRoot)));
      return;
    }
    response.setHeader('content-type', 'application/json; charset=utf-8');
    try {
      response.end(JSON.stringify(await route(request)));
    } catch (error) {
      const problem = error instanceof HubError ? error :
        error instanceof z.ZodError || error instanceof URIError ? new HubError(400, 'Invalid request') :
          new HubError(500, 'Hub operation failed');
      response.writeHead(problem.status).end(JSON.stringify({ error: problem.message }));
    }
  });
}
