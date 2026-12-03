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
type PreviewObservation = Pick<InstagramPreview, 'time' | 'timestamp' | 'unread'> & {
  observedAt: number;
  occurrences: number;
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

function matchesInstagramPreview(preview: Message | StoredMessage, message: Message | StoredMessage) {
  return preview.direction === message.direction &&
    (preview.text === message.text || preview.text === `${message.sender}: ${message.text}`);
}

function instagramAge(time: string) {
  if (/^(?:now|just now|剛剛|刚刚|たった今)$/i.test(time)) return 0;
  const match = /^(\d+)\s*([^\s]+?)(?:\s+ago|前)?$/i.exec(time);
  if (!match) return;
  const units = [
    [1, /^(?:s|secs?|seconds?|秒)$/i],
    [60, /^(?:m|mins?|minutes?|分|分鐘|分钟)$/i],
    [3600, /^(?:h|hrs?|hours?|時間|小時|小时)$/i],
    [86400, /^(?:d|days?|日|天)$/i],
    [604800, /^(?:w|wks?|weeks?|週間|週|周)$/i],
    [2592000, /^(?:mo|months?|か月|個月|个月)$/i],
    [31536000, /^(?:y|yrs?|years?|年)$/i],
  ] as const;
  const unit = units.find(([, pattern]) => pattern.test(match[2]));
  if (unit) return Number(match[1]) * unit[0];
}

function instagramPreviewRenewed(prior: PreviewObservation, row: InstagramPreview) {
  if (prior.timestamp && row.timestamp) return Date.parse(row.timestamp) > Date.parse(prior.timestamp);
  const before = instagramAge(prior.time);
  const after = instagramAge(row.time);
  return (before !== undefined && after !== undefined && after < before) || (row.unread && !prior.unread);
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
      CREATE TABLE IF NOT EXISTS instagram_thread_keys (
        key TEXT PRIMARY KEY, chat TEXT NOT NULL UNIQUE REFERENCES chats(id)
      );
      CREATE TABLE IF NOT EXISTS instagram_previews (
        chat TEXT PRIMARY KEY REFERENCES chats(id), text TEXT NOT NULL, direction TEXT NOT NULL, observation TEXT
      );
      CREATE TABLE IF NOT EXISTS instagram_ambiguous_titles (
        title TEXT PRIMARY KEY
      );
    `);
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('instagram_previews') WHERE name = 'observation'").get()) {
      this.db.exec('ALTER TABLE instagram_previews ADD COLUMN observation TEXT');
    }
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

  private instagramChat(title: string | null, key: string | null, ambiguous: boolean) {
    const fallback = 'instagram:title:' + title;
    const linked = key && this.db.prepare('SELECT chat FROM instagram_thread_keys WHERE key = ?').get(key);
    const names = title && !ambiguous ? this.db.prepare(`
      SELECT id FROM chats WHERE platform = 'instagram' AND name = ? LIMIT 2
    `).all(title) : [];
    const unlinked = names.length === 1 && names[0].id === fallback &&
      !this.db.prepare('SELECT 1 FROM instagram_thread_keys WHERE chat = ?').get(fallback);
    const id = linked ? String(linked.chat) : key && !unlinked ? 'instagram:' + key :
      !key && names.length === 1 ? String(names[0].id) : fallback;
    const prior = this.chat(id);
    const name = title ?? prior?.name ?? 'Instagram thread';
    this.db.prepare(`
      INSERT INTO chats VALUES (?, ?, 'instagram', '', '', 0)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name
    `).run(id, name);
    this.db.prepare("INSERT OR IGNORE INTO contacts (chat, mode) VALUES (?, 'suggest')").run(id);
    if (key && !linked) this.db.prepare('INSERT INTO instagram_thread_keys VALUES (?, ?)').run(key, id);
    return { id, name, existed: Boolean(prior) };
  }

  private queueInstagramDraft(chat: string, context: DraftContext) {
    // Negative receipt IDs share the durable draft queue without moving the AX sweep cursor.
    const next = this.db.prepare('SELECT min(0, coalesce(min(record_id), 0)) - 1 AS id FROM notification_records').get()!;
    this.db.prepare('INSERT INTO notification_records (record_id, delivered_at) VALUES (?, ?)')
      .run(next.id, Date.now() / 1000);
    this.db.prepare('INSERT INTO notification_drafts VALUES (?, ?, ?)').run(next.id, chat, JSON.stringify(context));
  }

  private observeInstagramPreview(id: string, row: InstagramPreview, observedAt: number, existed: boolean,
    context: InstagramContext) {
    const prior = this.db.prepare('SELECT text, direction, observation FROM instagram_previews WHERE chat = ?')
      .get(id);
    const observation = prior?.observation ? JSON.parse(String(prior.observation)) as PreviewObservation : undefined;
    if (observation && observedAt <= observation.observedAt) return;
    this.db.prepare('UPDATE chats SET preview = ?, time = ?, unread = ? WHERE id = ?')
      .run(row.preview, row.time, Number(row.unread), id);
    if (!row.preview) return;

    const same = prior?.text === row.preview && prior.direction === row.direction;
    // Identical observations count once. See connectors/brave-instagram/README.md#limitations.
    const renewed = same && observation && instagramPreviewRenewed(observation, row);
    let occurrences = observation?.occurrences ?? 0;
    if (!same || renewed || !observation) {
      const preview: Message = {
        sender: row.direction === 'out' ? 'self' : row.title, text: row.preview, direction: row.direction,
        time: row.time, date: null, read: !row.unread,
      };
      const messages = this.messages(id);
      const latest = messages.at(-1);
      const current = messages.filter(message => matchesInstagramPreview(preview, message)).length;
      const alreadyStored = latest && matchesInstagramPreview(preview, latest) &&
        (!renewed || current > occurrences || row.timestamp === latest.time);
      occurrences = current;
      if ((!same || renewed) && !alreadyStored) {
        this.append(id, preview, true);
        occurrences++;
        if (row.direction === 'in' && (existed || row.unread)) this.queueInstagramDraft(id, context(id));
      }
    }
    this.db.prepare(`
      INSERT INTO instagram_previews VALUES (?, ?, ?, ?)
      ON CONFLICT(chat) DO UPDATE SET text = excluded.text, direction = excluded.direction,
        observation = excluded.observation
    `).run(id, row.preview, row.direction, JSON.stringify({
      observedAt, time: row.time, timestamp: row.timestamp, unread: row.unread, occurrences,
    }));
  }

  ingestInstagram({ inbox, thread, observedAt }: InstagramSnapshot, context: InstagramContext) {
    this.transaction(() => {
      const seenTitles = new Set<string>();
      for (const row of inbox) {
        if (seenTitles.has(row.title)) {
          this.db.prepare('INSERT OR IGNORE INTO instagram_ambiguous_titles VALUES (?)').run(row.title);
        }
        seenTitles.add(row.title);
      }
      const ambiguous = (title: string | null) => Boolean(title && this.db.prepare(`
        SELECT 1 FROM instagram_ambiguous_titles WHERE title = ?
        UNION ALL
        SELECT 1 FROM chats WHERE platform = 'instagram' AND name = ? GROUP BY name HAVING count(*) > 1
        LIMIT 1
      `).get(title, title));
      const matchingRows = inbox.filter(row => !row.key && thread?.title === row.title);
      let openChat: string | undefined;
      for (const row of inbox) {
        // Keyless rows can share a chat by title. See connectors/brave-instagram/README.md#limitations.
        const collision = ambiguous(row.title);
        if (collision && !row.key) continue;
        const key = row.key ?? (matchingRows.length === 1 && matchingRows[0] === row ? thread!.key : null);
        const { id, existed } = this.instagramChat(row.title, key, collision);
        if (key && key === thread?.key) openChat = id;
        this.observeInstagramPreview(id, row, observedAt, existed, context);
      }
      if (!thread) return;
      const { id, name } = openChat
        ? this.chat(openChat)! : this.instagramChat(thread.title, thread.key, ambiguous(thread.title));
      const messages = thread.messages.map(message => ({
        ...message, sender: message.direction === 'out' ? 'self' : message.sender ?? name,
        date: null, read: true,
      }));
      this.mergeThread(id, messages, context);
      const latest = messages.at(-1);
      if (!openChat && latest) {
        this.db.prepare('UPDATE chats SET preview = ?, time = ?, unread = 0 WHERE id = ?')
          .run(latest.text, latest.time, id);
      }
    });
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

  private mergeThread(chat: string, visible: Message[], instagram?: InstagramContext) {
    if (visible.length === 0) return;
    const stored = this.messages(chat);
    const known = stored.filter(message => !message.provisional);
    const previews = stored.filter(message => message.provisional);
    const seen = counts(known);
    const knownKeys = instagram ? known.map(messageKey) : [];
    const visibleRows = visible.map(message => ({ ...message, provisional: 0 }));
    const sequence: (StoredMessage | typeof visibleRows[number])[] = [];

    // Match newly visible messages to the most recent provisional entries.
    let nextKnown = 0;
    let nextVisible = 0;
    const matchedPreviews = new Set<number>();
    const entries = [...visible.entries()];
    for (const [position, message] of instagram ? entries : entries.reverse()) {
      const key = messageKey(message);
      if (instagram) {
        const overlap = knownKeys.indexOf(key, nextKnown);
        if (overlap !== -1) {
          sequence.push(...known.slice(nextKnown, overlap), ...visibleRows.slice(nextVisible, position + 1));
          nextKnown = overlap + 1;
          nextVisible = position + 1;
          continue;
        }
      } else {
        const occurrences = seen.get(key) ?? 0;
        if (occurrences) {
          seen.set(key, occurrences - 1);
          continue;
        }
      }
      const index = previews.findLastIndex(preview => instagram ? matchesInstagramPreview(preview, message) :
        preview.direction === message.direction && preview.text === message.text &&
        (preview.direction === 'out' || lineMinute(preview.time) === lineMinute(message.time)));
      if (index !== -1) {
        previews.splice(index, 1);
        if (instagram) matchedPreviews.add(position);
      }
    }

    if (instagram) {
      sequence.push(...known.slice(nextKnown));
    } else {
      // LINE supplies no IDs. Keep multiplicity for identical rows in the visible thread.
      const inThread = counts(visible);
      const older = known.toReversed().filter(message => {
        const key = messageKey(message);
        const occurrences = inThread.get(key) ?? 0;
        inThread.set(key, Math.max(0, occurrences - 1));
        return occurrences === 0;
      }).reverse();
      sequence.push(...older);
    }
    const tailOffset = sequence.length - nextVisible;
    sequence.push(...visibleRows.slice(nextVisible), ...previews);

    this.db.prepare('DELETE FROM messages WHERE chat = ?').run(chat);
    const insert = this.db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const [index, message] of sequence.entries()) {
      insert.run(chat, index + 1, message.sender, message.text, message.time, message.date,
        message.direction, Number(message.read), message.provisional);
    }
    if (instagram) {
      const anchor = nextVisible > 0 ? nextVisible - 1 : Math.max(-1, ...matchedPreviews);
      for (let index = anchor + 1; anchor >= 0 && index < visible.length; index++) {
        if (visible[index].direction === 'in' && !matchedPreviews.has(index)) {
          this.queueInstagramDraft(chat, instagram(chat, tailOffset + index + 1));
        }
      }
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
