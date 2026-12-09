#!/usr/bin/env node
// npm run validate | build | sign | keygen (README.md). Exit code 1 on any problem.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCatalog, generateKeys, signCatalog, validateAll, verifyCatalog } from './catalog.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const itemsDir = path.join(root, 'items');
const dist = path.join(root, 'dist');

export function run(command, env = process.env, out = console) {
  if (command === 'validate' || command === 'build') {
    const { items, problems } = validateAll(itemsDir);
    if (problems.length) {
      for (const p of problems) out.error(p);
      return 1;
    }
    out.log(`${items.length} items valid`);
    if (command === 'validate') return 0;
    const sequence = env.CATALOG_SEQUENCE ? Number(env.CATALOG_SEQUENCE) : Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(sequence) || sequence < 1) {
      out.error('CATALOG_SEQUENCE: a positive whole number');
      return 1;
    }
    const { index, bundles } = buildCatalog(items, { sequence, generatedAt: new Date(sequence * 1000).toISOString(), keyId: env.CATALOG_KEY_ID || 'unsigned' });
    fs.rmSync(dist, { recursive: true, force: true });
    for (const [file, text] of Object.entries(bundles)) {
      fs.mkdirSync(path.dirname(path.join(dist, file)), { recursive: true });
      fs.writeFileSync(path.join(dist, file), text);
    }
    fs.writeFileSync(path.join(dist, 'catalog.json'), index);
    out.log(`dist/catalog.json written (sequence ${sequence})`);
    return 0;
  }
  if (command === 'sign') {
    const key = env.CATALOG_SIGNING_KEY;
    if (!key) {
      out.error('CATALOG_SIGNING_KEY is not set');
      return 1;
    }
    const index = fs.readFileSync(path.join(dist, 'catalog.json'), 'utf8');
    const signature = signCatalog(index, key);
    if (env.CATALOG_PUBLIC_KEY && !verifyCatalog(index, signature, env.CATALOG_PUBLIC_KEY)) {
      out.error('the signature does not match CATALOG_PUBLIC_KEY');
      return 1;
    }
    fs.writeFileSync(path.join(dist, 'catalog.json.sig'), signature + '\n');
    out.log('dist/catalog.json.sig written');
    return 0;
  }
  if (command === 'keygen') {
    const { publicKey, privateKey } = generateKeys();
    out.log('Public key (goes into the suite, MARKETPLACE_PUBLIC_KEYS):\n' + publicKey);
    out.log('Private key (the secret CATALOG_SIGNING_KEY, never committed):\n' + privateKey);
    return 0;
  }
  out.error('usage: cli.mjs validate|build|sign|keygen');
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) process.exitCode = run(process.argv[2]);
