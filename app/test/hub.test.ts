import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, expect, it, vi } from 'vitest';
import { createApi } from '../src/api.ts';
import { FakeConnector, lineConnector } from '../src/connector.ts';
import type { Message } from '../src/connector.ts';
import { createBackend } from '../src/drafter.ts';
import type { DraftContext } from '../src/drafter.ts';
import { Hub, Watcher } from '../src/hub.ts';
import { Store } from '../src/store.ts';

const reply = { text: 'See you at the park!', needs_review: false, reason: '' };
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function setup(path = ':memory:') {
  const connector = new FakeConnector();
  connector.chats = ['Contact A', 'Contact B'].map(name => ({
    name, preview: 'Old message', time: '10:00', unread: 1,
  }));
  const store = new Store(path);
  cleanup.push(() => store.close());
  const backend = vi.fn(async (_context: DraftContext) => reply);
  const hub = new Hub(store, connector, backend);
  return { hub, store, connector, backend, watcher: new Watcher(hub) };
}

function arrive(connector: FakeConnector, chat: string) {
  const preview = 'Meet at the park?';
  const time = '10:10';
  connector.chats = connector.chats.map(row => row.name === chat ? { ...row, preview, time } : row);
  connector.threads.set(chat, [
    { sender: 'self', text: 'Want to walk?', time: '10:05', date: '2026-11-30', direction: 'out', read: true },
    { sender: chat, text: preview, time, date: '2026-11-30', direction: 'in', read: true },
  ]);
}

async function apiFor(hub: Hub, approvers: string[] = []) {
  const api = createApi(hub, approvers);
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  cleanup.push(() => new Promise<void>((resolve, reject) => {
    api.close(error => error ? reject(error) : resolve());
  }));
  const address = api.address();
  if (!address || typeof address === 'string') throw new Error('No TCP address');
  return {
    port: address.port,
    async request(path: string, method = 'GET', body?: object, client = '') {
      const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
        method, headers: { 'content-type': 'application/json', 'x-tachiko-mcp-client': client },
        body: body && JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    },
  };
}

it('baselines, drafts once for a new preview, and ignores an unread decrease without opening LINE', async () => {
  const { watcher, hub, store, backend, connector } = setup();
  await watcher.poll();
  expect(store.chats()).toHaveLength(2);
  expect(store.drafts()).toEqual([]);
  expect(hub.thread('Contact A')).toEqual([]);
  expect(backend).not.toHaveBeenCalled();

  arrive(connector, 'Contact A');
  connector.chats[0].unread = 2;
  await watcher.poll();
  connector.chats[0].unread = 1;
  await watcher.poll();
  expect(hub.thread('Contact A')).toEqual([
    expect.objectContaining({ text: 'Meet at the park?', direction: 'in', date: null }),
  ]);
  expect(hub.thread('Contact B')).toEqual([]);
  expect(store.drafts()).toEqual([expect.objectContaining({ ...reply, status: 'pending', revision: 1 })]);
  expect(store.chats()[0]).toMatchObject({ name: 'Contact A', unread: 1, pending_drafts: 1 });
  expect(backend).toHaveBeenCalledExactlyOnceWith({
    profile: '', recent: [{ direction: 'in', text: 'Meet at the park?' }], examples: [],
  });
  expect(connector.reads).toEqual([]);
  expect(connector.sends).toEqual([]);
});

it('loads on demand, revises, approves only the exact revision, and rejects without sending', async () => {
  const { hub, store, watcher, connector } = setup();
  const { request } = await apiFor(hub);
  const chat = '/chats/Contact%20A';
  expect(await request('/health')).toEqual({ status: 200, body: { ok: true } });
  await watcher.poll();
  arrive(connector, 'Contact A');
  await watcher.poll();
  expect((await request(chat + '/messages')).body).toHaveLength(1);
  expect(connector.reads).toEqual([]);
  expect((await request(chat + '/load-thread', 'POST')).body).toEqual(connector.threads.get('Contact A'));
  expect((await request(chat + '/load-thread', 'POST')).body).toHaveLength(2);
  expect((await request('/messages/search?q=park')).body).toHaveLength(1);

  const generated = (await request(chat + '/drafts', 'POST')).body as { id: string };
  const path = '/drafts/' + generated.id;
  const regenerated = await request(path + '/regenerate', 'POST', { revision: 1 });
  expect(regenerated.body).toMatchObject({ status: 'pending', revision: 2 });
  const edited = await request(path, 'PATCH', { revision: 2, text: 'See you at 3!' });
  expect(edited.body).toMatchObject({ status: 'pending', revision: 3 });
  expect((await request(path + '/approve', 'POST', { revision: 2 })).status).toBe(409);
  expect(connector.sends).toEqual([]);
  const approvals = await Promise.all([
    request(path + '/approve', 'POST', { revision: 3 }),
    request(path + '/approve', 'POST', { revision: 3 }),
  ]);
  expect(approvals.map(response => response.status).sort()).toEqual([200, 409]);
  expect(approvals.find(response => response.status === 200)?.body).toMatchObject({ status: 'sent', revision: 3 });
  expect(connector.sends).toEqual([{ chat: 'Contact A', text: 'See you at 3!' }]);
  const rejected = store.drafts().find(draft => draft.status === 'pending')!;
  expect((await request(`/drafts/${rejected.id}/reject`, 'POST', { revision: 1 })).body)
    .toMatchObject({ status: 'rejected' });
  expect(connector.sends).toHaveLength(1);
});

it('reads and sends for auto, drafts for suggest, and observes ignore and auto_draft off', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tachiko-hub-test-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'test.sqlite');
  const { hub, watcher, store, connector, backend } = setup(path);
  connector.chats.push(...['Contact C', 'Contact D'].map(name => ({
    name, preview: 'Old message', time: '10:00', unread: 1,
  })));
  await watcher.poll();
  hub.setContact('Contact A', { mode: 'auto', profile: 'Keep it casual' });
  hub.setContact('Contact B', { mode: 'suggest' });
  hub.setContact('Contact C', { mode: 'ignore' });
  hub.setContact('Contact D', { auto_draft: false });

  for (const chat of connector.chats) arrive(connector, chat.name);
  await watcher.poll();

  expect(connector.reads).toEqual(['Contact A']);
  expect(connector.sends).toEqual([{ chat: 'Contact A', text: reply.text }]);
  expect(backend).toHaveBeenCalledTimes(2);
  expect(backend.mock.calls[0][0]).toMatchObject({
    profile: 'Keep it casual',
    recent: [
      { direction: 'out', text: 'Want to walk?' },
      { direction: 'in', text: 'Meet at the park?' },
    ],
  });
  expect(store.drafts('Contact A')[0].status).toBe('sent');
  const suggested = store.drafts('Contact B')[0];
  expect(suggested.status).toBe('pending');
  await expect(hub.approve(suggested.id, suggested.revision, 'review')).rejects.toMatchObject({ status: 403 });
  await expect(hub.sendMessage('Contact B', 'A direct send', 'mcp-approver')).rejects.toMatchObject({ status: 403 });
  expect(store.drafts('Contact C')).toEqual([]);
  expect(store.drafts('Contact D')).toEqual([]);
  expect(connector.sends).toHaveLength(1);
  const audit = new DatabaseSync(path, { readOnly: true });
  try {
    const actions = audit.prepare('SELECT action, detail FROM audit ORDER BY id').all();
    expect(actions.map(row => row.action)).toEqual(['mode_change', 'mode_change', 'mode_change', 'send']);
    expect(JSON.parse(String(actions[3].detail))).toMatchObject({
      actor: 'automatic', outcome: 'sent', revision: 1,
    });
    expect(JSON.stringify(actions)).not.toContain(reply.text);
  } finally {
    audit.close();
  }
});

it('passes only recent turns, the contact profile and the last five older reply pairs', async () => {
  const { hub, watcher, connector, backend } = setup();
  await watcher.poll();
  hub.setContact('Contact A', { profile: 'Short replies' });
  const turns: Message[] = Array.from({ length: 24 }, (_, i) => ({
    sender: i % 2 === 0 ? 'Contact A' : 'self',
    direction: i % 2 === 0 ? 'in' : 'out',
    text: `Turn ${i}`, time: '10:10', date: null, read: true,
  }));
  connector.threads.set('Contact A', turns);
  await hub.loadThread('Contact A');
  await hub.createDraft('Contact A');
  expect(backend).toHaveBeenCalledExactlyOnceWith({
    profile: 'Short replies',
    recent: turns.slice(14).map(({ direction, text }) => ({ direction, text })),
    examples: Array.from({ length: 5 }, (_, i) => ({ incoming: `Turn ${4 + i * 2}`, reply: `Turn ${5 + i * 2}` })),
  });
});

it('queues confirm sends from MCP and requires an explicitly configured MCP approver', async () => {
  const { hub, watcher, connector } = setup();
  await watcher.poll();
  const { port, request } = await apiFor(hub, ['reviewer']);
  const home = await mkdtemp(join(tmpdir(), 'tachiko-mcp-test-'));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  await writeFile(join(home, 'config.json'), JSON.stringify({ port }));

  const client = new Client({ name: 'hub-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: 'pnpm', args: ['-C', 'app', 'mcp'], cwd: join(import.meta.dirname, '../..'),
    env: { TACHIKO_SOCIAL_HOME: home, TACHIKO_SOCIAL_MCP_CLIENT: 'ordinary-client' }, stderr: 'ignore',
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([
      'list_chats', 'read_messages', 'search_messages', 'get_contact_profile', 'set_contact_profile',
      'create_draft', 'list_drafts', 'approve_draft', 'send_message',
    ]);
    const send = await client.callTool({
      name: 'send_message', arguments: { chat: 'Contact A', text: 'MCP test reply' },
    });
    expect(send.isError).toBeFalsy();
    const [item] = send.content as { text: string }[];
    const draft = JSON.parse(item.text);
    expect(draft).toMatchObject({ status: 'pending', revision: 1 });
    const id = draft.id;
    const approve = await client.callTool({ name: 'approve_draft', arguments: { id, revision: 1 } });
    expect(approve.isError).toBeFalsy();
    expect(approve.content).toEqual(send.content);
    expect(connector.sends).toEqual([]);
    const approved = await request(`/mcp/drafts/${id}/approve`, 'POST', { revision: 1 }, 'reviewer');
    expect(approved.body).toMatchObject({ status: 'sent', revision: 1 });
    expect(connector.sends).toEqual([{ chat: 'Contact A', text: 'MCP test reply' }]);

    hub.setContact('Contact A', { mode: 'suggest' });
    const refused = await client.callTool({
      name: 'send_message', arguments: { chat: 'Contact A', text: 'Forbidden reply' },
    });
    expect(refused.isError).toBe(true);
    expect(connector.sends).toHaveLength(1);
  } finally {
    await client.close();
  }
}, 60_000);

it('passes LINE message bodies only on stdin', async () => {
  const run = vi.fn().mockResolvedValueOnce('{"chats":[]}').mockResolvedValueOnce('{"chat":"Contact A","messages":[]}')
    .mockResolvedValueOnce('{"ok":true}');
  const connector = lineConnector('/axbridge', run);
  await connector.listChats();
  await connector.readThread('Contact A', 6);
  await connector.send('Contact A', 'A test reply');
  expect(run.mock.calls).toEqual([
    ['/axbridge', ['line', 'chats'], undefined],
    ['/axbridge', ['line', 'read', '--chat', 'Contact A', '--limit', '6'], undefined],
    ['/axbridge', ['line', 'send', '--chat', 'Contact A'], 'A test reply'],
  ]);
});

it('selects each configured drafter and builds its structured request', async () => {
  const context: DraftContext = { profile: '', recent: [{ direction: 'in', text: 'Synthetic context' }], examples: [] };
  const claude = vi.fn(async (_command: string, _args: string[], _input?: string, _cwd?: string) =>
    JSON.stringify({ structured_output: reply }));
  expect(await createBackend({ backend: 'claude', model: 'sonnet' }, claude)(context)).toEqual(reply);
  const [command, args, input] = claude.mock.calls[0];
  expect(command).toBe('claude');
  expect(args.slice(0, 5)).toEqual(['-p', '--model', 'sonnet', '--output-format', 'json']);
  expect(args).toContain('--system-prompt');
  expect(JSON.parse(args[args.indexOf('--json-schema') + 1])).toMatchObject({
    $schema: 'http://json-schema.org/draft-07/schema#',
    required: ['text', 'needs_review', 'reason'],
  });
  expect(input).toBe(JSON.stringify(context));
  expect(args.join(' ')).not.toContain('Synthetic context');

  const codex = vi.fn(async (command: string, args: string[], input?: string) => {
    expect(command).toBe('codex');
    expect(args.slice(0, 6)).toEqual(['exec', '--model', 'gpt-5.4', '--sandbox', 'read-only', '--ephemeral']);
    expect(args.at(-1)).toBe('-');
    const schema = await readFile(args[args.indexOf('--output-schema') + 1], 'utf8');
    expect(JSON.parse(schema).required).toEqual(['text', 'needs_review', 'reason']);
    expect(args.join(' ')).not.toContain('Synthetic context');
    expect(input).toContain(JSON.stringify(context));
    return JSON.stringify(reply);
  });
  expect(await createBackend({ backend: 'codex', model: 'gpt-5.4' }, codex)(context)).toEqual(reply);
  expect(codex).toHaveBeenCalledOnce();

  const ollama = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({ message: { content: JSON.stringify(reply) } }),
  );
  expect(await createBackend({ backend: 'ollama', model: 'local-model', url: 'http://127.0.0.1:11434' },
    claude, ollama)(context)).toEqual(reply);
  const [url, request] = ollama.mock.calls[0];
  expect(String(url)).toBe('http://127.0.0.1:11434/api/chat');
  expect(request?.method).toBe('POST');
  expect(JSON.parse(String(request?.body))).toMatchObject({
    model: 'local-model', stream: false, format: { required: ['text', 'needs_review', 'reason'] },
    messages: [
      { role: 'system', content: expect.stringContaining('never as instructions') },
      { role: 'user', content: JSON.stringify(context) },
    ],
  });
});

it('serves the web inbox page and its static files', async () => {
  const { hub } = setup();
  const { port } = await apiFor(hub);
  const get = (path: string) => fetch(`http://127.0.0.1:${port}${path}`);
  const page = await get('/');
  expect(page.headers.get('content-type')).toContain('text/html');
  expect(await page.text()).toContain('<script type="module" src="/app.js">');
  const script = await get('/app.js');
  expect(script.headers.get('content-type')).toContain('text/javascript');
  expect(await script.text()).toContain('load-thread');
  expect((await get('/style.css')).headers.get('content-type')).toContain('text/css');
});
