import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createApi } from './api.ts';
import { readConfig } from './config.ts';
import { lineConnector } from './connector.ts';
import { createBackend } from './drafter.ts';
import { Hub, Watcher } from './hub.ts';
import { Store } from './store.ts';

function start() {
  const config = readConfig();
  mkdirSync(config.home, { recursive: true, mode: 0o700 });
  const store = new Store(join(config.home, 'hub.sqlite'));
  const hub = new Hub(store, lineConnector(config.axbridge), createBackend(config.drafter));
  const watcher = new Watcher(hub);
  const api = createApi(hub, config.mcpApprovers);
  const poll = () => watcher.poll().catch(() => {
    console.error('Hub poll or draft failed');
  });
  api.on('error', () => {
    console.error('Could not listen on the configured loopback port');
    store.close();
    process.exitCode = 1;
  });
  api.listen(config.port, '127.0.0.1', () => {
    console.error(`Hub listening on http://127.0.0.1:${config.port}`);
    void poll();
    setInterval(poll, config.pollSeconds * 1000);
  });
}

try {
  start();
} catch {
  console.error('Could not initialize hub. Check config.json and the data directory.');
  process.exitCode = 1;
}
