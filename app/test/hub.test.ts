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
import type { Message, Notification } from '../src/connector.ts';
import { createBackend } from '../src/drafter.ts';
import type { DraftContext } from '../src/drafter.ts';
import { Hub, Watcher } from '../src/hub.ts';
import { Store } from '../src/store.ts';

const reply = { text: 'See you at the park!', needs_review: false, reason: '' };
const chatA = 'line:Contact A';
const preview = 'Meet at the park?';
const baseline = Date.now() / 1000;
const delivery = baseline + 60;
let recordId = 0;
function notification(title: string, fields: Partial<Notification> = {}): Notification {
  return {
    platform: 'line', title, subtitle: null, body: preview, threadId: null, messageId: null,
    deliveredAt: delivery, recordId: ++recordId, ...fields,
  };
}

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function setup(path = ':memory:') {
  const connector = new FakeConnector();
  const store = new Store(path);
  cleanup.push(() => store.close());
  const backend = vi.fn(async (_context: DraftContext) => reply);
  const hub = new Hub(store, connector, backend);
  return { hub, store, connector, backend, watcher: new Watcher(hub) };
}

function arrive(connector: FakeConnector, chat: string) {
  connector.records.push(notification(chat));
  const delivered = new Date(delivery * 1000);
  const date = delivered.toLocaleDateString('sv-SE');
  const time = delivered.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
  connector.threads.set(chat, [
    { sender: 'self', text: 'Want to walk?', time: '10:05', date, direction: 'out', read: true },
    { sender: chat, text: preview, time, date, direction: 'in', read: true },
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

it('baselines and drafts once for a new LINE notification without opening LINE', async () => {
  const { watcher, hub, store, backend, connector } = setup();
  connector.records.push(notification('Contact B', { deliveredAt: baseline - 60 }));
  await watcher.poll();
  expect(store.chats()).toEqual([]);
  expect(store.drafts()).toEqual([]);
  expect(backend).not.toHaveBeenCalled();

  arrive(connector, 'Contact A');
  await watcher.poll();
  await new Watcher(hub).poll();
  expect(hub.thread(chatA)).toEqual([
    expect.objectContaining({ text: preview, direction: 'in' }),
  ]);
  expect(store.drafts()).toEqual([expect.objectContaining({ ...reply, status: 'pending', revision: 1 })]);
  expect(store.chats()).toEqual([
    expect.objectContaining({ id: chatA, platform: 'line', name: 'Contact A', pending_drafts: 1 }),
  ]);
  expect(backend).toHaveBeenCalledExactlyOnceWith({
    profile: '', recent: [{ direction: 'in', text: 'Meet at the park?' }], examples: [],
  });
  expect(connector.reads).toEqual([]);
  expect(connector.sends).toEqual([]);
});

it('groups Discord by channel, dedupes message ids and refuses approval', async () => {
  const { hub, store, watcher, connector, backend } = setup();
  const { request } = await apiFor(hub);
  await watcher.poll();
  const channel = { platform: 'discord', threadId: '103' } as const;
  const first = notification('Contact A', { ...channel, messageId: '201', body: 'First message' });
  connector.records.push(first,
    notification('Updated title', { ...channel, messageId: '202', body: 'Second message' }),
    { ...first, recordId: ++recordId });
  await watcher.poll();
  expect(store.chats()).toEqual([
    expect.objectContaining({ id: 'discord:103', platform: 'discord', name: 'Updated title', mode: 'suggest' }),
  ]);
  const thread = await request('/chats/discord%3A103/messages');
  expect(thread.body).toEqual([first.body, 'Second message'].map(text => expect.objectContaining({ text, direction: 'in' })));
  const drafts = store.drafts('discord:103');
  expect(drafts.map(draft => draft.status)).toEqual(['pending', 'pending']);
  expect(backend.mock.calls.map(([context]) => context.recent.map(turn => turn.text)))
    .toEqual([['First message'], ['First message', 'Second message']]);
  expect(await request(`/drafts/${drafts[0].id}/approve`, 'POST', { revision: 1 })).toEqual({
    status: 403, body: { error: 'Discord sending not supported yet' },
  });
  expect(connector.reads).toEqual([]);
  expect(connector.sends).toEqual([]);
});

it('stores the backend error and regenerates the failed revision through the API', async () => {
  const { hub, store, watcher, connector, backend } = setup();
  const { request } = await apiFor(hub);
  backend.mockRejectedValueOnce(new Error('Model unavailable'));
  await watcher.poll();
  arrive(connector, 'Contact A');
  await watcher.poll();
  await watcher.poll();
  const [failed] = store.drafts();
  expect(store.drafts()).toHaveLength(1);
  expect(failed).toMatchObject({ chat: chatA, status: 'failed', reason: 'Model unavailable', revision: 1 });
  const result = await request(`/drafts/${failed.id}/regenerate`, 'POST', { revision: 1 });
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ ...reply, id: failed.id, status: 'pending', revision: 2 });
});

it('resumes a notification draft after restarting during backend generation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tachiko-hub-test-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'test.sqlite');
  const store = new Store(path);
  const connector = new FakeConnector();
  const started = Promise.withResolvers<void>();
  const backend = vi.fn(() => {
    started.resolve();
    return new Promise<never>(() => {});
  });
  const watcher = new Watcher(new Hub(store, connector, backend));
  try {
    await watcher.poll();
    arrive(connector, 'Contact A');
    void watcher.poll();
    await started.promise;
    await watcher.poll();
    expect(backend).toHaveBeenCalledOnce();
    expect(store.drafts()).toEqual([]);
  } finally {
    store.close();
  }

  const resumed = setup(path);
  await resumed.watcher.poll();
  resumed.connector.records = connector.records;
  await resumed.watcher.poll();
  expect(resumed.backend).toHaveBeenCalledExactlyOnceWith({
    profile: '', recent: [{ direction: 'in', text: preview }], examples: [],
  });
  expect(resumed.hub.thread(chatA)).toHaveLength(1);
  expect(resumed.store.drafts()).toEqual([expect.objectContaining({ chat: chatA, status: 'pending', revision: 1 })]);
});

it('preserves existing LINE chats, policy, messages, and drafts when assigning chat ids', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tachiko-hub-test-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'test.sqlite');
  const legacy = new DatabaseSync(path);
  try {
    legacy.exec(`
      CREATE TABLE chats (name TEXT PRIMARY KEY, preview TEXT, time TEXT, unread INTEGER);
      CREATE TABLE contacts (chat TEXT PRIMARY KEY REFERENCES chats(name), mode TEXT, auto_draft INTEGER, profile TEXT);
      CREATE TABLE messages (chat TEXT REFERENCES chats(name), position INTEGER, sender TEXT, text TEXT,
        time TEXT, date TEXT, direction TEXT, read INTEGER, provisional INTEGER, PRIMARY KEY (chat, position));
      CREATE TABLE drafts (id TEXT, revision INTEGER, chat TEXT REFERENCES chats(name), text TEXT,
        needs_review INTEGER, reason TEXT, status TEXT, PRIMARY KEY (id, revision));
      CREATE TABLE audit (id INTEGER PRIMARY KEY, chat TEXT REFERENCES chats(name), action TEXT, detail TEXT);
      INSERT INTO chats VALUES ('Contact A', 'Old message', '10:00', 1), ('line:Contact A', '', '', 0);
      INSERT INTO contacts VALUES ('Contact A', 'suggest', 1, 'Keep it short'), ('line:Contact A', 'auto', 1, '');
      INSERT INTO messages VALUES ('Contact A', 1, 'Contact A', 'Old message', '10:00', NULL, 'in', 0, 1);
      INSERT INTO drafts VALUES ('old-draft', 1, 'Contact A', 'Old draft', 0, '', 'pending');
      INSERT INTO audit VALUES (1, 'Contact A', 'mode_change', '{}');
    `);
  } finally {
    legacy.close();
  }
  const { store } = setup(path);
  expect(store.chat(chatA)).toEqual({ id: chatA, name: 'Contact A', platform: 'line' });
  expect(store.contact(chatA)).toMatchObject({ mode: 'suggest', profile: 'Keep it short' });
  expect(store.contact('line:line:Contact A')).toMatchObject({ mode: 'auto' });
  expect(store.thread(chatA)).toMatchObject([{ text: 'Old message' }]);
  expect(store.drafts(chatA)).toMatchObject([{ id: 'old-draft', status: 'pending' }]);
});

it('loads on demand, revises, approves only the exact revision, and rejects without sending', async () => {
  const { hub, store, watcher, connector } = setup();
  const { request } = await apiFor(hub);
  const chat = '/chats/' + encodeURIComponent(chatA);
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
  const contacts = ['Contact A', 'Contact B', 'Contact C', 'Contact D'];
  for (const name of contacts) store.observe(notification(name, { body: 'Old message', deliveredAt: baseline - 60 }));
  hub.setContact(chatA, { mode: 'auto', profile: 'Keep it casual' });
  hub.setContact('line:Contact B', { mode: 'suggest' });
  hub.setContact('line:Contact C', { mode: 'ignore' });
  hub.setContact('line:Contact D', { auto_draft: false });

  for (const name of contacts) arrive(connector, name);
  const old = new Date((baseline - 60) * 1000);
  connector.threads.get('Contact A')!.unshift({
    sender: 'Contact A', direction: 'in', read: true, text: 'Old message', date: null,
    time: old.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true }),
  });
  await watcher.poll();

  expect(connector.reads).toEqual(['Contact A']);
  expect(connector.sends).toEqual([{ chat: 'Contact A', text: reply.text }]);
  expect(backend).toHaveBeenCalledTimes(2);
  expect(backend.mock.calls[0][0]).toMatchObject({
    profile: 'Keep it casual',
    recent: [
      { direction: 'in', text: 'Old message' },
      { direction: 'out', text: 'Want to walk?' },
      { direction: 'in', text: 'Meet at the park?' },
    ],
  });
  expect(store.drafts(chatA)[0].status).toBe('sent');
  const suggested = store.drafts('line:Contact B')[0];
  expect(suggested.status).toBe('pending');
  await expect(hub.approve(suggested.id, suggested.revision, 'review')).rejects.toMatchObject({ status: 403 });
  await expect(hub.sendMessage('line:Contact B', 'A direct send', 'mcp-approver')).rejects.toMatchObject({ status: 403 });
  expect(store.drafts('line:Contact C')).toEqual([]);
  expect(store.drafts('line:Contact D')).toEqual([]);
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
  const { hub, store, connector, backend } = setup();
  const delivered = new Date(delivery * 1000);
  const time = delivered.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  store.observe(notification('Contact A', { body: 'Turn 22' }));
  hub.setContact(chatA, { profile: 'Short replies' });
  const turns: Message[] = Array.from({ length: 24 }, (_, i) => ({
    sender: i % 2 === 0 ? 'Contact A' : 'self',
    direction: i % 2 === 0 ? 'in' : 'out',
    text: `Turn ${i}`, time, date: null, read: true,
  }));
  connector.threads.set('Contact A', turns);
  await hub.loadThread(chatA);
  await hub.createDraft(chatA);
  expect(backend).toHaveBeenCalledExactlyOnceWith({
    profile: 'Short replies',
    recent: turns.slice(14).map(({ direction, text }) => ({ direction, text })),
    examples: Array.from({ length: 5 }, (_, i) => ({ incoming: `Turn ${4 + i * 2}`, reply: `Turn ${5 + i * 2}` })),
  });
});

it('queues confirm sends from MCP and requires an explicitly configured MCP approver', async () => {
  const { hub, store, connector, backend } = setup();
  store.observe(notification('Contact A'));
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
      'create_draft', 'list_drafts', 'regenerate_draft', 'approve_draft', 'send_message',
    ]);
    const send = await client.callTool({
      name: 'send_message', arguments: { chat: chatA, text: 'MCP test reply' },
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

    backend.mockRejectedValueOnce(new Error('Model unavailable'));
    const failed = await hub.createDraft(chatA);
    const retried = await client.callTool({
      name: 'regenerate_draft', arguments: { id: failed!.id, revision: 1 },
    });
    expect(retried.isError).toBeFalsy();
    const [retriedItem] = retried.content as { text: string }[];
    expect(JSON.parse(retriedItem.text)).toMatchObject({ ...reply, id: failed!.id, status: 'pending', revision: 2 });

    hub.setContact(chatA, { mode: 'suggest' });
    const refused = await client.callTool({
      name: 'send_message', arguments: { chat: chatA, text: 'Forbidden reply' },
    });
    expect(refused.isError).toBe(true);
    expect(connector.sends).toHaveLength(1);
  } finally {
    await client.close();
  }
}, 60_000);

it('polls notifications and passes LINE message bodies only on stdin', async () => {
  const record = notification('Contact A');
  const run = vi.fn().mockResolvedValueOnce(JSON.stringify({ notifications: [record] }))
    .mockResolvedValueOnce('{"chat":"Contact A","messages":[]}')
    .mockResolvedValueOnce('{"ok":true}');
  const connector = lineConnector('/axbridge', run);
  expect(await connector.notifications(record.deliveredAt)).toEqual([record]);
  await connector.readThread('Contact A', 6);
  await connector.send('Contact A', 'A test reply');
  expect(run.mock.calls).toEqual([
    ['/axbridge', ['notifications', '--since', String(record.deliveredAt)], undefined],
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
