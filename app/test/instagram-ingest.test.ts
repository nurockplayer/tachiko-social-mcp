import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApi } from '../src/api.ts';
import { FakeConnector } from '../src/connector.ts';
import type { DraftContext } from '../src/drafter.ts';
import { Hub, Watcher } from '../src/hub.ts';
import type { InstagramSnapshot } from '../src/instagram.ts';
import { Store } from '../src/store.ts';

const manifest = JSON.parse(readFileSync(new URL('../../connectors/brave-instagram/manifest.json', import.meta.url), 'utf8'));
const digest = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex');
const origin = 'chrome-extension://' + digest.slice(0, 32).replace(/./g, digit => String.fromCharCode(97 + parseInt(digit, 16)));
const path = '/api/ingest/instagram';
const inbox: InstagramSnapshot = {
  observedAt: 60_000,
  inbox: [{ rowId: '4b0873e2-28ab-4042-8ad9-a4dc974b6705', key: null, title: 'Demo group', preview: 'First fixture', time: '1m', unread: true, direction: 'in' }],
  thread: null,
};
let store: Store;
let api: ReturnType<typeof createApi>;
let hub: Hub;
let connector: FakeConnector;
let base: string;
const backend = vi.fn(async (_context: DraftContext) => ({ text: 'Fixture reply', needs_review: false, reason: '' }));

beforeEach(async () => {
  store = new Store(':memory:');
  connector = new FakeConnector();
  backend.mockClear();
  hub = new Hub(store, connector, backend);
  api = createApi(hub, []);
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  const address = api.address();
  if (!address || typeof address === 'string') throw new Error('No TCP address');
  base = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => api.close(error => error ? reject(error) : resolve()));
  store.close();
});

function post(body: object, headers: Record<string, string> = {}) {
  return fetch(base + path, { method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...headers } });
}

it('requires the manifest origin, the loopback Host, and a valid snapshot', async () => {
  expect((await post(inbox)).status).toBe(403);
  expect((await post(inbox, { Origin: base })).status).toBe(403);
  expect((await post(inbox, { Origin: 'chrome-extension://' + 'a'.repeat(32) })).status).toBe(403);
  const badHostStatus = await new Promise<number | undefined>((resolve, reject) => {
    const call = request(base + path, {
      method: 'POST', headers: { Origin: origin, Host: 'localhost', 'Content-Type': 'application/json' },
    }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    call.on('error', reject);
    call.end(JSON.stringify(inbox));
  });
  expect(badHostStatus).toBe(403);
  expect((await post({ ...inbox, inbox: [{ unread: 'true' }] }, { Origin: origin })).status).toBe(400);
  expect((await fetch(base + '/chats', { headers: { Origin: origin } })).status).toBe(403);
  expect(store.chats()).toEqual([]);
});

it('stores and drafts from open threads under their IDs, independently of inbox signals', async () => {
  const headers = { Origin: origin };
  const since = store.notificationSince();
  expect((await post(inbox, headers)).status).toBe(200);
  const open: InstagramSnapshot = { observedAt: 180_000, inbox: [], thread: {
    key: 'fixture-thread', title: 'Demo group', messages: [
      { sender: null, text: 'First fixture', time: '', direction: 'in' },
      { sender: null, text: 'Fixture answer', time: '', direction: 'out' },
    ],
  } };
  expect((await post(open, headers)).status).toBe(200);
  expect((await post({ ...open, thread: { ...open.thread!, key: 'other-thread' } }, headers)).status).toBe(200);
  open.thread!.title = 'Renamed group';
  open.thread!.messages.push(
    { sender: 'Fixture B', text: 'Second fixture', time: '', direction: 'in' },
    { sender: 'Fixture B', text: 'Second fixture', time: '', direction: 'in' },
  );
  expect((await post(open, headers)).status).toBe(200);
  expect((await post(open, headers)).status).toBe(200);
  await new Watcher(hub).poll();

  const id = 'instagram:fixture-thread';
  expect(store.chats().map(chat => chat.id).sort()).toEqual([id, 'instagram:other-thread']);
  expect(store.chat(id)?.name).toBe('Renamed group');
  expect(store.thread(id).map(({ direction, text }) => [direction, text])).toEqual([
    ['in', 'First fixture'], ['out', 'Fixture answer'], ['in', 'Second fixture'], ['in', 'Second fixture'],
  ]);
  expect(store.thread('instagram:other-thread')).toHaveLength(2);
  expect(store.drafts(id)).toHaveLength(2);
  expect(store.instagramSignals()).toHaveLength(1);
  expect(backend.mock.calls.map(([context]) => context.recent.map(turn => turn.text))).toEqual([
    ['First fixture', 'Fixture answer', 'Second fixture'],
    ['First fixture', 'Fixture answer', 'Second fixture', 'Second fixture'],
    ['First fixture'],
  ]);
  expect(store.notificationSince()).toBe(since);

  const draft = store.drafts(id)[0];
  expect(hub.setContact(id, { mode: 'confirm' }).mode).toBe('confirm');
  expect(() => hub.setContact(id, { mode: 'auto' })).toThrow('Instagram sending not supported');
  await expect(hub.approve(draft.id, draft.revision, 'review')).rejects.toThrow('Instagram sending not supported');
  await expect(hub.sendMessage(id, 'Fixture response', 'mcp-approver')).rejects.toThrow('Instagram sending not supported');
  expect(() => hub.loadThread(id)).toThrow('Instagram threads are loaded in Brave');
  expect(connector.sends).toEqual([]);
  expect(connector.reads).toEqual([]);
});

it('keeps newer stored messages after an overlapping older thread window', async () => {
  const headers = { Origin: origin };
  const snapshot = (texts: string[]): InstagramSnapshot => ({
    observedAt: 60_000, inbox: [], thread: {
      key: 'fixture-thread', title: 'Demo group', messages: texts.map(text => ({
        sender: 'Fixture sender', text, time: '', direction: 'in',
      })),
    },
  });
  expect((await post(snapshot(['B', 'C']), headers)).status).toBe(200);
  expect((await post(snapshot(['A', 'B']), headers)).status).toBe(200);
  expect(store.thread('instagram:fixture-thread').map(message => message.text)).toEqual(['A', 'B', 'C']);
  expect(store.notificationDrafts()).toEqual([]);
});

it('keeps same-title keyless signals separate and creates one suggestion per unread episode', async () => {
  const headers = { Origin: origin };
  const first = inbox.inbox[0];
  const second = { ...first, rowId: 'a17ddf5d-072a-4b88-ad04-a7daf5cf34ca', preview: 'A different fixture' };
  const snapshots = [
    [first], [first], [{ ...first, preview: 'Latest fixture in episode', time: 'now' }],
    [second], [{ ...first, unread: false }], [first], [first],
  ];
  for (const [index, rows] of snapshots.entries()) {
    expect((await post({ ...inbox, observedAt: 60_000 * (index + 1), inbox: rows }, headers)).status).toBe(200);
  }
  await new Watcher(hub).poll();

  expect(store.chats()).toEqual([]);
  expect(store.search('fixture', undefined, 10)).toEqual([]);
  const signals = await (await fetch(base + '/instagram/signals')).json() as ReturnType<Store['instagramSignals']>;
  expect(signals.map(signal => [signal.threadKey, signal.preview, signal.draft?.status])).toEqual([
    [null, first.preview, 'pending'], [null, second.preview, 'pending'], [null, 'Latest fixture in episode', 'pending'],
  ]);
  expect(backend.mock.calls.map(([context]) => context)).toEqual([
    { profile: '', recent: [{ direction: 'in', text: 'Latest fixture in episode' }], examples: [] },
    { profile: '', recent: [{ direction: 'in', text: second.preview }], examples: [] },
    { profile: '', recent: [{ direction: 'in', text: first.preview }], examples: [] },
  ]);

  const ui = new JSDOM(await (await fetch(base)).text(), { url: base, runScripts: 'outside-only' });
  try {
    ui.window.fetch = (path, options) => fetch(new URL(String(path), base), options);
    ui.window.eval(await (await fetch(base + '/app.js')).text());
    const document = ui.window.document;
    await vi.waitFor(() => expect(document.querySelectorAll('#chats li')).toHaveLength(3));
    document.querySelector<HTMLElement>('#chats li')!.click();
    expect(document.querySelector('#thread')?.textContent).toContain('草稿只參考收件匣預覽');
    expect(document.querySelector<HTMLTextAreaElement>('#draft textarea')?.value).toBe('Fixture reply');
    expect(document.querySelector('#draft .primary')?.textContent).toBe('複製');
  } finally {
    ui.window.close();
  }
});

it('uses only the preview and keyed profile to generate and regenerate suggestions', async () => {
  const headers = { Origin: origin };
  const thread = { key: 'fixture-thread', title: 'Demo group', messages: [
    { sender: 'Fixture sender', text: 'Stored history', time: '', direction: 'in' as const },
  ] };
  expect((await post({ ...inbox, inbox: [], thread }, headers)).status).toBe(200);
  hub.setContact('instagram:fixture-thread', { profile: 'Use a formal tone' });
  const row = { ...inbox.inbox[0], key: thread.key };
  expect((await post({ ...inbox, inbox: [row] }, headers)).status).toBe(200);
  expect((await post({ ...inbox, observedAt: 120_000, inbox: [{
    ...row, rowId: 'a17ddf5d-072a-4b88-ad04-a7daf5cf34ca',
  }] }, headers)).status).toBe(200);
  await new Watcher(hub).poll();
  const [signal] = store.instagramSignals();
  expect(store.instagramSignals()).toHaveLength(1);
  const draft = await hub.regenerate(signal.id, 1);
  expect(draft).toMatchObject({ revision: 2, status: 'pending' });
  expect(backend.mock.calls.map(([context]) => context)).toEqual(Array(2).fill({
    profile: 'Use a formal tone', recent: [{ direction: 'in', text: row.preview }], examples: [],
  }));
  expect(store.thread('instagram:fixture-thread').map(message => message.text)).toEqual(['Stored history']);
  hub.reject(signal.id, 2);
  expect(store.instagramSignals()).toEqual([]);
});

it('retires a suggestion when a different message arrives in the same unread episode', async () => {
  const headers = { Origin: origin };
  const first = inbox.inbox[0];
  expect((await post({ ...inbox, observedAt: 60_000, inbox: [first] }, headers)).status).toBe(200);
  await new Watcher(hub).poll();
  const [old] = store.instagramSignals();
  expect(old.draft).toMatchObject({ revision: 1, status: 'pending' });

  const newer = { ...first, preview: 'Newer fixture message', time: 'now' };
  expect((await post({ ...inbox, observedAt: 120_000, inbox: [newer] }, headers)).status).toBe(200);
  await new Watcher(hub).poll();
  const signals = store.instagramSignals();
  expect(signals.map(signal => [signal.preview, signal.draft?.status])).toEqual([['Newer fixture message', 'pending']]);
  expect(backend.mock.calls.at(-1)?.[0].recent).toEqual([{ direction: 'in', text: 'Newer fixture message' }]);
  expect(() => hub.reject(old.id, 1)).toThrow();

  // A generation for the retired signal that finishes late does not bring it back.
  store.saveInstagramSuggestion(old.id, { text: 'Late reply', needs_review: false, reason: '' }, 2, 'pending');
  expect(store.instagramSignals().map(signal => signal.id)).toEqual([signals[0].id]);
});

it('does not suggest a reply when my own message is the latest, and retires an open suggestion', async () => {
  const headers = { Origin: origin };
  const first = inbox.inbox[0];
  const mine = { ...first, preview: 'My fixture reply', direction: 'out' as const };
  expect((await post({ ...inbox, observedAt: 60_000, inbox: [mine] }, headers)).status).toBe(200);
  await new Watcher(hub).poll();
  expect(store.instagramSignals()).toEqual([]);

  expect((await post({ ...inbox, observedAt: 120_000, inbox: [first] }, headers)).status).toBe(200);
  await new Watcher(hub).poll();
  expect(store.instagramSignals()).toHaveLength(1);
  expect((await post({ ...inbox, observedAt: 150_000, inbox: [{ ...first, unread: false }] }, headers)).status).toBe(200);
  expect(store.instagramSignals()).toHaveLength(1);
  expect((await post({ ...inbox, observedAt: 180_000, inbox: [{ ...mine, unread: false }] }, headers)).status).toBe(200);
  expect(store.instagramSignals()).toEqual([]);

  // A delayed snapshot older than my reply does not bring a suggestion back.
  const other = { ...first, rowId: 'c3f1d7a0-1b7e-4a55-9d8e-2f0c6a7b9e11' };
  expect((await post({ ...inbox, observedAt: 300_000, inbox: [{ ...mine, rowId: other.rowId }] }, headers)).status).toBe(200);
  expect((await post({ ...inbox, observedAt: 240_000, inbox: [other] }, headers)).status).toBe(200);
  await new Watcher(hub).poll();
  expect(store.instagramSignals()).toEqual([]);
});
