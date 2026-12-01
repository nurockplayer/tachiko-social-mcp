import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

const drafterConfig = z.discriminatedUnion('backend', [
  z.object({ backend: z.literal('claude'), model: z.string().min(1).default('sonnet') }),
  z.object({ backend: z.literal('codex'), model: z.string().min(1) }),
  z.object({
    backend: z.literal('ollama'),
    model: z.string().min(1),
    url: z.url({ protocol: /^https?$/ }).default('http://127.0.0.1:11434'),
  }),
]);
export type DrafterConfig = z.infer<typeof drafterConfig>;

const config = z.strictObject({
  port: z.number().int().min(1).max(65535).default(3419),
  pollSeconds: z.number().int().positive().default(10),
  axbridge: z.string().min(1).default('axbridge'),
  drafter: drafterConfig.default({ backend: 'claude', model: 'sonnet' }),
  mcpApprovers: z.array(z.string().min(1)).default([]),
});

export function readConfig() {
  const home = process.env.TACHIKO_SOCIAL_HOME ||
    join(homedir(), 'Library', 'Application Support', 'tachiko-social');
  const path = join(home, 'config.json');
  try {
    const input = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
    return { home, ...config.parse(input) };
  } catch {
    throw new Error('Invalid or unreadable hub config.json');
  }
}
