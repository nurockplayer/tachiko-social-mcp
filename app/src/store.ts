import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { Chat, Message } from './connector.ts';
import type { DraftResult } from './drafter.ts';

export const modeSchema = z.enum(['ignore', 'suggest', 'confirm', 'auto']);
export type Mode = z.infer<typeof modeSchema>;
type Contact = { mode: Mode; auto_draft: boolean; profile: string };
type Draft = DraftResult & {
  id: string;
  chat: string;
  revision: number;
  status: 'pending' | 'approved' | 'sent' | 'rejected';
};
type StoredMessage = Omit<Message, 'read'> & { read: number; provisional: number };

function messageKey(message: Message | StoredMessage) {
  const { sender, text, time, date, direction } = message;
  return JSON.stringify([sender, text, time, date, direction]);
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
        name TEXT PRIMARY KEY, preview TEXT NOT NULL, time TEXT NOT NULL, unread INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS contacts (
        chat TEXT PRIMARY KEY REFERENCES chats(name), mode TEXT NOT NULL DEFAULT 'confirm',
        auto_draft INTEGER NOT NULL DEFAULT 1, profile TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS messages (
        chat TEXT NOT NULL REFERENCES chats(name), position INTEGER NOT NULL, sender TEXT NOT NULL,
        text TEXT NOT NULL, time TEXT NOT NULL, date TEXT, direction TEXT NOT NULL,
        read INTEGER NOT NULL, provisional INTEGER NOT NULL, PRIMARY KEY (chat, position)
      );
      CREATE TABLE IF NOT EXISTS drafts (
        id TEXT NOT NULL, revision INTEGER NOT NULL, chat TEXT NOT NULL REFERENCES chats(name),
        text TEXT NOT NULL, needs_review INTEGER NOT NULL, reason TEXT NOT NULL, status TEXT NOT NULL,
        PRIMARY KEY (id, revision)
      );
      CREATE VIEW IF NOT EXISTS current_drafts AS
        SELECT d.* FROM drafts AS d
        WHERE revision = (SELECT max(revision) FROM drafts WHERE id = d.id);
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY, at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        chat TEXT NOT NULL REFERENCES chats(name), action TEXT NOT NULL, detail TEXT NOT NULL
      );
    `);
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

  observe(chats: Chat[], incoming: Set<string>) {
    this.transaction(() => {
      for (const { name, preview, time, unread } of chats) {
        this.db.prepare(`
          INSERT INTO chats VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET
          preview = excluded.preview, time = excluded.time, unread = excluded.unread
        `).run(name, preview, time, unread);
        this.db.prepare('INSERT OR IGNORE INTO contacts (chat) VALUES (?)').run(name);
        if (incoming.has(name)) {
          this.append(name, { sender: name, text: preview, time, date: null, direction: 'in', read: false }, true);
        }
      }
    });
  }

  chats() {
    return this.db.prepare(`
      SELECT chats.*, contacts.mode, (
        SELECT count(*) FROM current_drafts WHERE chat = chats.name AND status = 'pending'
      ) AS pending_drafts
      FROM chats JOIN contacts ON contacts.chat = chats.name ORDER BY name
    `).all();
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
    if (visible.length === 0) return;
    const stored = this.messages(chat);
    const known = stored.filter(message => !message.provisional);
    const previews = stored.filter(message => message.provisional);
    const seen = counts(known);
    const inThread = counts(visible);

    // Match newly visible messages to the most recent provisional entries.
    for (const message of visible.toReversed()) {
      const key = messageKey(message);
      const occurrences = seen.get(key) ?? 0;
      if (occurrences) {
        seen.set(key, occurrences - 1);
        continue;
      }
      const index = previews.findLastIndex(preview =>
        preview.direction === message.direction && preview.text === message.text &&
        (preview.direction === 'out' || preview.time === message.time));
      if (index !== -1) previews.splice(index, 1);
    }

    // LINE supplies no IDs. Keep multiplicity for identical rows in the visible thread.
    const older = known.toReversed().filter(message => {
      const key = messageKey(message);
      const occurrences = inThread.get(key) ?? 0;
      inThread.set(key, Math.max(0, occurrences - 1));
      return occurrences === 0;
    }).reverse();

    this.transaction(() => {
      this.db.prepare('DELETE FROM messages WHERE chat = ?').run(chat);
      const sequence = [
        ...older,
        ...visible.map(message => ({ ...message, provisional: 0 })),
        ...previews,
      ];
      const insert = this.db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
      for (const [index, message] of sequence.entries()) {
        insert.run(chat, index + 1, message.sender, message.text, message.time, message.date,
          message.direction, Number(message.read), message.provisional);
      }
    });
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

  saveDraft(chat: string, result: DraftResult, prior?: Draft): Draft {
    const draft = {
      ...result, chat, id: prior?.id ?? randomUUID(), revision: (prior?.revision ?? 0) + 1,
      status: 'pending' as const,
    };
    this.db.prepare('INSERT INTO drafts VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      draft.id, draft.revision, chat, draft.text, Number(draft.needs_review), draft.reason, draft.status,
    );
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
