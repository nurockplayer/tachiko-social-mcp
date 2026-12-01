import type { Chat, Connector } from './connector.ts';
import type { DraftBackend, DraftContext } from './drafter.ts';
import type { Mode, Store } from './store.ts';

type Actor = 'review' | 'mcp' | 'mcp-approver' | 'automatic';
type Revision = { id: string; revision: number };

export class HubError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

class Queue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(job: () => Promise<T>): Promise<T> {
    const result = this.tail.then(job);
    this.tail = result.catch(() => {});
    return result;
  }
}

export class Hub {
  store: Store;
  private connector: Connector;
  private backend: DraftBackend;
  private ax = new Queue();
  private drafting = new Queue();

  constructor(store: Store, connector: Connector, backend: DraftBackend) {
    this.store = store;
    this.connector = connector;
    this.backend = backend;
  }

  listChats() {
    return this.ax.run(() => this.connector.listChats());
  }

  contact(chat: string) {
    const contact = this.store.contact(chat);
    if (!contact) throw new HubError(404, 'Chat not found');
    return contact;
  }

  setContact(chat: string, patch: { mode?: Mode; auto_draft?: boolean; profile?: string }) {
    return this.store.setContact(chat, this.contact(chat), patch);
  }

  thread(chat: string) {
    this.contact(chat);
    return this.store.thread(chat);
  }

  loadThread(chat: string) {
    this.contact(chat);
    return this.ax.run(async () => {
      this.store.loadThread(chat, await this.connector.readThread(chat));
      return this.store.thread(chat);
    });
  }

  private pending(id: string, revision: number) {
    const draft = this.store.draft(id);
    if (!draft) throw new HubError(404, 'Draft not found');
    if (draft.revision !== revision) throw new HubError(409, 'Draft revision is stale');
    if (draft.status !== 'pending') throw new HubError(409, 'Draft is no longer pending');
    return draft;
  }

  private context(chat: string): DraftContext {
    const messages = this.store.thread(chat);
    const recent = messages.slice(-10).map(({ direction, text }) => ({ direction, text }));
    const past = messages.slice(0, -10);
    const examples = [];
    for (let i = past.length - 1; i > 0 && examples.length < 5; i--) {
      const incoming = past[i - 1];
      const reply = past[i];
      if (incoming.direction === 'in' && reply.direction === 'out') {
        examples.unshift({ incoming: incoming.text, reply: reply.text });
      }
    }
    return { profile: this.contact(chat).profile, recent, examples };
  }

  createDraft(chat: string, prior?: Revision) {
    return this.generate(chat, prior, false);
  }

  regenerate(id: string, revision: number) {
    return this.createDraft(this.pending(id, revision).chat, { id, revision });
  }

  incoming(chat: string) {
    return this.generate(chat, undefined, true);
  }

  private generate(chat: string, prior: Revision | undefined, fromWatcher: boolean) {
    return this.drafting.run(async () => {
      const contact = this.contact(chat);
      if (fromWatcher && (!contact.auto_draft || contact.mode === 'ignore')) return;
      if (contact.mode === 'ignore') throw new HubError(403, 'Contact is ignored');
      if (prior) this.pending(prior.id, prior.revision);

      if (fromWatcher && contact.mode === 'auto') {
        await this.ax.run(async () => {
          const current = this.contact(chat);
          if (current.auto_draft && current.mode === 'auto') {
            this.store.loadThread(chat, await this.connector.readThread(chat));
          }
        });
      }

      const result = await this.backend(this.context(chat));
      const current = this.contact(chat);
      if (fromWatcher && (!current.auto_draft || current.mode === 'ignore')) return;
      if (current.mode === 'ignore') throw new HubError(403, 'Contact is ignored');
      const draft = this.store.saveDraft(chat, result, prior && this.pending(prior.id, prior.revision));
      if (contact.mode === 'auto' && current.mode === 'auto') {
        return this.approve(draft.id, draft.revision, 'automatic');
      }
      return draft;
    });
  }

  edit(id: string, revision: number, text: string) {
    const current = this.pending(id, revision);
    return this.store.saveDraft(current.chat, { text, needs_review: false, reason: '' }, current);
  }

  reject(id: string, revision: number) {
    return this.store.setStatus(this.pending(id, revision), 'rejected');
  }

  async sendMessage(chat: string, text: string, actor: 'mcp' | 'mcp-approver') {
    const { mode } = this.contact(chat);
    if (mode === 'ignore' || mode === 'suggest') throw new HubError(403, 'Contact mode forbids sending');
    const draft = this.store.saveDraft(chat, { text, needs_review: false, reason: '' });
    return this.approve(draft.id, draft.revision, actor);
  }

  approve(id: string, revision: number, actor: Actor) {
    return this.ax.run(async () => {
      const draft = this.pending(id, revision);
      const { mode } = this.contact(draft.chat);
      if (actor === 'automatic' && mode !== 'auto') return draft;
      if (mode === 'ignore' || mode === 'suggest') throw new HubError(403, 'Contact mode forbids sending');
      if (mode === 'confirm' && actor === 'mcp') return draft;

      // Claim the exact revision before handing any text to LINE.
      const attempt = this.store.claimSend(draft, actor);
      try {
        await this.connector.send(draft.chat, draft.text);
      } catch {
        throw new HubError(502, 'Send outcome is uncertain. Check LINE before sending again.');
      }
      return this.store.sent(draft, actor, attempt);
    });
  }
}

export class Watcher {
  private previous?: Map<string, Chat>;
  private capturing = false;
  private hub: Hub;

  constructor(hub: Hub) {
    this.hub = hub;
  }

  async poll() {
    if (this.capturing) return;
    this.capturing = true;
    const changed = new Set<string>();
    try {
      const chats = await this.hub.listChats();
      if (this.previous) {
        for (const chat of chats) {
          const prior = this.previous.get(chat.name);
          if (chat.unread > 0 && (
            !prior || prior.preview !== chat.preview || prior.time !== chat.time || prior.unread !== chat.unread
          )) changed.add(chat.name);
        }
      }
      this.hub.store.observe(chats, changed);
      this.previous = new Map(chats.map(chat => [chat.name, chat]));
    } finally {
      this.capturing = false;
    }
    await Promise.all([...changed].map(chat => this.hub.incoming(chat)));
  }
}
