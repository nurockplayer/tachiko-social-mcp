import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { limitSchema, revisionSchema, textSchema } from './api.ts';
import { readConfig } from './config.ts';

const { port } = readConfig();
const client = process.env.TACHIKO_SOCIAL_MCP_CLIENT ?? '';
const server = new McpServer({ name: 'tachiko-social', version: '0.1.0' });

async function request(path: string, method = 'GET', body?: object): Promise<CallToolResult> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-tachiko-mcp-client': client },
    body: body && JSON.stringify(body),
  });
  const result = await response.json();
  const text = response.ok ? JSON.stringify(result) : z.object({ error: z.string() }).parse(result).error;
  return { content: [{ type: 'text', text }], isError: !response.ok };
}

function tool<S extends z.ZodObject>(
  name: string, description: string, schema: S, call: (input: z.output<S>) => ReturnType<typeof request>,
) {
  const inputSchema: z.ZodObject = schema;
  server.registerTool(name, { description, inputSchema }, async input => {
    try {
      return await call(input as z.output<S>);
    } catch {
      return { content: [{ type: 'text', text: 'Could not reach the hub API' }], isError: true };
    }
  });
}

const chat = z.string().min(1).describe('Chat id returned by list_chats');
const optionalChat = z.object({ chat: chat.optional() });
const chatInput = z.object({ chat });
const byChat = (id: string) => '/chats/' + encodeURIComponent(id);
tool('list_chats', 'List chat ids, platform, display names and pending draft counts.', z.object({}), () => request('/chats'));
tool('read_messages', 'Read stored messages without opening the chat.', chatInput.extend({ limit: limitSchema.optional() }),
  ({ chat, limit }) => request(byChat(chat) + '/messages' + (limit ? `?limit=${limit}` : '')));
tool('search_messages', 'Search stored messages by a text substring.', optionalChat.extend({
  query: z.string().min(1), limit: limitSchema.optional(),
}), ({ chat, query, limit }) => {
  const params = new URLSearchParams({ q: query });
  if (chat) params.set('chat', chat);
  if (limit) params.set('limit', String(limit));
  return request('/messages/search?' + params);
});
tool('get_contact_profile', 'Get the contact profile and current mode.', chatInput, ({ chat }) =>
  request(byChat(chat) + '/contact'));
tool('set_contact_profile', 'Update the contact style profile.', chatInput.extend({ profile: z.string() }),
  ({ chat, profile }) => request(byChat(chat) + '/contact', 'PATCH', { profile }));
tool('create_draft', 'Draft a reply from the stored thread according to the contact mode.', chatInput,
  ({ chat }) => request(byChat(chat) + '/drafts', 'POST'));
tool('list_drafts', 'List current draft revisions.', optionalChat,
  ({ chat }) => request('/drafts' + (chat ? '?chat=' + encodeURIComponent(chat) : '')));
tool('regenerate_draft', 'Generate a new revision of a pending or failed draft.',
  revisionSchema.extend({ id: z.uuid() }), ({ id, revision }) =>
    request(`/drafts/${id}/regenerate`, 'POST', { revision }));
tool('approve_draft', 'Request approval of an exact draft revision, subject to the contact mode.',
  revisionSchema.extend({ id: z.uuid() }), ({ id, revision }) =>
    request(`/mcp/drafts/${id}/approve`, 'POST', { revision }));
tool('send_message', 'Send or queue a message according to the contact mode.', chatInput.extend({ text: textSchema }),
  ({ chat, text }) => request(byChat(chat) + '/send', 'POST', { text }));

await server.connect(new StdioServerTransport());
