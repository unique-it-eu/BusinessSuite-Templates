import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NinjaClient, NinjaError, appTokens, commentMultipart, epochToIso, instanceUrl, logEntryRange, logEntrySeconds, memberTokens, parseTicketId, tokenRequest } from '../src/ninja.mjs';
import { addressList, installedAt, parseDevice } from '../src/devices.mjs';
import { seal, sealKey, unseal } from '../src/seal.mjs';
import { duration, textsOf } from '../src/texts.mjs';

const json = (status, body, headers = {}) => new Response(body === undefined ? '' : JSON.stringify(body), { status, headers });
const tokens = { get: async () => 't' };
const client = (fetchFn) => new NinjaClient({ instance: 'eu', tokens, fetchFn, maxRetryAfterMs: 0 });
const kindOf = async (p) => {
  try {
    await p;
    return 'none';
  } catch (e) {
    assert.ok(e instanceof NinjaError, String(e));
    return e.kind;
  }
};

test('the instance is one of NinjaOne’s, never a typed host', () => {
  assert.equal(instanceUrl('oc'), 'https://oc.ninjarmm.com');
  assert.throws(() => instanceUrl('evil.example'), /unknown NinjaOne instance/);
});

test('answers become kinds of errors; redirects are never followed', async () => {
  assert.equal(await kindOf(client(async () => { throw new Error('down'); }).request('/x')), 'unreachable');
  assert.equal(await kindOf(client(async (_u, init) => {
    assert.equal(init.redirect, 'manual');
    return json(302, {}, { location: 'https://elsewhere.example' });
  }).request('/x')), 'unreachable');
  assert.equal(await kindOf(client(async () => json(403, { errorMessage: 'no' })).request('/x')), 'denied');
  assert.equal(await kindOf(client(async () => json(404, {})).request('/x')), 'notFound');
  assert.equal(await kindOf(client(async () => json(500, { message: 'boom' })).request('/x')), 'answer');
  assert.equal(await kindOf(client(async () => json(401, {})).request('/x')), 'refused');
  assert.equal(await kindOf(client(async () => json(200, {}, { 'content-length': String(64 * 1024 * 1024) })).request('/x')), 'answer');
  assert.equal(await kindOf(client(async () => json(200, { not: 'a list' })).list('/x')), 'answer');
  assert.equal(await kindOf(client(async () => json(200, { results: 'no' })).query('/v2/queries/x', 1)), 'answer');
  assert.equal(await client(async () => json(404, {})).device(1), null);
  assert.equal(await kindOf(client(async () => json(403, {})).device(1)), 'denied');
  assert.equal(await client(async () => json(404, {})).ticket(1), null);
  assert.equal(await kindOf(client(async () => json(403, {})).ticket(1)), 'denied');
});

test('lists page by the last id and by the cursor', async () => {
  const asked = [];
  const c = client(async (url) => {
    const u = new URL(url);
    asked.push(u.pathname + u.search);
    if (u.pathname === '/v2/organizations') return json(200, u.searchParams.get('after') ? [{ id: 3, name: 'C' }] : Array.from({ length: 500 }, (_, i) => ({ id: i + 1, name: i ? `O${i}` : '' })));
    return json(200, u.searchParams.get('cursor') ? { results: [2], cursor: { name: 'c1' } } : { results: Array(1000).fill(1), cursor: { name: 'c1' } });
  });
  const orgs = await c.organizations();
  assert.equal(orgs.length, 500);
  assert.equal(orgs.find((o) => o.id === 1).name, '#1');
  assert.equal(asked[1], '/v2/organizations?pageSize=500&after=500');
  assert.equal((await c.query('/v2/queries/software', 4)).length, 1001);
});

test('the log of a ticket is read per type where NinjaOne fails the untyped request', async () => {
  const c = client(async (url) => {
    const type = new URL(url).searchParams.get('type');
    if (!type) return json(500, { message: 'NullPointerException' });
    return json(200, [{ id: type === 'COMMENT' ? 1 : 2, createTime: 1_765_000_000, timeTracked: 60 }, { id: 'x' }]);
  });
  assert.deepEqual((await c.logEntries(9)).map((e) => e.id), [1, 2]);
  assert.equal(await kindOf(client(async () => json(403, {})).logEntries(9)), 'denied');
});

test('the technician is found by the exact address only', async () => {
  const c = client(async () => json(200, [{ id: 1, email: 'a.alex@example.test', userType: 'TECHNICIAN' }, { id: 2, email: 'Alex@Example.test', userType: 'END_USER' }, { id: 3, email: 'alex@example.test' }]));
  assert.deepEqual(await c.technicianByEmail('alex@example.test'), { id: 3, uid: null, name: 'alex@example.test' });
  assert.equal(await c.technicianByEmail(''), null);
});

test('tokens: client credentials kept until a minute before they end; a refresh keeps the old refresh token', async () => {
  let calls = 0;
  let now = 0;
  const fetchFn = async (_u, init) => {
    calls++;
    const p = new URLSearchParams(init.body);
    if (p.get('grant_type') === 'refresh_token') return json(200, { access_token: 'n', expires_in: 120 });
    return json(200, { access_token: `a${calls}`, expires_in: 120 });
  };
  const app = { instance: 'eu', clientId: 'c', clientSecret: 's' };
  const t = appTokens(app, { fetchFn, now: () => now });
  assert.equal(await t.get(), 'a1');
  now = 59_000;
  assert.equal(await t.get(), 'a1');
  now = 61_000;
  assert.equal(await t.get(), 'a2');
  const kept = [];
  const m = memberTokens(app, { accessToken: 'old', refreshToken: 'r', expiresAt: 0 }, { fetchFn, now: () => now, onRenewed: (x) => kept.push(x) });
  assert.equal(await m.get(), 'n');
  assert.equal(kept[0].refreshToken, 'r');
  assert.equal(await kindOf(memberTokens(app, { accessToken: 'old', refreshToken: null, expiresAt: 0 }).get()), 'refused');
  assert.equal(await kindOf(tokenRequest({ ...app, fetchFn: async () => json(500, { error: 'x' }) }, {})), 'answer');
  assert.equal(await kindOf(tokenRequest({ ...app, fetchFn: async () => { throw new Error('down'); } }, {})), 'unreachable');
  assert.equal(await kindOf(tokenRequest({ ...app, fetchFn: async () => json(301, {}) }, {})), 'unreachable');
});

test('time: seconds of a log entry, its range, ticket numbers, the comment part', () => {
  assert.equal(logEntrySeconds({ timeTracked: 90 }), 90);
  assert.equal(logEntrySeconds({ ticketTimeEntry: { timeTracked: 120 } }), 120);
  assert.equal(logEntrySeconds({ ticketTimeEntry: { inHours: { timeTracked: 60 } } }), 60);
  assert.equal(logEntrySeconds({}), 0);
  assert.deepEqual(logEntryRange({ seconds: 60, startedAt: '2026-01-01T10:00:00.000Z', createdAt: '2026-01-02T00:00:00.000Z' }), { start: '2026-01-01T10:00:00.000Z', end: '2026-01-01T10:01:00.000Z' });
  for (const [v, id] of [['1042', 1042], ['#1042', 1042], ['T-1042', 1042], ['https://eu.ninjarmm.com/#/ticketing/ticket/77', 77], ['abc', null], ['0', null], [undefined, null]]) assert.equal(parseTicketId(v), id);
  assert.equal(epochToIso(1_700_000_000), '2023-11-14T22:13:20.000Z');
  assert.equal(epochToIso(1_700_000_000_000), '2023-11-14T22:13:20.000Z');
  assert.equal(epochToIso('1700000000'), '2023-11-14T22:13:20.000Z');
  assert.equal(epochToIso(0), null);
  const part = commentMultipart({ public: false, timeTracked: 60 }, 'B');
  assert.equal(part.contentType, 'multipart/form-data; boundary=B');
  assert.equal(part.body, '--B\r\nContent-Disposition: form-data; name="comment"\r\nContent-Type: application/json; charset=utf-8\r\n\r\n{"public":false,"timeTracked":60}\r\n--B--\r\n');
  assert.equal(duration(5400), '1:30 h');
  assert.equal(textsOf('fr')('posted', { duration: '1:00 h', ticket: 3 }), 'Posted 1:00 h to NinjaOne ticket #3.');
  assert.equal(textsOf('de-AT')('missingKey'), 'missingKey');
});

test('devices: fields are checked and bounded, addresses split', () => {
  assert.deepEqual(addressList(['10.0.0.1;10.0.0.2 | fe80::1', 'x'.repeat(65), 7, '10.0.0.1']), ['10.0.0.1', '10.0.0.2', 'fe80::1']);
  assert.equal(parseDevice(null).problem, 'device: not an object');
  assert.equal(parseDevice({ id: 1 }).problem, 'nodeClass: missing');
  assert.equal(parseDevice({ nodeClass: 'MAC' }).problem, 'id: missing');
  assert.equal(parseDevice({ id: 1, nodeClass: 'MAC', os: [] }).problem, 'os: not an object');
  assert.equal(parseDevice({ id: 1, nodeClass: 'MAC', volumes: {} }).problem, 'volumes: not a list of at most 64');
  assert.equal(parseDevice({ id: 1, nodeClass: 'MAC', lastContact: -1 }).problem, 'lastContact: not a number');
  assert.equal(parseDevice({ id: 1, nodeClass: 'MAC', displayName: 'x'.repeat(254) }).problem, 'displayName: longer than 253');
  assert.equal(parseDevice({ id: '5', nodeClass: 'MAC' }).device.id, 5);
  assert.equal(installedAt(1_700_000_000), '2023-11-14T00:00:00.000Z');
  assert.equal(installedAt('2024-05-01T10:00:00Z'), '2024-05-01T00:00:00.000Z');
  assert.equal(installedAt('soon'), undefined);
  assert.equal(installedAt(-1), undefined);
});

test('sealing: bound to the key and the purpose; PLUGIN_KEY needs 32 characters', () => {
  const key = sealKey('a'.repeat(32));
  const sealed = seal(key, 'member', 'secret');
  assert.ok(!sealed.includes('secret'));
  assert.equal(unseal(key, 'member', sealed), 'secret');
  assert.equal(unseal(key, 'installation', sealed), null);
  assert.equal(unseal(sealKey('b'.repeat(32)), 'member', sealed), null);
  assert.equal(unseal(key, 'member', 'v1.AAAA'), null);
  assert.equal(unseal(key, 'member', 'plain'), null);
  assert.throws(() => sealKey('short'), /at least 32/);
  assert.throws(() => sealKey(undefined), /at least 32/);
});
