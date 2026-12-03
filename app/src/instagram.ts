import { z } from 'zod';

const key = z.string().regex(/^[a-zA-Z0-9_-]+$/);
const title = z.string().min(1);
const direction = z.enum(['in', 'out']);
const preview = z.object({
  key: key.nullable(), title, preview: z.string(), time: z.string(), unread: z.boolean(), direction,
  timestamp: z.iso.datetime({ offset: true }).optional(),
});
const message = z.object({
  sender: title.nullable(), text: z.string().min(1), time: z.string(), direction,
});
export const instagramSnapshotSchema = z.object({
  observedAt: z.number().int().nonnegative(),
  inbox: z.array(preview),
  thread: z.object({ key, title: title.nullable(), messages: z.array(message) }).nullable(),
});
export type InstagramSnapshot = z.infer<typeof instagramSnapshotSchema>;
export const instagramOrigin = 'chrome-extension://dkfbelibgmmgiknplbfiegdboddbhlmh';
