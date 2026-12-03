import type { Connector, Notification } from './connector.ts';
import type { DraftBackend, DraftContext, DraftResult } from './drafter.ts';
import type { InstagramSnapshot } from './instagram.ts';
import type { Mode, NotificationDraft, Store } from './store.ts';

type Actor = 'review' | 'mcp' | 'mcp-approver' | 'automatic';
type Revision = { id: string; revision: number };
const discordSendError = 'Discord sending not supported yet';
const instagramSendError = 'Instagram sending not supported yet';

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
  private draftingNotifications = new Set<number>();

  constructor(store: Store, connector: Connector, backend: DraftBackend) {
    this.store = store;
    this.connector = connector;
    this.backend = backend;
  }

  notifications(since: number) {
    return this.connector.notifications(since);
  }

  private chat(id: string) {
    const chat = this.store.chat(id);
    if (!chat) throw new HubError(404, 'Chat not found');
    return chat;
  }

  contact(chat: string) {
    const contact = this.store.contact(chat);
    if (!contact) throw new HubError(404, 'Chat not found');
    return contact;
  }

  setContact(chat: string, patch: { mode?: Mode; auto_draft?: boolean; profile?: string }) {
    const { platform } = this.chat(chat);
    if (platform === 'discord' && (patch.mode === 'confirm' || patch.mode === 'auto')) {
      throw new HubError(403, discordSendError);
    }
    if (platform === 'instagram' && patch.mode === 'auto') throw new HubError(403, instagramSendError);
    return this.store.setContact(chat, this.contact(chat), patch);
  }

  thread(chat: string) {
    this.contact(chat);
    return this.store.thread(chat);
  }

  loadThread(chat: string) {
    const { name, platform } = this.chat(chat);
    if (platform === 'discord') throw new HubError(403, 'Discord thread loading not supported yet');
    if (platform === 'instagram') throw new HubError(403, 'Instagram threads are loaded in Brave');
    return this.ax.run(async () => {
      this.store.loadThread(chat, await this.connector.readThread(name));
      return this.store.thread(chat);
    });
  }

  private pending(id: string, revision: number, allowFailed = false) {
    const draft = this.store.draft(id);
    if (!draft) throw new HubError(404, 'Draft not found');
    if (draft.revision !== revision) throw new HubError(409, 'Draft revision is stale');
    if (draft.status !== 'pending' && !(allowFailed && draft.status === 'failed')) {
      throw new HubError(409, 'Draft is no longer pending');
    }
    return draft;
  }

  private context(chat: string, through?: number): DraftContext {
    const messages = this.store.thread(chat).slice(0, through);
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

  createDraft(chat: string) {
    return this.generate(chat);
  }

  regenerate(id: string, revision: number) {
    if (this.store.instagramSignal(id)) return this.generateInstagramSuggestion(id, revision);
    return this.generate(this.pending(id, revision, true).chat, { id, revision });
  }

  observeNotification(record: Notification) {
    this.store.observe(record, chat => this.context(chat));
  }

  ingestInstagram(snapshot: InstagramSnapshot) {
    this.store.ingestInstagram(snapshot, (chat, through) => this.context(chat, through));
  }

  async draftNotifications() {
    const drafts = [];
    for (const job of this.store.notificationDrafts()) {
      if (this.draftingNotifications.has(job.recordId)) continue;
      this.draftingNotifications.add(job.recordId);
      drafts.push(this.generate(job.chat, undefined, job).finally(() => {
        this.draftingNotifications.delete(job.recordId);
      }));
    }
    for (const { id } of this.store.pendingInstagramSignals()) {
      drafts.push(this.generateInstagramSuggestion(id));
    }
    await Promise.all(drafts);
  }

  private checkInstagramSuggestion(id: string, revision: number, allowFailed = false) {
    const draft = this.store.instagramSignal(id)!.draft;
    if (!draft || draft.revision !== revision) throw new HubError(409, 'Draft revision is stale');
    if (draft.status !== 'pending' && !(allowFailed && draft.status === 'failed')) {
      throw new HubError(409, 'Draft is no longer pending');
    }
    return draft;
  }

  private generateInstagramSuggestion(id: string, revision?: number) {
    return this.drafting.run(async () => {
      const signal = this.store.instagramSignal(id)!;
      if (revision === undefined && signal.draft) return;
      if (revision !== undefined) this.checkInstagramSuggestion(id, revision, true);
      const contact = signal.threadKey ? this.store.contact('instagram:' + signal.threadKey) : undefined;
      const next = (revision ?? 0) + 1;
      if (contact?.mode === 'ignore' || (revision === undefined && contact?.auto_draft === false)) {
        return this.store.saveInstagramSuggestion(id, { text: '', needs_review: false, reason: '' }, next, 'rejected');
      }
      let status: 'pending' | 'failed' = 'pending';
      let result: DraftResult;
      try {
        result = await this.backend({
          profile: contact?.profile ?? '', recent: [{ direction: signal.direction, text: signal.preview }], examples: [],
        });
      } catch (error) {
        status = 'failed';
        result = { text: '', needs_review: true, reason: error instanceof Error ? error.message : 'Draft backend failed' };
      }
      if (revision !== undefined) this.checkInstagramSuggestion(id, revision, true);
      return this.store.saveInstagramSuggestion(id, result, next, status);
    });
  }

  private generate(chat: string, prior?: Revision, observed?: NotificationDraft) {
    return this.drafting.run(async () => {
      const contact = this.contact(chat);
      if (observed && (!contact.auto_draft || contact.mode === 'ignore')) {
        this.store.clearNotificationDraft(observed.recordId);
        return;
      }
      if (contact.mode === 'ignore') throw new HubError(403, 'Contact is ignored');
      const currentRevision = () => prior && this.pending(prior.id, prior.revision, true);
      currentRevision();

      let context = observed?.context;
      if (observed && contact.mode === 'auto') {
        await this.ax.run(async () => {
          const current = this.contact(chat);
          if (current.auto_draft && current.mode === 'auto') {
            this.store.loadThread(chat, await this.connector.readThread(this.chat(chat).name));
            context = this.context(chat);
          }
        });
      }

      const input = context ? { ...context, profile: this.contact(chat).profile } : this.context(chat);
      let result: DraftResult;
      try {
        result = await this.backend(input);
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'Draft backend failed';
        return this.store.saveDraft(
          chat, { text: '', needs_review: true, reason }, currentRevision(), 'failed', observed?.recordId,
        );
      }
      const current = this.contact(chat);
      if (observed && (!current.auto_draft || current.mode === 'ignore')) {
        this.store.clearNotificationDraft(observed.recordId);
        return;
      }
      if (current.mode === 'ignore') throw new HubError(403, 'Contact is ignored');
      const previous = currentRevision();
      const draft = this.store.saveDraft(chat, result, previous, 'pending', observed?.recordId);
      if (previous?.status !== 'failed' && contact.mode === 'auto' && current.mode === 'auto') {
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
    if (this.store.instagramSignal(id)) {
      const draft = this.checkInstagramSuggestion(id, revision);
      return this.store.saveInstagramSuggestion(id, draft, revision, 'rejected');
    }
    return this.store.setStatus(this.pending(id, revision), 'rejected');
  }

  async sendMessage(chat: string, text: string, actor: 'mcp' | 'mcp-approver') {
    const { platform } = this.chat(chat);
    if (platform === 'discord') throw new HubError(403, discordSendError);
    if (platform === 'instagram') throw new HubError(403, instagramSendError);
    const { mode } = this.contact(chat);
    if (mode === 'ignore' || mode === 'suggest') throw new HubError(403, 'Contact mode forbids sending');
    const draft = this.store.saveDraft(chat, { text, needs_review: false, reason: '' });
    return this.approve(draft.id, draft.revision, actor);
  }

  approve(id: string, revision: number, actor: Actor) {
    return this.ax.run(async () => {
      const draft = this.pending(id, revision);
      const { platform, name } = this.chat(draft.chat);
      if (platform === 'discord') throw new HubError(403, discordSendError);
      if (platform === 'instagram') throw new HubError(403, instagramSendError);
      const { mode } = this.contact(draft.chat);
      if (actor === 'automatic' && mode !== 'auto') return draft;
      if (mode === 'ignore' || mode === 'suggest') throw new HubError(403, 'Contact mode forbids sending');
      if (mode === 'confirm' && actor === 'mcp') return draft;

      // Claim the exact revision before handing any text to LINE.
      const attempt = this.store.claimSend(draft, actor);
      try {
        await this.connector.send(name, draft.text);
      } catch {
        throw new HubError(502, 'Send outcome is uncertain. Check LINE before sending again.');
      }
      return this.store.sent(draft, actor, attempt);
    });
  }
}

export class Watcher {
  private capturing = false;
  private hub: Hub;

  constructor(hub: Hub) {
    this.hub = hub;
  }

  async poll() {
    if (this.capturing) return;
    this.capturing = true;
    try {
      const since = this.hub.store.notificationSince();
      for (const record of await this.hub.notifications(since)) {
        this.hub.observeNotification(record);
      }
    } finally {
      this.capturing = false;
      await this.hub.draftNotifications();
    }
  }
}
