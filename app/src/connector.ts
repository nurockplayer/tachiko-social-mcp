import { z } from 'zod';
import { run } from './process.ts';

const notificationSchema = z.object({
  platform: z.enum(['line', 'discord']), title: z.string(), subtitle: z.string().nullable(),
  body: z.string(), threadId: z.string().nullable(), messageId: z.string().nullable(),
  deliveredAt: z.number(), recordId: z.number().int(),
});
const messageSchema = z.object({
  sender: z.string(), text: z.string(), time: z.string(), date: z.string().nullable(),
  direction: z.enum(['in', 'out']), read: z.boolean(),
});
export type Notification = z.infer<typeof notificationSchema>;
export type Message = z.infer<typeof messageSchema>;

export interface Connector {
  notifications(since: number): Promise<Notification[]>;
  readThread(chat: string, limit?: number): Promise<Message[]>;
  send(chat: string, text: string): Promise<void>;
}

export function lineConnector(binary: string, execute = run): Connector {
  async function call<T>(schema: z.ZodType<T>, args: string[], input?: string): Promise<T> {
    const output = await execute(binary, args, input);
    try {
      return schema.parse(JSON.parse(output));
    } catch {
      throw new Error('axbridge returned invalid JSON for ' + args[0]);
    }
  }

  return {
    async notifications(since) {
      return (await call(z.object({ notifications: z.array(notificationSchema) }),
        ['notifications', '--since', String(since)])).notifications;
    },
    async readThread(chat, limit) {
      const args = ['line', 'read', '--chat', chat];
      if (limit !== undefined) args.push('--limit', String(limit));
      const result = await call(z.object({ chat: z.string(), messages: z.array(messageSchema) }), args);
      if (result.chat !== chat) throw new Error('axbridge returned a different thread');
      return result.messages;
    },
    async send(chat, text) {
      await call(z.object({ ok: z.literal(true) }), ['line', 'send', '--chat', chat], text);
    },
  };
}

export class FakeConnector implements Connector {
  records: Notification[] = [];
  threads = new Map<string, Message[]>();
  reads: string[] = [];
  sends: { chat: string; text: string }[] = [];

  async notifications(since: number) {
    return structuredClone(this.records.filter(record => record.deliveredAt >= since));
  }

  async readThread(chat: string, limit?: number) {
    this.reads.push(chat);
    const messages = this.threads.get(chat) ?? [];
    return structuredClone(limit === undefined ? messages : messages.slice(-limit));
  }

  async send(chat: string, text: string) {
    this.sends.push({ chat, text });
  }
}
