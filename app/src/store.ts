import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { Message, Notification } from './connector.ts';
import type { DraftContext, DraftResult } from './drafter.ts';
import type { InstagramSnapshot } from './instagram.ts';

export const modeSchema = z.enum(['ignore', 'suggest', 'confirm', 'auto']);
export type Mode = z.infer<typeof modeSchema>;
type Contact = { mode: Mode; auto_draft: boolean; profile: string };
type Chat = { id: string; name: string; platform: Notification['platform'] | 'instagram' };
type Draft = DraftResult & {
  id: string;
  chat: string;
  revision: number;
  status: 'pending' | 'approved' | 'sent' | 'rejected' | 'failed';
};
type StoredMessage = Omit<Message, 'read'> & { read: number; provisional: number };
export type NotificationDraft = { recordId: number; chat: string; context: DraftContext };
type InstagramContext = (chat: string, through?: number) => DraftContext;
type InstagramPreview = InstagramSnapshot['inbox'][number];
type InstagramSuggestion = DraftResult & { id: string; revision: number; status: 'pending' | 'failed' | 'rejected' };
type InstagramSignal = Pick<InstagramPreview, 'preview' | 'direction' | 'time' | 'title'> & {
  id: string;
  threadKey: string | null;
  draft: InstagramSuggestion | null;
};

function messageKey(message: Message | StoredMessage) {
  const { sender, text, time, date, direction } = message;
  return JSON.stringify([sender, text, time, date, direction]);
}

function lineMinute(time: string) {
  const match = /^(\d{1,2}):(\d{2})(?:\s?([AP]M))?$/.exec(time);
  if (!match) return time;
  const [, hours, minutes, period] = match;
  const hour = period ? Number(hours) % 12 + (period === 'PM' ? 12 : 0) : Number(hours);
  return `${hour}:${minutes}`;
}

function counts(messages: (Message | StoredMessage)[]) {
  const keys = new Map<string, number>();
  for (const message of messages) {
    const key = messageKey(message);
    keys.set(key, (keys.get(key) ?? 0) + 1);
  }
  return keys;
}

export class Store {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chats (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL,
        preview TEXT NOT NULL, time TEXT NOT NULL, unread INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS contacts (
        chat TEXT PRIMARY KEY REFERENCES chats(id), mode TEXT NOT NULL DEFAULT 'confirm',
        auto_draft INTEGER NOT NULL DEFAULT 1, profile TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS messages (
        chat TEXT NOT NULL REFERENCES chats(id), position INTEGER NOT NULL, sender TEXT NOT NULL,
        text TEXT NOT NULL, time TEXT NOT NULL, date TEXT, direction TEXT NOT NULL,
        read INTEGER NOT NULL, provisional INTEGER NOT NULL, PRIMARY KEY (chat, position)
      );
      CREATE TABLE IF NOT EXISTS drafts (
        id TEXT NOT NULL, revision INTEGER NOT NULL, chat TEXT NOT NULL REFERENCES chats(id),
        text TEXT NOT NULL, needs_review INTEGER NOT NULL, reason TEXT NOT NULL, status TEXT NOT NULL,
        PRIMARY KEY (id, revision)
      );
      CREATE VIEW IF NOT EXISTS current_drafts AS
        SELECT d.* FROM drafts AS d
        WHERE revision = (SELECT max(revision) FROM drafts WHERE id = d.id);
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY, at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        chat TEXT NOT NULL REFERENCES chats(id), action TEXT NOT NULL, detail TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS notification_records (
        record_id INTEGER UNIQUE, message_id TEXT, delivered_at REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS notification_time ON notification_records(delivered_at);
      CREATE INDEX IF NOT EXISTS notification_message ON notification_records(message_id);
      CREATE TABLE IF NOT EXISTS notification_drafts (
        record_id INTEGER PRIMARY KEY REFERENCES notification_records(record_id),
        chat TEXT NOT NULL REFERENCES chats(id), context TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS instagram_signals (
        id TEXT PRIMARY KEY, row_id TEXT NOT NULL, thread_key TEXT,
        title TEXT NOT NULL, preview TEXT NOT NULL, direction TEXT NOT NULL, time TEXT NOT NULL,
        observed_at INTEGER NOT NULL, unread INTEGER NOT NULL, draft TEXT
      );
      CREATE INDEX IF NOT EXISTS instagram_signal_row ON instagram_signals(row_id);
      CREATE INDEX IF NOT EXISTS instagram_signal_thread ON instagram_signals(thread_key);
    `);
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('chats') WHERE name = 'id'").get()) {
      this.transaction(() => {
        this.db.exec(`
          PRAGMA defer_foreign_keys = ON;
          ALTER TABLE chats RENAME COLUMN name TO id;
          ALTER TABLE chats ADD COLUMN name TEXT NOT NULL DEFAULT '';
          ALTER TABLE chats ADD COLUMN platform TEXT NOT NULL DEFAULT 'line';
        `);
        // Move longer titles first in case a title already starts with "line:".
        const chats = this.db.prepare('SELECT id FROM chats ORDER BY length(id) DESC').all() as { id: string }[];
        for (const { id } of chats) {
          const key = 'line:' + id;
          this.db.prepare('UPDATE chats SET id = ?, name = ? WHERE id = ?').run(key, id, id);
          for (const table of ['contacts', 'messages', 'drafts', 'audit']) {
            this.db.prepare(`UPDATE ${table} SET chat = ? WHERE chat = ?`).run(key, id);
          }
        }
      });
    }
    const oldPreviewModel = this.db.prepare(`
      SELECT 1 FROM sqlite_schema WHERE name = 'instagram_thread_keys'
      AND NOT EXISTS (SELECT 1 FROM sqlite_schema WHERE name = 'instagram_preview_archive')
    `).get();
    if (oldPreviewModel) this.archiveInstagramPreviews();
  }

  private archiveInstagramPreviews() {
    this.transaction(() => {
      this.db.exec('CREATE TABLE instagram_preview_archive (chat TEXT PRIMARY KEY, data TEXT NOT NULL)');
      const chats = this.db.prepare(`
        SELECT chats.*, instagram_thread_keys.key FROM chats
        LEFT JOIN instagram_thread_keys ON chats.id = instagram_thread_keys.chat WHERE platform = 'instagram'
      `).all() as (Chat & { key: string | null; preview: string; time: string })[];
      for (const chat of chats) {
        const tables = ['contacts', 'messages', 'drafts', 'audit', 'notification_drafts', 'instagram_previews'] as const;
        const data = Object.fromEntries(tables.map(table => [
          table, this.db.prepare(`SELECT * FROM ${table} WHERE chat = ?`).all(chat.id),
        ]));
        this.db.prepare('INSERT INTO instagram_preview_archive VALUES (?, ?)')
          .run(chat.id, JSON.stringify({ chat, ...data }));
        for (const table of [...tables, 'instagram_thread_keys']) {
          this.db.prepare(`DELETE FROM ${table} WHERE chat = ?`).run(chat.id);
        }
        this.db.prepare('DELETE FROM chats WHERE id = ?').run(chat.id);

        if (!chat.key) continue;
        const id = this.instagramChat(chat.key, chat.name);
        const contact = data.contacts[0];
        if (id === chat.id && contact) {
          this.db.prepare('UPDATE contacts SET mode = ?, auto_draft = ?, profile = ? WHERE chat = ?')
            .run(contact.mode, contact.auto_draft, contact.profile, id);
        }
        const messages = data.messages.filter(message => message.provisional === 0);
        const insert = this.db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)');
        for (const message of messages) {
          insert.run(id, message.position, message.sender, message.text, message.time, message.date,
            message.direction, message.read);
        }
        const latest = this.messages(id).at(-1);
        if (latest) this.db.prepare('UPDATE chats SET preview = ?, time = ? WHERE id = ?').run(latest.text, latest.time, id);
      }
    });
  }

  close() {
    this.db.close();
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  notificationSince() {
    const latest = this.db.prepare(`
      SELECT max(delivered_at) AS timestamp FROM notification_records WHERE record_id >= 0 OR record_id IS NULL
    `).get()!;
    if (typeof latest.timestamp === 'number') return latest.timestamp;
    const now = Date.now() / 1000;
    this.db.prepare('INSERT INTO notification_records (delivered_at) VALUES (?)').run(now);
    return now;
  }

  observe(
    { platform, title, body, threadId, messageId, deliveredAt, recordId }: Notification,
    context?: (chat: string) => DraftContext,
  ) {
    return this.transaction(() => {
      const message = platform === 'discord' && threadId ? messageId : null;
      const receipt = this.db.prepare(`
        INSERT INTO notification_records VALUES (?, ?, ?) ON CONFLICT(record_id) DO NOTHING
      `).run(recordId, message, deliveredAt);
      if (!receipt.changes || (platform === 'discord' && !threadId)) return;
      if (message && this.db.prepare(`
        SELECT 1 FROM notification_records WHERE message_id = ? AND record_id <> ?
      `).get(message, recordId)) return;

      const id = platform + ':' + (platform === 'line' ? title : threadId);
      const delivered = new Date(deliveredAt * 1000);
      const date = delivered.toLocaleDateString('sv-SE');
      const time = delivered.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
      this.db.prepare(`
        INSERT INTO chats (id, name, platform, preview, time, unread) VALUES (?, ?, ?, ?, ?, 0)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name, preview = excluded.preview, time = excluded.time
      `).run(id, title, platform, body, time);
      this.db.prepare('INSERT OR IGNORE INTO contacts (chat, mode) VALUES (?, ?)')
        .run(id, platform === 'line' ? 'confirm' : 'suggest');
      this.append(id, { sender: title, text: body, time, date, direction: 'in', read: false }, platform === 'line');
      if (context) {
        this.db.prepare('INSERT INTO notification_drafts VALUES (?, ?, ?)')
          .run(recordId, id, JSON.stringify(context(id)));
      }
      return id;
    });
  }

  private instagramChat(key: string, title: string | null) {
    const id = 'instagram:' + key;
    const name = title ?? this.chat(id)?.name ?? 'Instagram thread';
    this.db.prepare(`
      INSERT INTO chats VALUES (?, ?, 'instagram', '', '', 0)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name
    `).run(id, name);
    this.db.prepare("INSERT OR IGNORE INTO contacts (chat, mode) VALUES (?, 'suggest')").run(id);
    return id;
  }

  private queueInstagramDraft(chat: string, context: DraftContext) {
    // Negative receipt IDs share the durable draft queue without moving the AX sweep cursor.
    const next = this.db.prepare('SELECT min(0, coalesce(min(record_id), 0)) - 1 AS id FROM notification_records').get()!;
    this.db.prepare('INSERT INTO notification_records (record_id, delivered_at) VALUES (?, ?)')
      .run(next.id, Date.now() / 1000);
    this.db.prepare('INSERT INTO notification_drafts VALUES (?, ?, ?)')
      .run(next.id, chat, JSON.stringify(context));
  }

  private observeInstagramSignal(row: InstagramPreview, observedAt: number) {
    const prior = this.db.prepare(`
      SELECT id, unread, observed_at FROM instagram_signals
      WHERE thread_key = ? OR (row_id = ? AND (thread_key IS NULL OR ? IS NULL OR thread_key = ?))
      ORDER BY observed_at DESC LIMIT 1
    `).get(row.key, row.rowId, row.key, row.key);
    if (prior && Number(prior.observed_at) >= observedAt) return;
    if (!row.unread) {
      if (prior) this.db.prepare('UPDATE instagram_signals SET unread = 0, observed_at = ? WHERE id = ?')
        .run(observedAt, prior.id);
    } else if (prior?.unread) {
      this.db.prepare(`
        UPDATE instagram_signals SET observed_at = ?, row_id = ?,
          thread_key = coalesce(?, thread_key), title = ?, preview = ?, direction = ?, time = ?
        WHERE id = ?
      `).run(observedAt, row.rowId, row.key,
        row.title, row.preview, row.direction, row.time, prior.id);
    } else {
      this.db.prepare('INSERT INTO instagram_signals VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, NULL)')
        .run(randomUUID(), row.rowId, row.key, row.title, row.preview, row.direction, row.time, observedAt);
    }
  }

  ingestInstagram({ inbox, thread, observedAt }: InstagramSnapshot, context: InstagramContext) {
    this.transaction(() => {
      for (const row of inbox) this.observeInstagramSignal(row, observedAt);
      if (!thread) return;
      const id = this.instagramChat(thread.key, thread.title);
      const messages = thread.messages.map(message => ({
        ...message, sender: message.direction === 'out' ? 'self' : message.sender ?? 'Instagram sender',
        date: null, read: true,
      }));
      this.mergeInstagramThread(id, messages, context);
    });
  }

  private instagramSignalRow(row: Record<string, unknown>) {
    return { ...row, draft: row.draft && JSON.parse(String(row.draft)) } as InstagramSignal;
  }

  instagramSignal(id: string) {
    const row = this.db.prepare(`
      SELECT id, thread_key AS threadKey, title, preview, direction, time, draft
      FROM instagram_signals WHERE id = ?
    `).get(id);
    return row && this.instagramSignalRow(row);
  }

  instagramSignals() {
    return this.db.prepare(`
      SELECT id, thread_key AS threadKey, title, preview, direction, time, draft FROM instagram_signals
      WHERE json_extract(draft, '$.status') IS NOT 'rejected' ORDER BY rowid DESC
    `).all().map(row => this.instagramSignalRow(row));
  }

  pendingInstagramSignals() {
    return this.db.prepare('SELECT id FROM instagram_signals WHERE draft IS NULL ORDER BY rowid').all() as { id: string }[];
  }

  saveInstagramSuggestion(id: string, result: DraftResult, revision: number, status: InstagramSuggestion['status']) {
    const draft = { ...result, id, revision, status };
    this.db.prepare('UPDATE instagram_signals SET draft = ? WHERE id = ?').run(JSON.stringify(draft), id);
    return draft;
  }

  notificationDrafts(): NotificationDraft[] {
    const jobs = this.db.prepare(`
      SELECT pending.record_id AS recordId, pending.chat, pending.context
      FROM notification_drafts AS pending JOIN notification_records USING (record_id)
      ORDER BY delivered_at, abs(pending.record_id)
    `).all() as (Omit<NotificationDraft, 'context'> & { context: string })[];
    return jobs.map(job => ({ ...job, context: JSON.parse(job.context) }));
  }

  clearNotificationDraft(recordId: number) {
    this.db.prepare('DELETE FROM notification_drafts WHERE record_id = ?').run(recordId);
  }

  chats() {
    return this.db.prepare(`
      SELECT chats.*, contacts.mode, (
        SELECT count(*) FROM current_drafts WHERE chat = chats.id AND status = 'pending'
      ) AS pending_drafts
      FROM chats JOIN contacts ON contacts.chat = chats.id ORDER BY name
    `).all();
  }

  chat(id: string) {
    return this.db.prepare('SELECT id, name, platform FROM chats WHERE id = ?').get(id) as Chat | undefined;
  }

  contact(chat: string): Contact | undefined {
    const row = this.db.prepare('SELECT mode, auto_draft, profile FROM contacts WHERE chat = ?').get(chat) as
      (Omit<Contact, 'auto_draft'> & { auto_draft: number }) | undefined;
    return row && { ...row, auto_draft: Boolean(row.auto_draft) };
  }

  setContact(chat: string, current: Contact, patch: Partial<Contact>) {
    const next = { ...current, ...patch };
    this.transaction(() => {
      this.db.prepare('UPDATE contacts SET mode = ?, auto_draft = ?, profile = ? WHERE chat = ?')
        .run(next.mode, Number(next.auto_draft), next.profile, chat);
      if (current.mode !== next.mode) this.audit(chat, 'mode_change', { from: current.mode, to: next.mode });
    });
    return next;
  }

  private messages(chat: string) {
    return this.db.prepare(`
      SELECT sender, text, time, date, direction, read, provisional
      FROM messages WHERE chat = ? ORDER BY position
    `).all(chat) as StoredMessage[];
  }

  thread(chat: string): Message[] {
    return this.messages(chat).map(({ provisional, read, ...message }) => ({ ...message, read: Boolean(read) }));
  }

  search(query: string, chat: string | undefined, limit: number) {
    return this.db.prepare(`
      SELECT chat, sender, text, time, date, direction, read FROM messages
      WHERE instr(lower(text), lower(?)) > 0 AND (? IS NULL OR chat = ?)
      ORDER BY date DESC, time DESC, position DESC LIMIT ?
    `).all(query, chat ?? null, chat ?? null, limit).map(row => ({ ...row, read: Boolean(row.read) }));
  }

  private append(chat: string, message: Message, provisional: boolean) {
    this.db.prepare(`
      INSERT INTO messages
      SELECT ?, coalesce(max(position), 0) + 1, ?, ?, ?, ?, ?, ?, ?
      FROM messages WHERE chat = ?
    `).run(chat, message.sender, message.text, message.time, message.date,
      message.direction, Number(message.read), Number(provisional), chat);
  }

  loadThread(chat: string, visible: Message[]) {
    this.transaction(() => this.mergeThread(chat, visible));
  }

  private mergeThread(chat: string, visible: Message[]) {
    if (visible.length === 0) return;
    const stored = this.messages(chat);
    const known = stored.filter(message => !message.provisional);
    const previews = stored.filter(message => message.provisional);
    const seen = counts(known);
    const inThread = counts(visible);
    for (const message of visible.toReversed()) {
      const key = messageKey(message);
      const occurrences = seen.get(key) ?? 0;
      if (occurrences) {
        seen.set(key, occurrences - 1);
        continue;
      }
      const index = previews.findLastIndex(preview =>
        preview.direction === message.direction && preview.text === message.text &&
        (preview.direction === 'out' || lineMinute(preview.time) === lineMinute(message.time)));
      if (index !== -1) previews.splice(index, 1);
    }
    // LINE supplies no IDs. Keep multiplicity for identical rows in the visible thread.
    const older = known.toReversed().filter(message => {
      const key = messageKey(message);
      const occurrences = inThread.get(key) ?? 0;
      inThread.set(key, Math.max(0, occurrences - 1));
      return occurrences === 0;
    }).reverse();
    this.replaceThread(chat, [...older, ...visible.map(message => ({ ...message, provisional: 0 })), ...previews]);
  }

  private mergeInstagramThread(chat: string, visible: Message[], context: InstagramContext) {
    if (!visible.length) return;
    const known = this.messages(chat);
    const knownKeys = known.map(messageKey);
    const visibleRows = visible.map(message => ({ ...message, provisional: 0 }));
    const sequence: (StoredMessage | typeof visibleRows[number])[] = [];
    let nextKnown = 0;
    let nextVisible = 0;
    for (const [position, message] of visible.entries()) {
      const overlap = knownKeys.indexOf(messageKey(message), nextKnown);
      if (overlap === -1) continue;
      sequence.push(...known.slice(nextKnown, overlap), ...visibleRows.slice(nextVisible, position + 1));
      nextKnown = overlap + 1;
      nextVisible = position + 1;
    }
    const prefix = [...sequence, ...known.slice(nextKnown)];
    const merged = [...prefix, ...visibleRows.slice(nextVisible)];
    this.replaceThread(chat, merged);
    const latest = merged.at(-1)!;
    this.db.prepare('UPDATE chats SET preview = ?, time = ? WHERE id = ?').run(latest.text, latest.time, chat);
    for (let index = nextVisible; nextVisible > 0 && index < visible.length; index++) {
      if (visible[index].direction === 'in') {
        this.queueInstagramDraft(chat, context(chat, prefix.length + index - nextVisible + 1));
      }
    }
  }

  private replaceThread(chat: string, sequence: (StoredMessage | (Message & { provisional: number }))[]) {
    this.db.prepare('DELETE FROM messages WHERE chat = ?').run(chat);
    const insert = this.db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const [index, message] of sequence.entries()) {
      insert.run(chat, index + 1, message.sender, message.text, message.time, message.date,
        message.direction, Number(message.read), message.provisional);
    }
  }

  private draftRow(row: Record<string, unknown>) {
    return { ...row, needs_review: Boolean(row.needs_review) } as Draft;
  }

  draft(id: string) {
    const row = this.db.prepare('SELECT * FROM current_drafts WHERE id = ?').get(id);
    return row && this.draftRow(row);
  }

  drafts(chat?: string) {
    return this.db.prepare(`
      SELECT * FROM current_drafts AS current WHERE ? IS NULL OR chat = ?
      ORDER BY (SELECT rowid FROM drafts WHERE id = current.id AND revision = current.revision) DESC
    `)
      .all(chat ?? null, chat ?? null).map(row => this.draftRow(row));
  }

  saveDraft(
    chat: string, result: DraftResult, prior?: Draft, status: 'pending' | 'failed' = 'pending', recordId?: number,
  ): Draft {
    const draft: Draft = {
      ...result, chat, id: prior?.id ?? randomUUID(), revision: (prior?.revision ?? 0) + 1,
      status,
    };
    const insert = () => this.db.prepare('INSERT INTO drafts VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      draft.id, draft.revision, chat, draft.text, Number(draft.needs_review), draft.reason, draft.status);
    if (recordId === undefined) {
      insert();
    } else {
      this.transaction(() => {
        insert();
        this.clearNotificationDraft(recordId);
      });
    }
    return draft;
  }

  setStatus(draft: Draft, status: Draft['status']): Draft {
    this.db.prepare('UPDATE drafts SET status = ? WHERE id = ? AND revision = ?')
      .run(status, draft.id, draft.revision);
    return { ...draft, status };
  }

  claimSend(draft: Draft, actor: string) {
    return this.transaction(() => {
      this.setStatus(draft, 'approved');
      return this.audit(draft.chat, 'send', {
        id: draft.id, revision: draft.revision, actor, outcome: 'uncertain',
      }).lastInsertRowid;
    });
  }

  sent(draft: Draft, actor: string, attempt: number | bigint) {
    return this.transaction(() => {
      const sent = this.setStatus(draft, 'sent');
      this.append(draft.chat, {
        sender: 'self', text: draft.text, time: new Date().toISOString(),
        date: null, direction: 'out', read: false,
      }, true);
      this.db.prepare('UPDATE audit SET detail = ? WHERE id = ?').run(JSON.stringify({
        id: draft.id, revision: draft.revision, actor, outcome: 'sent',
      }), attempt);
      return sent;
    });
  }

  private audit(chat: string, action: string, detail: object) {
    return this.db.prepare('INSERT INTO audit (chat, action, detail) VALUES (?, ?, ?)')
      .run(chat, action, JSON.stringify(detail));
  }
}
