import { z } from 'zod';
import { run } from './process.ts';

const chatSchema = z.object({
  name: z.string(), preview: z.string(), time: z.string(), unread: z.number().int().nonnegative(),
});
const messageSchema = z.object({
  sender: z.string(), text: z.string(), time: z.string(), date: z.string().nullable(),
  direction: z.enum(['in', 'out']), read: z.boolean(),
});
export type Chat = z.infer<typeof chatSchema>;
export type Message = z.infer<typeof messageSchema>;

export interface Connector {
  listChats(): Promise<Chat[]>;
  readThread(chat: string, limit?: number): Promise<Message[]>;
  send(chat: string, text: string): Promise<void>;
}

export function lineConnector(binary: string, execute = run): Connector {
  async function call<T>(schema: z.ZodType<T>, args: string[], input?: string): Promise<T> {
    const output = await execute(binary, ['line', ...args], input);
    try {
      return schema.parse(JSON.parse(output));
    } catch {
      throw new Error('axbridge returned invalid JSON for line ' + args[0]);
    }
  }

  return {
    async listChats() {
      return (await call(z.object({ chats: z.array(chatSchema) }), ['chats'])).chats;
    },
    async readThread(chat, limit) {
      const args = ['read', '--chat', chat];
      if (limit !== undefined) args.push('--limit', String(limit));
      const result = await call(z.object({ chat: z.string(), messages: z.array(messageSchema) }), args);
      if (result.chat !== chat) throw new Error('axbridge returned a different thread');
      return result.messages;
    },
    async send(chat, text) {
      await call(z.object({ ok: z.literal(true) }), ['send', '--chat', chat], text);
    },
  };
}

export class FakeConnector implements Connector {
  chats: Chat[] = [];
  threads = new Map<string, Message[]>();
  reads: string[] = [];
  sends: { chat: string; text: string }[] = [];

  async listChats() {
    return structuredClone(this.chats);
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
