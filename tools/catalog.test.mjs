import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildCatalog, compareVersions, generateKeys, iconProblems, pluginProblems, scopeGranted, sha256, signCatalog, stableJson,
  validateAll, validateItem, verifyCatalog,
} from './catalog.mjs';
import { run } from './cli.mjs';

const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M1 1h2"/></svg>';
const base = (over = {}) => ({
  id: 'pages.sample', type: 'template', version: '1.0.0',
  name: { en: 'Sample', de: 'Beispiel' }, summary: { en: 'A sample', de: 'Ein Beispiel' },
  category: 'operations', publisher: { name: 'Unique IT' }, icon: 'icon.svg',
  template: { target: 'pages.page', content: 'content.json' }, ...over,
});
const files = (item, extra = {}) => ({
  'item.json': JSON.stringify(item), 'icon.svg': ICON, 'content.json': JSON.stringify({ blocks: { en: [], de: [] } }), ...extra,
});
const reader = (map) => (name) => (name in map ? map[name] : null);
const check = (item, extra) => validateItem(item.id, reader(files(item, extra))).problems;
const plugin = (over = {}) => ({ protocol: 1, hosting: 'publisher', endpoint: 'https://plugin.example.com/sxp', scopes: ['customers:read'], ...over });

test('a valid template item has no problems and reads its files', () => {
  const r = validateItem('pages.sample', reader(files(base())));
  assert.deepEqual(r.problems, []);
  assert.deepEqual(Object.keys(r.files).sort(), ['content.json', 'icon.svg']);
});

test('manifest fields are checked', () => {
  assert.match(check(base({ id: 'Pages_Sample' })).join(), /id: lower-case/);
  assert.match(validateItem('other', reader(files(base()))).problems.join(), /differs from the folder/);
  assert.match(check(base({ version: '1.0' })).join(), /version/);
  assert.match(check(base({ name: { en: 'x' } })).join(), /name\.de: missing/);
  assert.match(check(base({ name: { en: 'x'.repeat(61), de: 'y' } })).join(), /longer than 60/);
  assert.match(check(base({ category: 'misc' })).join(), /category/);
  assert.match(check(base({ publisher: {} })).join(), /publisher\.name/);
  assert.match(check(base({ publisher: { name: 'A', url: 'http://a.example' } })).join(), /publisher\.url/);
  assert.match(check(base({ requires: { modules: ['crm'] } })).join(), /requires\.modules/);
  assert.match(check(base({ changes: { '0.9.0': { en: 'a', de: 'b' } } })).join(), /no entry for 1\.0\.0/);
  assert.match(check(base({ changes: { latest: { en: 'a', de: 'b' } } })).join(), /not a version/);
  assert.match(check(base({ type: 'widget' })).join(), /type: one of/);
});

test('broken or missing files are problems', () => {
  assert.deepEqual(validateItem('x', reader({})).problems, ['item.json: missing']);
  assert.match(validateItem('x', reader({ 'item.json': '{' })).problems.join(), /item\.json/);
  assert.match(validateItem('x', reader({ 'item.json': '[]' })).problems.join(), /not an object/);
  assert.match(validateItem('pages.sample', reader({ 'item.json': JSON.stringify(base()), 'icon.svg': ICON })).problems.join(), /content\.json": missing/);
  assert.match(check(base({ icon: '../secret.svg' })).join(), /not a plain file name/);
  assert.match(check(base({ icon: 'item.json' })).join(), /not a plain file name/);
  assert.match(check(base(), { 'content.json': 'nope' }).join(), /template\.content/);
  assert.match(check(base(), { 'content.json': '[]' }).join(), /template\.content: an object/);
  assert.match(check(base(), { 'content.json': 'x'.repeat(1024 * 1024) }).join(), /larger than 1 MB/);
});

test('icons may not carry script, handlers or links', () => {
  assert.deepEqual(iconProblems(ICON), []);
  assert.match(iconProblems('<png/>').join(), /not an SVG/);
  assert.match(iconProblems('<svg><script>alert(1)</script></svg>').join(), /script/);
  assert.match(iconProblems('<svg onload="x()"></svg>').join(), /on… attribute/);
  assert.match(iconProblems('<svg><use href="https://evil.example/a.svg#x"/></svg>').join(), /links to/);
  assert.deepEqual(iconProblems('<svg><use xlink:href="#a"/></svg>'), []);
  assert.match(iconProblems('<svg><foreignObject/></svg>').join(), /foreignObject/);
  assert.match(check(base({ icon: 'icon.png' }), { 'icon.png': ICON }).join(), /an \.svg file/);
  assert.match(check(base(), { 'icon.svg': `<svg>${' '.repeat(33 * 1024)}</svg>` }).join(), /32 KB/);
  assert.match(check(base({ icon: 5 })).join(), /icon: a file name/);
});

test('template targets check their content', () => {
  const t = (target, content, extra = {}) => check(base({ template: { target, content: 'content.json' } }), { 'content.json': JSON.stringify(content), ...extra }).join('\n');
  assert.match(t('pages.page', { blocks: { en: [] } }), /lists for "en" and "de"/);
  assert.match(t('pages.database', {}), /content\.database: missing/);
  assert.match(t('pages.database', { database: { properties: { en: [] } } }), /needs "en" and "de"/);
  assert.equal(t('pages.database', { database: { properties: { en: [], de: [] } } }), '');
  const plan = { tasks: [{ ref: 'a', title: 'A' }, { ref: 'b', title: 'B', parent: 'a', dependsOn: [{ ref: 'a' }] }] };
  assert.equal(t('projects.project', { en: plan, de: plan }), '');
  assert.match(t('projects.project', { en: plan }), /content\.de\.tasks/);
  assert.match(t('projects.project', { en: { tasks: [{ ref: 'a', title: 'A' }, { ref: 'a', title: '' }] }, de: plan }), /twice[\s\S]*without a title|without a title[\s\S]*twice/);
  assert.match(t('projects.project', { en: { tasks: [{ ref: 'a', title: 'A', parent: 'x', dependsOn: [{ ref: 'y' }] }] }, de: plan }), /unknown parent "x"[\s\S]*unknown dependency "y"/);
  assert.match(t('mail.design', { name: { en: 'A', de: 'B' } }), /content\.spec/);
  assert.equal(t('mail.design', { name: { en: 'A', de: 'B' }, spec: {} }), '');
  assert.match(t('mail.text', { subject: { en: 'a', de: 'b' }, body: { en: 'a', de: 'b' } }), /content\.key/);
  assert.equal(t('mail.text', { key: 'invoices.document', subject: { en: 'a', de: 'b' }, body: { en: 'a', de: 'b' } }), '');
  assert.match(t('invoices.pdf', { files: {} }), /at least one Typst file/);
  assert.match(t('invoices.pdf', { files: { 'Doc.typ': 'doc.typ', 'document.typ': 'missing.typ' } }, { 'doc.typ': '' }), /not a template name[\s\S]*missing/);
  assert.match(t('invoices.pdf', { files: { 'document.typ': 'doc.typ' } }, { 'doc.typ': '#import "x.typ"' }), /import, include/);
  assert.match(t('invoices.pdf', { files: { 'document.typ': 'doc.typ' } }, { 'doc.typ': '#let x = read("/etc/passwd")' }), /read\(\)/);
  const pdf = validateItem('pages.sample', reader(files(base({ template: { target: 'invoices.pdf', content: 'content.json' } }), { 'content.json': JSON.stringify({ files: { 'document.typ': 'doc.typ' } }), 'doc.typ': '#let doc(data) = data' })));
  assert.deepEqual(pdf.problems, []);
  assert.equal(pdf.files['doc.typ'], '#let doc(data) = data');
  assert.match(t('docs.ports', { name: { en: 'A', de: 'B' }, ports: [] }), /at least one port/);
  assert.match(t('tickets.reply', { title: { en: 'A', de: 'B' } }), /content\.body/);
  assert.match(t('crm.lead', {}), /template\.target/);
  assert.match(check(base({ template: { target: 'pages.page' } })).join(), /template\.content: the content file/);
  assert.match(check(base({ plugin: plugin() })).join(), /neither "integration" nor "plugin"/);
});

test('integrations are built in or speak the protocol', () => {
  const i = (over) => check(base({ type: 'integration', template: undefined, ...over })).join('\n');
  assert.equal(i({ integration: { builtin: 'ninjaone' } }), '');
  assert.match(i({ integration: { builtin: 'sap' } }), /integration\.builtin/);
  assert.match(i({ integration: { builtin: 'm365' } }), /integration\.builtin/);
  assert.equal(i({ plugin: plugin() }), '');
  assert.match(i({}), /either/);
  assert.match(i({ integration: { builtin: 'ninjaone' }, plugin: plugin() }), /either/);
  assert.match(check(base({ type: 'integration', integration: { builtin: 'ninjaone' } })).join(), /no "template"/);
  assert.match(check(base({ type: 'plugin', template: undefined })).join(), /plugin: missing/);
  assert.match(check(base({ type: 'plugin', plugin: plugin() })).join(), /neither "template" nor "integration"/);
});

test('plugin manifests follow PROTOCOL.md §2', () => {
  assert.deepEqual(pluginProblems(plugin()), []);
  assert.deepEqual(pluginProblems(plugin({ hosting: 'self', endpoint: undefined })), []);
  assert.deepEqual(pluginProblems(null), ['plugin: missing']);
  const p = (over) => pluginProblems(plugin(over)).join('\n');
  assert.match(p({ protocol: 2 }), /protocol/);
  assert.match(p({ endpoint: 'http://plugin.example.com' }), /endpoint/);
  assert.match(p({ endpoint: 'https://u:p@plugin.example.com' }), /endpoint/);
  assert.match(p({ endpoint: 'not a url' }), /endpoint/);
  assert.match(p({ hosting: 'self' }), /not allowed with hosting "self"/);
  assert.match(p({ hosting: 'cloud' }), /hosting/);
  assert.match(p({ scopes: 'all' }), /scopes: a list/);
  assert.match(p({ scopes: ['root'] }), /unknown scope/);
  assert.match(p({ scopes: ['customers:read', 'customers:read'] }), /twice/);
  assert.match(p({ events: 'x' }), /events: a list/);
  assert.match(p({ events: ['ticket.deleted'] }), /unknown event/);
  assert.match(p({ events: ['ticket.created'] }), /needs the scope tickets:read/);
  assert.equal(p({ scopes: ['tickets:write'], events: ['ticket.created'] }), '');
  assert.match(p({ actions: [{ id: 'Go!', label: { en: 'a', de: 'b' }, placement: 'workspace' }] }), /id: must match/);
  assert.match(p({ actions: [{ id: 'go', label: { en: 'a', de: 'b' }, placement: 'workspace' }, { id: 'go', label: { en: 'a', de: 'b' }, placement: 'workspace' }] }), /twice/);
  assert.match(p({ actions: [{ id: 'go', label: { en: 'a', de: 'b' }, placement: 'nowhere', confirm: { en: 'x' } }] }), /placement[\s\S]*confirm\.de|confirm\.de[\s\S]*placement/);
  assert.match(p({ cards: [{ id: 'c', title: { en: 'a' }, placement: 'tickets.ticket' }] }), /title\.de/);
  assert.match(p({ cards: [{ id: 'c', title: { en: 'a', de: 'b' }, placement: 'tickets' }] }), /placement/);
  assert.match(p({ settings: [{ key: 'k', type: 'password', label: { en: 'a', de: 'b' } }] }), /type: one of/);
  assert.match(p({ settings: [{ key: 'k', type: 'text', required: 'yes', label: { en: 'a', de: 'b' } }] }), /required/);
  assert.match(p({ settings: [{ key: 'k', type: 'select', label: { en: 'a', de: 'b' } }] }), /options: a list/);
  assert.match(p({ settings: [{ key: 'k', type: 'select', label: { en: 'a', de: 'b' }, options: [{ value: '' }, { value: 'eu', label: { en: 'EU' } }] }] }), /value: missing[\s\S]*label\.de/);
  assert.equal(p({ settings: [{ key: 'k', type: 'select', required: true, label: { en: 'a', de: 'b' }, options: [{ value: 'eu', label: { en: 'EU', de: 'EU' } }] }] }), '');
});

test('helpers', () => {
  assert.ok(scopeGranted(['tickets:write'], 'tickets:read'));
  assert.ok(!scopeGranted(['tickets:read'], 'tickets:write'));
  assert.ok(compareVersions('1.10.0', '1.9.9') > 0);
  assert.equal(compareVersions('2.0.0', '2.0.0'), 0);
  assert.ok(compareVersions('0.1.0', '0.2.0') < 0);
  assert.equal(stableJson({ b: 1, a: [{ d: 1, c: 2 }] }), '{\n "a": [\n  {\n   "c": 2,\n   "d": 1\n  }\n ],\n "b": 1\n}\n');
});

test('the catalog is built deterministically and its signature verifies', () => {
  const item = base();
  const meta = { sequence: 7, generatedAt: '2026-12-10T00:00:00.000Z', keyId: 'test' };
  const a = buildCatalog([{ item, files: { 'icon.svg': ICON } }], meta);
  const b = buildCatalog([{ item, files: { 'icon.svg': ICON } }], meta);
  assert.equal(a.index, b.index);
  const index = JSON.parse(a.index);
  assert.equal(index.format, 1);
  assert.equal(index.items[0].bundle, 'pages.sample_1.0.0.json');
  assert.equal(index.items[0].sha256, sha256(a.bundles['pages.sample_1.0.0.json']));
  assert.equal(index.items[0].target, 'pages.page');
  assert.deepEqual(index.items[0].requires, { modules: [] });
  const plug = buildCatalog([{ item: base({ id: 'a.plugin', type: 'plugin', template: undefined, plugin: plugin() }), files: {} }, { item: base({ id: 'a.builtin', type: 'integration', template: undefined, integration: { builtin: 'weclapp' } }), files: {} }], meta);
  const ids = JSON.parse(plug.index).items.map((i) => [i.id, i.scopes ?? i.builtin]);
  assert.deepEqual(ids, [['a.builtin', 'weclapp'], ['a.plugin', ['customers:read']]]);

  const keys = generateKeys();
  const sig = signCatalog(a.index, keys.privateKey);
  assert.ok(verifyCatalog(a.index, sig, keys.publicKey));
  assert.ok(!verifyCatalog(a.index.replace('"sequence": 7', '"sequence": 8'), sig, keys.publicKey));
  assert.ok(!verifyCatalog(a.index, sig, generateKeys().publicKey));
  assert.ok(!verifyCatalog(a.index, sig, 'not a key'));
});

test('validateAll reports per item and skips broken ones', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-'));
  try {
    for (const [name, map] of [['pages.sample', files(base())], ['broken', { 'item.json': '{}' }]]) {
      fs.mkdirSync(path.join(dir, name));
      for (const [f, text] of Object.entries(map)) fs.writeFileSync(path.join(dir, name, f), text);
    }
    fs.mkdirSync(path.join(dir, 'pages.sample', 'sub'));
    const r = validateAll(dir);
    assert.deepEqual(r.items.map((i) => i.item.id), ['pages.sample']);
    assert.ok(r.problems.every((p) => p.startsWith('broken: ')));
    assert.deepEqual(validateAll(path.join(dir, 'none')), { items: [], problems: [] });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the items of this repository are valid', () => {
  const r = validateAll(path.resolve(import.meta.dirname, '..', 'items'));
  assert.deepEqual(r.problems, []);
  assert.ok(r.items.length >= 1);
});

test('the CLI validates, builds, signs and refuses without a key', () => {
  const out = { lines: [], log(s) { this.lines.push(s); }, error(s) { this.lines.push('E ' + s); } };
  const dist = path.resolve(import.meta.dirname, '..', 'dist');
  assert.equal(run('validate', {}, out), 0);
  assert.equal(run('build', { CATALOG_SEQUENCE: '0' }, out), 1);
  assert.equal(run('build', { CATALOG_SEQUENCE: '42', CATALOG_KEY_ID: 'k1' }, out), 0);
  const index = fs.readFileSync(path.join(dist, 'catalog.json'), 'utf8');
  assert.equal(JSON.parse(index).sequence, 42);
  assert.equal(JSON.parse(index).keyId, 'k1');
  for (const item of JSON.parse(index).items) assert.equal(sha256(fs.readFileSync(path.join(dist, item.bundle), 'utf8')), item.sha256);
  assert.equal(run('sign', {}, out), 1);
  const keys = generateKeys();
  assert.equal(run('sign', { CATALOG_SIGNING_KEY: keys.privateKey, CATALOG_PUBLIC_KEY: generateKeys().publicKey }, out), 1);
  assert.equal(run('sign', { CATALOG_SIGNING_KEY: keys.privateKey, CATALOG_PUBLIC_KEY: keys.publicKey }, out), 0);
  assert.ok(verifyCatalog(index, fs.readFileSync(path.join(dist, 'catalog.json.sig'), 'utf8'), keys.publicKey));
  assert.equal(run('keygen', {}, out), 0);
  assert.match(out.lines.at(-1), /PRIVATE KEY/);
  assert.equal(run('nothing', {}, out), 1);
  fs.rmSync(dist, { recursive: true, force: true });
});
