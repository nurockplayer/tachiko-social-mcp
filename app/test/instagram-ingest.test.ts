import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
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
  inbox: [{ key: null, title: 'Demo group', preview: 'First fixture', time: '1m', unread: true, direction: 'in' }],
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

it('dedupes an inbox preview and its loaded message, then drafts once per new inbound turn', async () => {
  const headers = { Origin: origin };
  const since = store.notificationSince();
  expect((await post(inbox, headers)).status).toBe(200);
  expect((await post({ ...inbox, observedAt: 120_000, inbox: [{ ...inbox.inbox[0], time: '2m' }] }, headers))
    .status).toBe(200);
  const open: InstagramSnapshot = { observedAt: 180_000, inbox: [], thread: {
    key: 'fixture-thread', title: 'Demo group', messages: [
      { sender: 'Fixture A', text: 'First fixture', time: '', direction: 'in' },
      { sender: null, text: 'Fixture answer', time: '', direction: 'out' },
    ],
  } };
  expect((await post(open, headers)).status).toBe(200);
  open.thread!.messages.push(
    { sender: 'Fixture B', text: 'Second fixture', time: '', direction: 'in' },
    { sender: 'Fixture B', text: 'Second fixture', time: '', direction: 'in' },
  );
  expect((await post(open, headers)).status).toBe(200);
  expect((await post(open, headers)).status).toBe(200);
  expect((await post(inbox, headers)).status).toBe(200);
  await new Watcher(hub).poll();

  const id = 'instagram:title:Demo group';
  expect(store.chats()).toEqual([expect.objectContaining({ id, platform: 'instagram', mode: 'suggest' })]);
  expect(store.thread(id).map(({ direction, text }) => [direction, text])).toEqual([
    ['in', 'First fixture'], ['out', 'Fixture answer'], ['in', 'Second fixture'], ['in', 'Second fixture'],
  ]);
  expect(store.drafts(id).map(draft => draft.status)).toEqual(['pending', 'pending', 'pending']);
  expect(backend.mock.calls.map(([context]) => context.recent.map(turn => turn.text))).toEqual([
    ['First fixture'], ['First fixture', 'Fixture answer', 'Second fixture'],
    ['First fixture', 'Fixture answer', 'Second fixture', 'Second fixture'],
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

it('defers same-title keyless rows and keeps their keyed previews and drafts separate', async () => {
  const headers = { Origin: origin };
  const first = inbox.inbox[0];
  const second = { ...first, preview: 'A different fixture' };
  expect((await post({ ...inbox, inbox: [first, second] }, headers)).status).toBe(200);
  expect((await post({ ...inbox, observedAt: 120_000 }, headers)).status).toBe(200);
  expect(store.chats()).toEqual([]);

  expect((await post({ ...inbox, observedAt: 180_000, inbox: [
    { ...first, key: 'fixture-one' }, second,
  ] }, headers)).status).toBe(200);
  expect((await post({ ...inbox, observedAt: 240_000, inbox: [
    { ...second, key: 'fixture-two' },
  ] }, headers)).status).toBe(200);
  await new Watcher(hub).poll();
  expect(store.chats().map(chat => chat.id).sort()).toEqual(['instagram:fixture-one', 'instagram:fixture-two']);
  expect(store.thread('instagram:fixture-one').map(message => message.text)).toEqual([first.preview]);
  expect(store.thread('instagram:fixture-two').map(message => message.text)).toEqual([second.preview]);
  expect(backend.mock.calls.map(([context]) => context.recent.map(turn => turn.text)))
    .toEqual([[first.preview], [second.preview]]);
});

it('stores consecutive identical inbox messages when the displayed age resets', async () => {
  const headers = { Origin: origin };
  const row = inbox.inbox[0];
  const first = { ...inbox, inbox: [{ ...row, time: 'now' }] };
  const ageTick = { ...inbox, observedAt: 120_000 };
  const second = { ...first, observedAt: 180_000 };
  for (const snapshot of [first, ageTick, first, second, second]) {
    expect((await post(snapshot, headers)).status).toBe(200);
  }
  await new Watcher(hub).poll();
  const id = 'instagram:title:Demo group';
  expect(store.thread(id).map(message => message.text)).toEqual([row.preview, row.preview]);
  expect(store.drafts(id)).toHaveLength(2);
});
