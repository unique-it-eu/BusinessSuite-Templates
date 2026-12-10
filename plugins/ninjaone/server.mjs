#!/usr/bin/env node
// The NinjaOne plugin's server: `node plugins/ninjaone/server.mjs` (or the container of the Dockerfile).
// Environment: PLUGIN_KEY (at least 32 characters; seals what the plugin keeps), PUBLIC_URL (https address the
// members' browsers and the suite reach, e.g. https://ninjaone.example.com), DATA_DIR (the SQLite file, default ./data),
// PORT (default 3910), TIME_ZONE (times on cards, default UTC). Put a TLS proxy in front: the suite calls https only.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from './src/store.mjs';
import { sealKey } from './src/seal.mjs';
import { ninjaPlugin } from './src/plugin.mjs';

const env = process.env;
const publicUrl = (env.PUBLIC_URL ?? '').replace(/\/+$/, '');
if (publicUrl && !/^https:\/\//.test(publicUrl) && env.ALLOW_HTTP !== 'true') {
  console.error('PUBLIC_URL must be an https address (ALLOW_HTTP=true for a local test only)');
  process.exit(1);
}
const dataDir = env.DATA_DIR ?? path.resolve('data');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const dbFile = path.join(dataDir, 'ninjaone.db');
const store = openStore(dbFile, sealKey(env.PLUGIN_KEY));
fs.chmodSync(dbFile, 0o600);
const plugin = ninjaPlugin({ store, publicUrl, timeZone: env.TIME_ZONE || 'UTC', log: (m) => console.error(`ninjaone: ${m}`) });

const port = Number(env.PORT ?? 3910);
const server = http.createServer((req, res) => {
  plugin.listener(req, res).catch((e) => {
    console.error('ninjaone:', e?.message ?? e);
    if (!res.headersSent) res.writeHead(500).end();
  });
});
server.listen(port, () => console.log(`NinjaOne plugin on :${port}${publicUrl ? ` (${publicUrl})` : ' – PUBLIC_URL is not set: members cannot sign in to NinjaOne'}`));

// the device runs: checked every 15 minutes, each installation once a day (sooner again after a failure)
let ticking = false;
const timer = setInterval(async () => {
  if (ticking) return;
  ticking = true;
  try {
    await plugin.tick();
  } catch (e) {
    console.error('ninjaone: scheduler', e?.message ?? e);
  } finally {
    ticking = false;
  }
}, 15 * 60_000);

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    clearInterval(timer);
    server.close(() => {
      store.close();
      process.exit(0);
    });
  });
}
