import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore } from '../src/store.mjs';
import { sealKey } from '../src/seal.mjs';
import { ninjaPlugin, appOf, mappingOf, htmlPage, movedPostings, MAX_MOVED_POSTINGS } from '../src/plugin.mjs';
import { validateItem } from '../../../tools/catalog.mjs';
import { both, fakeNinja, fakeSuite, install, NOW, SECRET, send, SETTINGS, SUITE } from './fakes.mjs';

const KEY = sealKey('k'.repeat(32));
const here = path.dirname(fileURLToPath(import.meta.url));

function setup({ publicUrl = 'https://plugin.example', settings } = {}) {
  const ninja = fakeNinja();
  const suite = fakeSuite();
  const store = openStore(':memory:', KEY);
  const runs = [];
  const plugin = ninjaPlugin({ store, fetchFn: both(ninja, suite), publicUrl, now: () => new Date(NOW), ninja: { maxRetryAfterMs: 0 }, onRun: (r) => runs.push(r) });
  return { ninja, suite, store, plugin, runs, settings };
}
const action = (h, action, data = {}) => send(h, 'action', { action, placement: 'workspace', entity: null, user: { id: '3', name: 'Alex', lang: 'en' }, input: {}, memberToken: 'sxm_member', ...data });
const card = (h, cardId, data = {}) => send(h, 'card', { card: cardId, user: { id: '3', name: 'Alex', lang: 'en' }, ...data });

/** Signs a member in through the real callback: the state of the action, the code NinjaOne would return. */
async function connect(env) {
  const started = await action(env.plugin.handler, 'connect');
  const open = new URL(started.body.open);
  const page = await env.plugin.finishSignIn({ state: open.searchParams.get('state'), code: 'good-code' });
  return { started, open, page };
}

test('the item of the plugin is a valid catalog item of version 2.0.0', () => {
  const r = validateItem('integrations.ninjaone', (name) => {
    try {
      return fs.readFileSync(path.join(here, '..', '..', '..', 'items', 'integrations.ninjaone', name), 'utf8');
    } catch {
      return null;
    }
  });
  assert.deepEqual(r.problems, []);
  assert.equal(r.item.type, 'plugin');
  assert.equal(r.item.version, '2.0.0');
  // every action and card the item names is one the plugin answers
  const src = fs.readFileSync(path.join(here, '..', 'src', 'plugin.mjs'), 'utf8');
  for (const a of r.item.plugin.actions) assert.match(src, new RegExp(`case '${a.id}'`));
  for (const c of r.item.plugin.cards) assert.match(src, new RegExp(`case '${c.id}'`));
});

test('settings: the app and the mapping are read defensively', () => {
  assert.equal(appOf({}), null);
  assert.equal(appOf({ ...SETTINGS, instance: 'xx' }), null);
  assert.deepEqual(appOf(SETTINGS), { instance: 'eu', clientId: 'ninja-client', clientSecret: 'ninja-secret' });
  assert.deepEqual(mappingOf({ organizations: { 17: '7', 18: '', x: '3', 19: 'abc' } }), [{ organizationId: 17, customerId: 7 }]);
  assert.deepEqual(mappingOf({}), []);
});

test('install: the token is confirmed at the suite and the NinjaOne app must give a token', async () => {
  const env = setup();
  assert.equal((await install(env.plugin.handler)).status, 200);
  assert.equal(env.ninja.state.tokens, 1);
  assert.ok(env.suite.state.requests.some((r) => r.startsWith('GET /api/sxp/v1/installation Bearer sxp_token')));
  // a refused app aborts the install with NinjaOne's reason
  const bad = setup();
  const res = await install(bad.plugin.handler, { ...SETTINGS, clientSecret: 'wrong' });
  assert.equal(res.status, 500);
  assert.match(res.body.error, /refused the sign-in/);
  // without the app yet (filled in later), the install goes through
  const later = setup();
  assert.equal((await install(later.plugin.handler, { organizations: {} })).status, 200);
  assert.equal(later.ninja.state.tokens, 0);
});

test('options: the organizations of NinjaOne for the mapping', async () => {
  const env = setup();
  await install(env.plugin.handler);
  const res = await send(env.plugin.handler, 'options', { setting: 'organizations', lang: 'de' });
  assert.deepEqual(res.body, { items: [{ value: '18', label: 'Demo Org' }, { value: '17', label: 'Example Ltd' }] });
  assert.deepEqual((await send(env.plugin.handler, 'options', { setting: 'other' })).body, { items: [] });
});

test('the device import sends the mapped organizations’ machines to the suite, parents first', async () => {
  const env = setup();
  await install(env.plugin.handler);
  const result = await env.plugin.importDevices(env.store.get('inst-1'));
  assert.equal(env.suite.state.imports.length, 1);
  const sent = env.suite.state.imports[0];
  assert.equal(sent.customerId, 7);
  assert.equal(sent.recordMode, 'create');
  // the monitored URL is no machine; device 104 does not fit and is rejected alone
  assert.deepEqual(sent.hosts.map((h) => h.externalId), ['101', '102']);
  const srv = sent.hosts[0];
  assert.deepEqual(srv, {
    externalId: '101', hostname: 'SRV01', fqdn: 'srv01.example.test', ips: ['10.0.0.10', 'fe80::1'], macs: ['00:11:22:33:44:55'],
    interfaces: [{ name: 'Ethernet', ips: ['10.0.0.10'], macs: ['00:11:22:33:44:55'] }],
    os: { name: 'Windows Server 2022', version: '20348', arch: '64-bit' },
    hardware: { manufacturer: 'Example Corp', model: 'Box 1', serial: 'SN-1', cpu: 'CPU X', ramMb: 16384, disks: [{ name: 'C:', sizeGb: 256, type: 'Fixed Disk' }], chassis: 'RACK' },
    software: [{ name: 'Editor', version: '1.2', vendor: 'Example Soft', installedAt: '2026-01-05T00:00:00.000Z' }],
    source: 'host', seenAt: '2026-12-10T07:00:00.000Z', firstSeenAt: '2025-01-02T00:00:00.000Z', deviceClass: 'WINDOWS_SERVER',
    externalUrl: 'https://eu.ninjarmm.com/#/deviceDashboard/101/overview', site: 'Head office',
  });
  assert.deepEqual(sent.hosts[1], { externalId: '102', hostname: 'VM01', ips: [], macs: [], software: [], source: 'host', seenAt: '2026-12-10T06:00:00.000Z', deviceClass: 'VMWARE_VM_GUEST', parentExternalId: '101', externalUrl: 'https://eu.ninjarmm.com/#/deviceDashboard/102/overview' });
  assert.deepEqual({ ...result, problems: result.problems.length }, { organizations: 1, devices: 2, rejected: 1, created: 1, updated: 0, inbox: 1, problems: 1 });
  assert.match(result.problems[0], /^#104: systemName/);
  // nothing of NinjaOne is kept by the plugin
  assert.deepEqual(env.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name), ['imported', 'installations', 'members', 'postings', 'sign_ins']);
});

test('the software is read only when switched on; an organization NinjaOne no longer knows is named and skipped', async () => {
  const env = setup();
  await install(env.plugin.handler, { ...SETTINGS, importSoftware: false, recordMode: 'nonsense', organizations: { 17: '7', 99: '8' } });
  const result = await env.plugin.importDevices(env.store.get('inst-1'));
  assert.equal(env.suite.state.imports[0].hosts[0].software, undefined);
  assert.equal(env.suite.state.imports[0].recordMode, 'inbox');
  assert.ok(!env.ninja.state.requests.some((r) => r.includes('/v2/queries/software')));
  assert.match(result.problems.join(), /#99: NinjaOne: no such organization/);
});

test('the scheduler runs each installation once a day, sooner again after a failure; Sync now runs at once', async () => {
  const env = setup();
  await install(env.plugin.handler);
  let now = NOW;
  const plugin = ninjaPlugin({ store: env.store, fetchFn: both(env.ninja, env.suite), now: () => new Date(now), ninja: { maxRetryAfterMs: 0 } });
  assert.equal(await plugin.tick(), 1);
  assert.equal(await plugin.tick(), 0);
  now += 23 * 3600_000;
  assert.equal(await plugin.tick(), 0);
  now += 2 * 3600_000;
  env.ninja.state.refuse = true;
  assert.equal(await plugin.tick(), 1);
  assert.match(env.store.get('inst-1').lastError, /refused/);
  // a failed run is tried again after 30 minutes, then after an hour
  now += 29 * 60_000;
  assert.equal(await plugin.tick(), 0);
  now += 2 * 60_000;
  assert.equal(await plugin.tick(), 1);
  assert.equal(env.store.failures('inst-1'), 2);
  now += 31 * 60_000;
  assert.equal(await plugin.tick(), 0);
  env.ninja.state.refuse = false;
  now += 30 * 60_000;
  assert.equal(await plugin.tick(), 1);
  assert.equal(env.store.failures('inst-1'), 0);
  assert.equal(env.store.get('inst-1').lastError, null);

  // Sync now starts a run and answers before it ends; a second press while it runs is told so
  const started = await action(env.plugin.handler, 'sync');
  assert.deepEqual(started.body, { message: 'The device sync started.', tone: 'good' });
  assert.equal((await action(env.plugin.handler, 'sync')).body.message, 'A device sync is running already.');
  await Promise.all(env.runs);
  assert.equal(env.store.get('inst-1').lastResult.devices, 2);
});

test('a second 429 ends the run (the next one continues); a first one waits', async () => {
  const env = setup();
  await install(env.plugin.handler);
  env.ninja.state.rateLimit = 1;
  assert.equal((await env.plugin.importDevices(env.store.get('inst-1'))).devices, 2);
  env.ninja.state.rateLimit = 2;
  await assert.rejects(env.plugin.importDevices(env.store.get('inst-1')), /limits the requests/);
});

test('the status card: the last run, the mapping and the member’s own sign-in', async () => {
  const env = setup();
  await install(env.plugin.handler);
  let c = (await card(env.plugin.handler, 'status', { placement: 'workspace' })).body;
  assert.deepEqual(c.blocks[0].items.map((i) => i.value), ['never', '1', 'not connected']);
  assert.deepEqual(c.blocks.filter((b) => b.type === 'button').map((b) => b.action), ['sync', 'connect']);
  await env.plugin.runClaimed('inst-1');
  await connect(env);
  c = (await send(env.plugin.handler, 'card', { card: 'status', user: { id: '3', lang: 'de' } })).body;
  assert.deepEqual(c.blocks[0].items.map((i) => [i.label, i.value]), [
    ['Letzter Geräteabgleich', '10.12.26, 08:00'], ['Zugeordnete Organisationen', '1'], ['Geräte', '2'], ['Angelegte Systeme', '1'],
    ['Aktualisierte Systeme', '0'], ['Im Eingang', '1'], ['Abgelehnte Geräte', '1'], ['Ihr NinjaOne-Konto', 'verbunden als Alex Tech'],
  ]);
  env.ninja.state.refuse = true;
  await env.store.claimRun('inst-1', new Date(NOW), { force: true });
  await env.plugin.runClaimed('inst-1');
  c = (await card(env.plugin.handler, 'status')).body;
  assert.equal(c.blocks[1].type, 'badge');
  assert.match(c.blocks[2].text, /refused/);
});

test('the members’ sign-in: PKCE, single use, the technician by e-mail address, tokens sealed', async () => {
  const env = setup();
  await install(env.plugin.handler);
  const { started, open, page } = await connect(env);
  assert.equal(started.body.tone, 'neutral');
  assert.equal(open.origin, 'https://eu.ninjarmm.com');
  assert.equal(open.pathname, '/ws/oauth/authorize');
  assert.equal(open.searchParams.get('redirect_uri'), 'https://plugin.example/oauth/callback');
  assert.equal(open.searchParams.get('scope'), 'monitoring management offline_access');
  assert.equal(open.searchParams.get('code_challenge_method'), 'S256');
  assert.deepEqual(page, { status: 200, key: 'pageConnected', lang: 'en' });
  const member = env.store.member('inst-1', '3');
  assert.equal(member.technicianId, 5);
  assert.equal(member.technicianName, 'Alex Tech');
  assert.equal(member.refreshToken, 'member-refresh');
  // the tokens are never stored in the clear
  const raw = JSON.stringify(env.store.db.prepare('SELECT * FROM members').all()) + JSON.stringify(env.store.db.prepare('SELECT * FROM installations').all());
  for (const secret of ['member-refresh', 'member-token', 'sxp_token', 'ninja-secret']) assert.ok(!raw.includes(secret), secret);
  // the state is single use
  assert.equal((await env.plugin.finishSignIn({ state: open.searchParams.get('state'), code: 'good-code' })).key, 'pageExpired');
  // a refused code, an unknown state
  const again = new URL((await action(env.plugin.handler, 'connect')).body.open);
  assert.equal((await env.plugin.finishSignIn({ state: again.searchParams.get('state'), code: 'bad' })).key, 'pageRefused');
  assert.equal((await env.plugin.finishSignIn({ state: 'nope', code: 'good-code' })).key, 'pageExpired');
  // a member NinjaOne has no technician for can still post
  const other = await action(env.plugin.handler, 'connect', { user: { id: '4', lang: 'en' } });
  const st = new URL(other.body.open).searchParams.get('state');
  assert.equal((await env.plugin.finishSignIn({ state: st, code: 'good-code' })).key, 'pageConnectedNoTechnician');
  // disconnect
  assert.equal((await action(env.plugin.handler, 'disconnect')).body.tone, 'good');
  assert.equal(env.store.member('inst-1', '3'), null);
});

test('a sign-in needs PUBLIC_URL and the app', async () => {
  const env = setup({ publicUrl: '' });
  await install(env.plugin.handler);
  assert.equal((await action(env.plugin.handler, 'connect')).body.tone, 'bad');
  const unset = setup();
  await install(unset.plugin.handler, { organizations: {} });
  assert.match((await action(unset.plugin.handler, 'connect')).body.message, /not set up/);
  assert.match((await action(unset.plugin.handler, 'sync')).body.message, /not set up/);
});

test('posting an entry: as the member, own time only, once, with the description only when switched on', async () => {
  const env = setup();
  await install(env.plugin.handler);
  const post = (input, entity = { type: 'timeEntry', id: '55' }, user = { id: '3', lang: 'en' }) =>
    action(env.plugin.handler, 'postTime', { placement: 'time.entry', entity, input, user });
  assert.match((await post({ ticket: '1042' })).body.message, /Connect your NinjaOne account first/);
  await connect(env);
  assert.match((await post({ ticket: 'abc' })).body.message, /number of a NinjaOne ticket/);
  assert.match((await post({ ticket: '7' })).body.message, /does not know ticket #7/);
  const ok = await post({ ticket: 'T-1042' });
  assert.deepEqual(ok.body, { message: 'Posted 1:30 h to NinjaOne ticket #1042.', tone: 'good', refresh: true });
  assert.deepEqual(env.ninja.state.comments.map((c) => [c.ticket, c.comment]), [[1042, { public: false, timeTracked: 5400 }]]);
  assert.match(env.ninja.state.comments[0].contentType, /^multipart\/form-data; boundary=/);
  // the entry was read with the member token
  assert.ok(env.suite.state.requests.some((r) => r === 'GET /api/w/12/time/time-entries/55 Bearer sxm_member'));
  assert.match((await post({ ticket: '1042' })).body.message, /posted to NinjaOne ticket #1042 already/);
  // the card of the entry
  const c = (await card(env.plugin.handler, 'entry', { entity: { type: 'timeEntry', id: '55' } })).body;
  assert.deepEqual(c.blocks[0].items.map((i) => i.value), ['#1042', '1:30 h', '10/12/2026, 08:00']);
  assert.equal(c.blocks[1].url, 'https://eu.ninjarmm.com/#/ticketing/ticket/1042');
  // someone else's entry, a running timer
  env.suite.state.entries[56] = { id: 56, userId: 9, start: '2026-12-09T09:00:00.000Z', end: '2026-12-09T09:10:00.000Z', duration: 600 };
  env.suite.state.entries[57] = { id: 57, userId: 3, start: '2026-12-09T09:00:00.000Z', end: null, duration: 0 };
  env.suite.state.entries[58] = { id: 58, userId: 3, start: '2026-12-09T09:00:00.000Z', end: '2026-12-09T09:00:00.000Z', duration: 0 };
  assert.match((await post({ ticket: '1042' }, { id: '56' })).body.message, /Only your own time/);
  assert.match((await post({ ticket: '1042' }, { id: '57' })).body.message, /Stop the timer/);
  assert.match((await post({ ticket: '1042' }, { id: '58' })).body.message, /no time/);
  // with the description switched on
  await send(env.plugin.handler, 'configure', { settings: { ...SETTINGS, postDescription: true } });
  env.suite.state.entries[59] = { id: 59, userId: 3, description: 'Set up the scanner', start: '2026-12-09T09:00:00.000Z', end: '2026-12-09T09:15:00.000Z', duration: 900 };
  await post({ ticket: '1042' }, { id: '59' });
  assert.deepEqual(env.ninja.state.comments[1].comment, { public: false, timeTracked: 900, body: 'Set up the scanner' });
  // a failed post frees the entry again
  env.suite.state.entries[60] = { id: 60, userId: 3, start: '2026-12-09T09:00:00.000Z', end: '2026-12-09T09:15:00.000Z', duration: 900 };
  env.ninja.state.rateLimit = 2;
  assert.equal((await post({ ticket: '1042' }, { id: '60' })).body.tone, 'bad');
  assert.equal(env.store.posting('inst-1', '60'), null);
  const none = (await card(env.plugin.handler, 'entry', { entity: { id: '60' } })).body;
  assert.deepEqual(none.blocks, [{ type: 'text', text: 'Not posted to NinjaOne yet.' }]);
});

test('a member whose sign-in NinjaOne no longer accepts is asked to connect again', async () => {
  const env = setup();
  await install(env.plugin.handler);
  await connect(env);
  // the access token ran out and the refresh token is refused
  env.store.saveMember('inst-1', '3', { accessToken: 'old', refreshToken: 'revoked', expiresAt: 0 });
  const res = await action(env.plugin.handler, 'postTime', { placement: 'time.entry', entity: { id: '55' }, input: { ticket: '1042' } });
  assert.match(res.body.message, /connect your NinjaOne account again/);
  assert.equal(env.store.member('inst-1', '3'), null);
});

test('an access token that ran out is renewed with the refresh token and kept', async () => {
  const env = setup();
  await install(env.plugin.handler);
  await connect(env);
  env.store.saveMember('inst-1', '3', { accessToken: 'old', refreshToken: 'member-refresh', expiresAt: 0 });
  assert.equal((await action(env.plugin.handler, 'postTime', { placement: 'time.entry', entity: { id: '55' }, input: { ticket: '1042' } })).body.tone, 'good');
  assert.equal(env.store.member('inst-1', '3').accessToken, 'member-token-2');
  assert.equal(env.store.member('inst-1', '3').refreshToken, 'member-refresh');
});

test('importing time: the member’s own log entries with time, once, as the member, posted notes left out', async () => {
  const env = setup();
  await install(env.plugin.handler);
  const importTime = (ticket, user = { id: '3', lang: 'en' }) => action(env.plugin.handler, 'importTime', { input: { ticket }, user });
  assert.match((await importTime('1042')).body.message, /Connect your NinjaOne account first/);
  await connect(env);
  // a note the suite posted shows in the log: it is never imported back
  await action(env.plugin.handler, 'postTime', { placement: 'time.entry', entity: { id: '55' }, input: { ticket: '1042' } });
  env.ninja.state.logs[1042].push({ id: 904, appUserContactUid: 'tech-5', appUserContactType: 'TECHNICIAN', type: 'COMMENT', body: '', createTime: NOW / 1000 + 5, timeTracked: 5400 });
  const res = await importTime('#1042');
  assert.deepEqual(res.body, { message: 'Imported 2 time entries from NinjaOne ticket #1042.', tone: 'good', refresh: true });
  assert.deepEqual(env.suite.state.created.map((e) => ({ description: e.description, projectId: e.projectId, start: e.start, end: e.end })), [
    { description: 'Replaced the toner (NinjaOne #1042)', projectId: 8, start: '2026-12-09T10:00:00.000Z', end: '2026-12-09T10:30:00.000Z' },
    { description: 'Printer offline (NinjaOne #1042)', projectId: 8, start: '2026-12-09T11:54:00.000Z', end: '2026-12-09T12:00:00.000Z' },
  ]);
  assert.ok(env.suite.state.requests.filter((r) => r.startsWith('POST /api/w/12/time/time-entries')).every((r) => r.endsWith('Bearer sxm_member')));
  assert.equal(env.store.posting('inst-1', '55').log_entry_id, 904);
  // once
  assert.match((await importTime('1042')).body.message, /no time of yours/);
  // an imported entry is never posted back
  const back = await action(env.plugin.handler, 'postTime', { placement: 'time.entry', entity: { id: '100' }, input: { ticket: '1042' } });
  assert.match(back.body.message, /imported from NinjaOne ticket #1042/);
  const c = (await card(env.plugin.handler, 'entry', { entity: { id: '100' } })).body;
  assert.equal(c.blocks[0].items[0].label, 'Imported from ticket');
  // an unknown ticket, a member without a technician
  assert.match((await importTime('77')).body.message, /does not know ticket #77/);
  const other = await action(env.plugin.handler, 'connect', { user: { id: '4' } });
  await env.plugin.finishSignIn({ state: new URL(other.body.open).searchParams.get('state'), code: 'good-code' });
  assert.match((await importTime('1042', { id: '4' })).body.message, /no technician/);
});

test('a move from the built-in integration: its postings are taken over once, shown and never imported again', async () => {
  const env = setup();
  const moved = [
    ['55', 3, 1042, 1800, 900, 'posted', '2026-12-09T10:31:00.000Z'],
    ['61', '3', 1042, 360, 902, 'imported', '2026-12-09T12:01:00.000Z'],
    ['bad', 3, 1042, 60, null, 'posted', '2026-12-09T12:01:00.000Z'],
    ['62', 3, 0, 60, null, 'posted', '2026-12-09T12:01:00.000Z'],
    ['63', 3, 1042, 60, null, 'other', '2026-12-09T12:01:00.000Z'],
    ['64', 3, 1042, 60, -1, 'posted', '2026-12-09T12:01:00.000Z'],
    ['65', 3, 1042, 60, null, 'posted', 'yesterday'],
    'not a row',
  ];
  const res = await send(env.plugin.handler, 'install', { apiBase: SUITE, secret: SECRET, token: 'sxp_token', scopes: [], settings: SETTINGS, lang: 'en', import: { postings: moved } });
  assert.equal(res.status, 200);
  assert.deepEqual(env.store.openPostings('inst-1', '3', 1042), []);
  assert.equal(env.store.posting('inst-1', '55').log_entry_id, 900);
  assert.equal(env.store.posting('inst-1', '61').origin, 'imported');
  assert.equal(env.store.posting('inst-1', '64'), null);
  assert.deepEqual([...env.store.knownLogEntries('inst-1')].sort(), [900, 902]);
  // the card shows the posting; it is not posted twice; the log entries are not imported again
  const c = (await card(env.plugin.handler, 'entry', { entity: { type: 'timeEntry', id: '55' } })).body;
  assert.equal(c.blocks[0].items[0].value, '#1042');
  await connect(env);
  assert.match((await action(env.plugin.handler, 'postTime', { placement: 'time.entry', entity: { id: '55' }, input: { ticket: '1042' } })).body.message, /posted to NinjaOne ticket #1042 already/);
  assert.match((await action(env.plugin.handler, 'importTime', { input: { ticket: '1042' } })).body.message, /no time of yours/);
  // a second taking over adds nothing; the limits hold
  assert.equal(env.store.adoptPostings('inst-1', movedPostings({ postings: moved })), 0);
  assert.deepEqual(movedPostings(null), []);
  assert.deepEqual(movedPostings({ postings: 'x' }), []);
  assert.equal(movedPostings({ postings: Array.from({ length: MAX_MOVED_POSTINGS + 5 }, (_, i) => [String(i + 1), 3, 1, 1, null, 'posted', '2026-12-09T12:01:00.000Z']) }).length, MAX_MOVED_POSTINGS);
});

test('an import the suite refuses frees the log entry for the next try; no project without a single open one', async () => {
  const env = setup();
  await install(env.plugin.handler);
  await connect(env);
  env.suite.state.projects.push({ id: 10, clientId: 7, archived: false });
  env.ninja.state.logs[1042][0].body = 'FAIL here';
  const res = await importTime(env, '1042');
  assert.equal(res.body.tone, 'warn');
  assert.match(res.body.message, /Imported 1 .* 1 could not be imported: refused/);
  assert.equal(env.suite.state.created[0].projectId, null);
  env.ninja.state.logs[1042][0].body = 'Fine now';
  assert.match((await importTime(env, '1042')).body.message, /Imported 1 /);
});
const importTime = (env, ticket) => action(env.plugin.handler, 'importTime', { input: { ticket } });

test('the device cards: a customer’s and a ticket’s organizations live, a record’s device', async () => {
  const env = setup();
  await install(env.plugin.handler);
  const c = (await card(env.plugin.handler, 'customerDevices', { placement: 'customers.customer', entity: { type: 'customer', id: '7' } })).body;
  assert.equal(c.ttl, 300);
  assert.deepEqual(c.blocks[0].items.map((i) => i.value), ['1', '3']);
  assert.deepEqual(c.blocks[1].columns, ['Name', 'Status', 'Last contact']);
  assert.deepEqual(c.blocks[1].rows.map((r) => r[0]), ['#104', 'https://example.test', 'SRV01', 'VM01']);
  assert.deepEqual(c.blocks[1].rows.find((r) => r[0] === 'SRV01'), ['SRV01', 'online', '10/12/2026, 07:00']);
  assert.equal(c.blocks[2].url, 'https://eu.ninjarmm.com/#/customerDashboard/17/overview');
  assert.deepEqual((await card(env.plugin.handler, 'customerDevices', { entity: { id: '8' } })).body.blocks, [{ type: 'text', text: 'No NinjaOne organization is mapped to this customer.' }]);

  const t = (await card(env.plugin.handler, 'ticketDevices', { entity: { type: 'ticket', id: '481' } })).body;
  assert.deepEqual(t.blocks[0].items.map((i) => i.value), ['1', '3']);
  assert.equal((await card(env.plugin.handler, 'ticketDevices', { entity: { id: '482' } })).body.blocks[0].text, 'The ticket has no customer.');
  const missing = (await card(env.plugin.handler, 'ticketDevices', { entity: { id: '999' } })).body;
  assert.equal(missing.blocks[0].type, 'badge');

  const d = (await send(env.plugin.handler, 'card', { card: 'device', entity: { type: 'record', id: 'system:44' }, user: { lang: 'de' } })).body;
  assert.equal(d.blocks[0].text, 'SRV01');
  assert.deepEqual(d.blocks[1], { type: 'badge', text: 'online', tone: 'good' });
  assert.deepEqual(d.blocks[2].items.map((i) => i.label), ['Letzter Kontakt', 'Betriebssystem', 'Klasse']);
  assert.equal(d.blocks[3].url, 'https://eu.ninjarmm.com/#/deviceDashboard/101/overview');
  assert.equal((await card(env.plugin.handler, 'device', { entity: { id: 'system:45' } })).body.blocks[0].text, 'This record is not linked to a NinjaOne device.');
  assert.equal((await card(env.plugin.handler, 'device', { entity: { id: 'network:44' } })).body.blocks[0].text, 'This record is not linked to a NinjaOne device.');
  env.suite.state.hosts.push({ id: 2, externalId: '555', systemId: 46 });
  assert.equal((await card(env.plugin.handler, 'device', { entity: { id: 'system:46' } })).body.blocks[0].text, 'NinjaOne no longer knows this device.');
  assert.deepEqual((await card(env.plugin.handler, 'unknown')).body, { blocks: [] });

  // without the app the cards say so
  const unset = setup();
  await install(unset.plugin.handler, { organizations: {} });
  assert.match((await card(unset.plugin.handler, 'customerDevices', { entity: { id: '7' } })).body.blocks[0].text, /not set up/);
  assert.match((await card(unset.plugin.handler, 'device', { entity: { id: 'system:44' } })).body.blocks[0].text, /not set up/);
});

test('the HTTP server: the protocol, the sign-in page, health, nothing else', async () => {
  const env = setup();
  const server = http.createServer((req, res) => void env.plugin.listener(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal(await (await fetch(`${base}/health`)).text(), 'ok');
    assert.equal((await fetch(`${base}/other`)).status, 404);
    assert.equal((await fetch(`${base}/sxp`, { method: 'POST', body: '{}' })).status, 400);
    const page = await fetch(`${base}/oauth/callback?state=nope&code=x`);
    assert.equal(page.status, 400);
    assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
    assert.match(await page.text(), /expired or was used already/);
  } finally {
    server.close();
  }
  assert.ok(!htmlPage({ key: 'pageRefused', params: { reason: '<script>' } }).includes('<script>'));
});

test('uninstall forgets the installation and everything of it', async () => {
  const env = setup();
  await install(env.plugin.handler);
  await connect(env);
  assert.equal((await send(env.plugin.handler, 'uninstall', {})).status, 200);
  assert.equal(env.store.get('inst-1'), undefined);
  assert.equal(env.store.db.prepare('SELECT COUNT(*) AS n FROM members').get().n, 0);
});
