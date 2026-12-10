import assert from 'node:assert/strict';
import { test } from 'node:test';
import { signedHeaders } from '../../sdk/sxp.mjs';
import { helloPlugin, memoryStore } from './plugin.mjs';

const NOW = Date.UTC(2026, 11, 10, 8);
const SECRET = 'hello-secret-hello-secret-hello-secret-00';
let n = 0;
const send = (handler, type, data, installation = 'i-1') => {
  const id = `d-${++n}`;
  const body = JSON.stringify({ sxp: 1, type, id, installation, item: { id: 'examples.hello', version: '1.0.0' }, workspace: { id: '1', name: 'Main' }, sentAt: '', data });
  return handler({ headers: signedHeaders({ secret: SECRET, installation, delivery: id, body, now: NOW }), body: Buffer.from(body) });
};

test('the hello plugin counts customers, greets and shows a card', async () => {
  const { handler, counts } = helloPlugin({ now: () => NOW });
  assert.equal((await send(handler, 'install', { apiBase: 'https://suite.example', secret: SECRET, token: 'sxp_t', scopes: ['customers:read'], settings: {} })).status, 200);
  await send(handler, 'event', { event: 'customer.created' });
  await send(handler, 'event', { event: 'customer.updated' });
  assert.equal(counts.get('i-1'), 1);
  const greet = JSON.parse((await send(handler, 'action', { action: 'greet', user: { name: 'Anna', lang: 'de' } })).body);
  assert.deepEqual(greet, { message: 'Hallo Anna, Grüße vom Hallo-Plugin.', tone: 'good' });
  assert.equal(JSON.parse((await send(handler, 'action', { action: 'other', user: {} })).body).tone, 'bad');
  const card = JSON.parse((await send(handler, 'card', { card: 'summary', entity: { id: '7' }, user: { lang: 'fr' } })).body);
  assert.equal(card.blocks[0].text, 'Hello plugin');
  assert.deepEqual(card.blocks[1].items.map((i) => i.value), ['1', '7']);
  assert.equal((await send(handler, 'uninstall', {})).status, 200);
  assert.equal(counts.has('i-1'), false);
});

test('with "verify" it confirms the token at the suite before it accepts the install', async () => {
  const store = memoryStore();
  const asked = [];
  const fetchFn = async (url, init) => {
    asked.push([String(url), init.headers.authorization]);
    const installation = init.headers.authorization === 'Bearer sxp_good' ? 'i-1' : 'i-9';
    return new Response(JSON.stringify({ installation }), { status: 200 });
  };
  const { handler } = helloPlugin({ store, fetchFn, now: () => NOW });
  const ok = await send(handler, 'install', { apiBase: 'https://suite.example', secret: SECRET, token: 'sxp_good', settings: { verify: true } });
  assert.equal(ok.status, 200);
  assert.deepEqual(asked[0], ['https://suite.example/api/sxp/v1/installation', 'Bearer sxp_good']);
  const bad = await send(handler, 'install', { apiBase: 'https://suite.example', secret: SECRET, token: 'sxp_bad', settings: { verify: true } }, 'i-2');
  assert.equal(bad.status, 500);
  assert.match(JSON.parse(bad.body).error, /another installation/);
});
