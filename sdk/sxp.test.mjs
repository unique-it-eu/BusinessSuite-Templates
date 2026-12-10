import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import {
  actionAnswerProblems, cardAnswerProblems, createHandler, memoryDeliveries, nodeListener, parseMessage, signature, signedHeaders,
  suiteApi, verifySignature,
} from './sxp.mjs';

const NOW = Date.UTC(2026, 11, 10, 8, 0, 0);
const SECRET = 'c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0LXNlY3I';
const message = (type, data = {}, id = 'd-1', installation = 'i-1') => JSON.stringify({
  sxp: 1, type, id, installation, item: { id: 'examples.hello', version: '1.0.0' }, workspace: { id: '1', name: 'Main' },
  sentAt: new Date(NOW).toISOString(), data,
});
const signed = (body, { secret = SECRET, id = 'd-1', installation = 'i-1', now = NOW } = {}) => ({
  headers: signedHeaders({ secret, installation, delivery: id, body, now }), body: Buffer.from(body),
});

test('signatures follow PROTOCOL.md §3 and are checked in constant time', () => {
  const body = message('ping');
  const { headers } = signed(body);
  assert.deepEqual(verifySignature({ headers, body, secret: SECRET, now: NOW }), { ok: true });
  assert.equal(verifySignature({ headers, body: body + ' ', secret: SECRET, now: NOW }).reason, 'signature');
  assert.equal(verifySignature({ headers, body, secret: 'other', now: NOW }).reason, 'signature');
  assert.equal(verifySignature({ headers, body, secret: SECRET, now: NOW + 301_000 }).reason, 'stale');
  assert.equal(verifySignature({ headers, body, secret: SECRET, now: NOW - 301_000 }).reason, 'stale');
  assert.equal(verifySignature({ headers: { ...headers, 'sxp-timestamp': 'x' }, body, secret: SECRET, now: NOW }).reason, 'timestamp');
  assert.equal(verifySignature({ headers: { ...headers, 'sxp-version': '2' }, body, secret: SECRET, now: NOW }).reason, 'version');
  assert.equal(verifySignature({ headers: { ...headers, 'sxp-signature': 'v1=00' }, body, secret: SECRET, now: NOW }).reason, 'signature');
  assert.equal(verifySignature({ headers: { ...headers, 'sxp-signature': undefined }, body, secret: SECRET, now: NOW }).reason, 'signature');
  assert.deepEqual(verifySignature({ headers: { ...headers, 'sxp-version': ['1'] }, body, secret: SECRET, now: NOW }), { ok: true });
});

test('the signature is HMAC-SHA256 over "<timestamp>.<body>"', async () => {
  const crypto = await import('node:crypto');
  assert.equal(signature('k', '1700000000', '{}'), 'v1=' + crypto.createHmac('sha256', 'k').update('1700000000.{}').digest('hex'));
});

test('envelopes are parsed strictly', () => {
  assert.equal(parseMessage('{'), null);
  assert.equal(parseMessage(JSON.stringify({ sxp: 2, type: 'ping', id: 'a', installation: 'b', data: {} })), null);
  assert.equal(parseMessage(JSON.stringify({ sxp: 1, type: 'hack', id: 'a', installation: 'b', data: {} })), null);
  assert.equal(parseMessage(JSON.stringify({ sxp: 1, type: 'ping', id: 'a', installation: 'b' })), null);
  assert.equal(parseMessage(message('ping'), { 'sxp-installation': 'other' }), null);
  assert.equal(parseMessage(message('ping'), { 'sxp-delivery': 'other' }), null);
  assert.equal(parseMessage(Buffer.from(message('ping')))?.type, 'ping');
});

test('answers are checked against the limits of the suite', () => {
  assert.deepEqual(actionAnswerProblems({ message: 'ok', tone: 'good', open: 'https://a.example/x', refresh: true }), []);
  assert.deepEqual(actionAnswerProblems(null), ['not an object']);
  assert.equal(actionAnswerProblems({ message: 'x'.repeat(501), tone: 'red', open: 'javascript:alert(1)', refresh: 'y' }).length, 4);
  assert.deepEqual(cardAnswerProblems({ blocks: [], ttl: 60 }), []);
  assert.deepEqual(cardAnswerProblems({}), ['blocks: a list']);
  const good = { blocks: [
    { type: 'heading', text: 'H' }, { type: 'text', text: 'T' }, { type: 'facts', items: [{ label: 'a', value: 'b' }] },
    { type: 'badge', text: 'B', tone: 'warn' }, { type: 'link', text: 'L', url: 'https://a.example' }, { type: 'button', text: 'Go', action: 'go' },
    { type: 'table', columns: ['a'], rows: [['1']] }, { type: 'divider' }, { type: 'future' },
  ] };
  assert.deepEqual(cardAnswerProblems(good), []);
  const bad = { ttl: 4000, blocks: [
    { type: 'heading' }, { type: 'facts', items: [{}] }, { type: 'badge', text: 'B', tone: 'pink' }, { type: 'link', text: 'L', url: 'http://a.example' },
    { type: 'button', text: 'Go' }, { type: 'table', columns: Array(7).fill('c'), rows: [[1]] }, 'text',
  ] };
  assert.equal(cardAnswerProblems(bad).length, 9);
  assert.match(cardAnswerProblems({ blocks: Array(51).fill({ type: 'divider' }) }).join(), /at most 50/);
  assert.match(cardAnswerProblems({ blocks: [{ type: 'table', columns: ['a'], rows: Array(50).fill(['x'.repeat(500), 'y'.repeat(500)]) }] }).join(), /32 KB/);
});

test('memoryDeliveries forgets the oldest above its size', () => {
  const d = memoryDeliveries({ max: 2 });
  d.set('a', 1); d.set('b', 2); d.set('c', 3);
  assert.equal(d.get('a'), undefined);
  assert.equal(d.get('c'), 3);
});

function store() {
  const map = new Map();
  return { map, get: (id) => map.get(id), save: (id, v) => void map.set(id, v), remove: (id) => void map.delete(id) };
}

test('the handler installs, verifies, deduplicates and answers', async () => {
  const s = store();
  const seen = [];
  const handler = createHandler({
    store: s, now: () => NOW,
    onEvent: (m) => void seen.push(m.data.event),
    onAction: (m) => (m.data.action === 'bad' ? { tone: 'red' } : m.data.action === 'none' ? undefined : { message: 'hi' }),
    onCard: (m) => (m.data.card === 'bad' ? { blocks: 'x' } : m.data.card === 'none' ? undefined : { blocks: [{ type: 'text', text: 'hi' }] }),
    onPing: (m) => { if (m.data.fail) throw new Error('down'); },
    onOptions: (m) => (m.data.setting === 'bad' ? { items: [{ value: '', label: 'x' }] } : m.data.setting === 'none' ? undefined : { items: [{ value: '1', label: 'One' }] }),
  });
  const install = message('install', { apiBase: 'https://suite.example', secret: SECRET, token: 'sxp_t', scopes: ['customers:read'], settings: {} }, 'd-0');
  assert.equal((await handler({ headers: {}, body: Buffer.from('{') })).status, 400);
  assert.equal((await handler(signed(message('ping'), { id: 'd-1' }))).status, 404);
  assert.equal((await handler(signed(install, { id: 'd-0', secret: 'wrong' }))).status, 401);
  assert.equal((await handler(signed(install, { id: 'd-0' }))).status, 200);
  assert.equal(s.map.get('i-1').token, 'sxp_t');
  const other = message('install', { secret: 'another-secret', token: 'x' }, 'd-00');
  assert.equal((await handler(signed(other, { id: 'd-00', secret: 'another-secret' }))).status, 409);
  assert.equal((await handler(signed(message('install', {}, 'd-01'), { id: 'd-01' }))).status, 401);

  const event = message('event', { event: 'customer.created' }, 'd-2');
  assert.equal((await handler(signed(event, { id: 'd-2' }))).status, 200);
  assert.equal((await handler(signed(event, { id: 'd-2' }))).status, 200);
  assert.deepEqual(seen, ['customer.created']);
  assert.equal((await handler(signed(event, { id: 'd-2', secret: 'wrong' }))).status, 401);

  const action = await handler(signed(message('action', { action: 'go' }, 'd-3'), { id: 'd-3' }));
  assert.deepEqual(JSON.parse(action.body), { message: 'hi' });
  assert.equal((await handler(signed(message('action', { action: 'bad' }, 'd-4'), { id: 'd-4' }))).status, 500);
  assert.deepEqual(JSON.parse((await handler(signed(message('action', { action: 'none' }, 'd-4b'), { id: 'd-4b' }))).body), {});
  const card = await handler(signed(message('card', { card: 'c' }, 'd-5'), { id: 'd-5' }));
  assert.equal(JSON.parse(card.body).blocks[0].text, 'hi');
  assert.equal((await handler(signed(message('card', { card: 'bad' }, 'd-6'), { id: 'd-6' }))).status, 500);
  assert.deepEqual(JSON.parse((await handler(signed(message('card', { card: 'none' }, 'd-6b'), { id: 'd-6b' }))).body), { blocks: [] });
  const options = await handler(signed(message('options', { setting: 'orgs' }, 'd-6c'), { id: 'd-6c' }));
  assert.deepEqual(JSON.parse(options.body), { items: [{ value: '1', label: 'One' }] });
  assert.equal((await handler(signed(message('options', { setting: 'bad' }, 'd-6d'), { id: 'd-6d' }))).status, 500);
  assert.deepEqual(JSON.parse((await handler(signed(message('options', { setting: 'none' }, 'd-6e'), { id: 'd-6e' }))).body), { items: [] });
  const fail = await handler(signed(message('ping', { fail: true }, 'd-7'), { id: 'd-7' }));
  assert.deepEqual([fail.status, JSON.parse(fail.body).error], [500, 'down']);
  assert.equal((await handler(signed(message('ping', {}, 'd-7'), { id: 'd-7' }))).status, 200);

  assert.equal((await handler(signed(message('configure', { settings: { a: 1 } }, 'd-8'), { id: 'd-8' }))).status, 200);
  assert.deepEqual(s.map.get('i-1').settings, { a: 1 });
  assert.equal(s.map.get('i-1').secret, SECRET);
  assert.equal((await handler(signed(message('uninstall', {}, 'd-9'), { id: 'd-9' }))).status, 200);
  assert.equal(s.map.size, 0);
  assert.equal((await handler({ headers: {}, body: Buffer.alloc(257 * 1024) })).status, 413);
});

test('nodeListener serves the handler over HTTP', async () => {
  const s = store();
  s.save('i-1', { secret: SECRET });
  const server = http.createServer(nodeListener(createHandler({ store: s })));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  try {
    assert.equal((await fetch(url)).status, 405);
    const body = message('ping');
    const res = await fetch(url, { method: 'POST', headers: signedHeaders({ secret: SECRET, installation: 'i-1', delivery: 'd-1', body }), body });
    assert.equal(res.status, 200);
    const big = await fetch(url, { method: 'POST', body: 'x'.repeat(300 * 1024) }).catch(() => ({ status: 413 }));
    assert.equal(big.status, 413);
  } finally {
    server.close();
  }
});

test('suiteApi sends the token and refuses redirects', async () => {
  const calls = [];
  const fake = async (url, init) => {
    calls.push([String(url), init]);
    if (String(url).endsWith('/fail')) return new Response(JSON.stringify({ error: 'nope' }), { status: 403 });
    if (String(url).endsWith('/plain')) return new Response('', { status: 500 });
    if (String(url).endsWith('/empty')) return new Response(null, { status: 204 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const inst = { apiBase: 'https://suite.example', token: 'sxp_t' };
  assert.deepEqual(await suiteApi(inst, 'POST', '/api/w/1/customers', { name: 'A' }, fake), { ok: true });
  assert.equal(calls[0][0], 'https://suite.example/api/w/1/customers');
  assert.equal(calls[0][1].headers.authorization, 'Bearer sxp_t');
  assert.equal(calls[0][1].redirect, 'error');
  assert.equal(calls[0][1].body, '{"name":"A"}');
  assert.equal(await suiteApi(inst, 'GET', '/empty', undefined, fake), null);
  await assert.rejects(suiteApi(inst, 'GET', '/fail', undefined, fake), /nope/);
  await assert.rejects(suiteApi(inst, 'GET', '/plain', undefined, fake), /HTTP 500/);
});
