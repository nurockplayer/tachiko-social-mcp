import { createBackend } from '../src/drafter.ts';

try {
  const draft = await createBackend({ backend: 'claude', model: 'sonnet' })({
    profile: 'One friendly sentence in English.',
    recent: [
      { direction: 'out', text: 'Would Tuesday work for a walk?' },
      { direction: 'in', text: 'Yes, how about 3 PM?' },
    ],
    examples: [],
  });
  console.log(draft.text.length);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Claude smoke check failed');
  process.exitCode = 1;
}
