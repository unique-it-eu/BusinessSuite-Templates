// The catalog's rules (CATALOG.md) and the plugin manifest's (PROTOCOL.md §2): validate items, build the catalog,
// sign and verify it. Node.js ≥ 22, no dependencies. Business Suite's `platform/server/src/sxp.ts` mirrors the
// manifest rules; keep them equal.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const CATALOG_FORMAT = 1;
export const PROTOCOL_VERSION = 1;

export const TYPES = ['template', 'integration', 'plugin'];
export const CATEGORIES = ['operations', 'sales', 'finance', 'projects', 'support', 'documentation', 'communication', 'integrations', 'productivity'];
export const SUITE_MODULES = ['projects', 'pages', 'docs', 'tickets', 'invoices', 'time'];
export const TARGETS = ['pages.page', 'pages.database', 'projects.project', 'mail.design', 'mail.text', 'invoices.pdf', 'docs.ports', 'tickets.reply'];
export const BUILTINS = ['ninjaone', 'weclapp', 'onepassword', 'requesty', 'nuntly'];
export const PLACEMENTS = ['workspace', 'customers.customer', 'tickets.ticket', 'projects.project', 'projects.task', 'invoices.document', 'docs.record', 'pages.page', 'time.entry'];
export const SCOPES = ['customers', 'tickets', 'projects', 'time', 'invoices', 'pages', 'docs'].flatMap((a) => [`${a}:read`, `${a}:write`]).concat('members:read');
/** event → the read scope it needs (PROTOCOL.md §5.1) */
export const EVENTS = {
  'customer.created': 'customers:read', 'customer.updated': 'customers:read', 'customer.archived': 'customers:read',
  'contact.created': 'customers:read', 'contact.updated': 'customers:read',
  'ticket.created': 'tickets:read', 'ticket.updated': 'tickets:read', 'ticket.replied': 'tickets:read', 'ticket.resolved': 'tickets:read',
  'project.created': 'projects:read', 'project.updated': 'projects:read', 'task.created': 'projects:read', 'task.completed': 'projects:read',
  'timeEntry.created': 'time:read', 'timeEntry.updated': 'time:read',
  'document.issued': 'invoices:read', 'document.paid': 'invoices:read', 'document.cancelled': 'invoices:read',
  'page.created': 'pages:read', 'page.updated': 'pages:read',
  'record.created': 'docs:read', 'record.updated': 'docs:read',
};
export const SETTING_TYPES = ['text', 'secret', 'select', 'boolean', 'url', 'mapping'];
export const MAPPING_TARGETS = ['customers'];
export const FIELD_TYPES = ['text', 'number', 'select'];

export const ID_RE = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
export const VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const KEY_RE = /^[a-z][a-zA-Z0-9]{0,39}$/;
const FILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;
const MAX_ITEM_BYTES = 1024 * 1024;
const MAX_ICON_BYTES = 32 * 1024;

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A scope granted by the list: a write scope includes its read scope. */
export const scopeGranted = (scopes, scope) => scopes.includes(scope) || (scope.endsWith(':read') && scopes.includes(scope.replace(/:read$/, ':write')));

/** Compares two semantic versions: <0, 0, >0. */
export function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

function texts(problems, where, v, max, { optional = false } = {}) {
  if (v === undefined && optional) return;
  if (!isObj(v)) return void problems.push(`${where}: needs { "en", "de" }`);
  for (const lang of ['en', 'de']) {
    if (typeof v[lang] !== 'string' || !v[lang].trim()) problems.push(`${where}.${lang}: missing`);
    else if (v[lang].length > max) problems.push(`${where}.${lang}: longer than ${max} characters`);
  }
}

function httpsUrl(v) {
  if (typeof v !== 'string') return false;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && !u.username && !u.password && !u.hash;
  } catch {
    return false;
  }
}

function uniqueKeys(problems, where, list, key) {
  const seen = new Set();
  for (const [i, entry] of list.entries()) {
    const k = isObj(entry) ? entry[key] : undefined;
    if (typeof k !== 'string' || !KEY_RE.test(k)) problems.push(`${where}[${i}].${key}: must match ${KEY_RE}`);
    else if (seen.has(k)) problems.push(`${where}[${i}].${key}: "${k}" twice`);
    else seen.add(k);
  }
}

/** The problems of a plugin manifest (PROTOCOL.md §2); an empty list when it is valid. */
export function pluginProblems(p, where = 'plugin') {
  const problems = [];
  if (!isObj(p)) return [`${where}: missing`];
  if (p.protocol !== PROTOCOL_VERSION) problems.push(`${where}.protocol: must be ${PROTOCOL_VERSION}`);
  if (p.hosting === 'publisher') {
    if (!httpsUrl(p.endpoint)) problems.push(`${where}.endpoint: an https URL without credentials or fragment`);
  } else if (p.hosting === 'self') {
    if (p.endpoint !== undefined) problems.push(`${where}.endpoint: not allowed with hosting "self"`);
  } else problems.push(`${where}.hosting: "publisher" or "self"`);
  const scopes = Array.isArray(p.scopes) ? p.scopes : null;
  if (!scopes) problems.push(`${where}.scopes: a list`);
  else {
    for (const s of scopes) if (!SCOPES.includes(s)) problems.push(`${where}.scopes: unknown scope "${s}"`);
    if (new Set(scopes).size !== scopes.length) problems.push(`${where}.scopes: a scope twice`);
  }
  for (const [name, list] of [['events', p.events], ['actions', p.actions], ['cards', p.cards], ['settings', p.settings]]) {
    if (list !== undefined && !Array.isArray(list)) problems.push(`${where}.${name}: a list`);
  }
  for (const e of Array.isArray(p.events) ? p.events : []) {
    if (!(e in EVENTS)) problems.push(`${where}.events: unknown event "${e}"`);
    else if (scopes && !scopeGranted(scopes, EVENTS[e])) problems.push(`${where}.events: "${e}" needs the scope ${EVENTS[e]}`);
  }
  const actions = Array.isArray(p.actions) ? p.actions : [];
  uniqueKeys(problems, `${where}.actions`, actions, 'id');
  actions.forEach((a, i) => {
    if (!isObj(a)) return;
    texts(problems, `${where}.actions[${i}].label`, a.label, 40);
    texts(problems, `${where}.actions[${i}].confirm`, a.confirm, 200, { optional: true });
    if (!PLACEMENTS.includes(a.placement)) problems.push(`${where}.actions[${i}].placement: unknown`);
    if (a.fields === undefined) return;
    if (!Array.isArray(a.fields)) return void problems.push(`${where}.actions[${i}].fields: a list`);
    if (a.fields.length > 5) problems.push(`${where}.actions[${i}].fields: at most 5`);
    uniqueKeys(problems, `${where}.actions[${i}].fields`, a.fields, 'key');
    a.fields.forEach((f, j) => {
      const at = `${where}.actions[${i}].fields[${j}]`;
      if (!isObj(f)) return void problems.push(`${at}: an object`);
      texts(problems, `${at}.label`, f.label, 60);
      if (!FIELD_TYPES.includes(f.type)) problems.push(`${at}.type: one of ${FIELD_TYPES.join(', ')}`);
      if (f.required !== undefined && typeof f.required !== 'boolean') problems.push(`${at}.required: true or false`);
      optionList(problems, `${at}.options`, f.options, f.type === 'select');
    });
  });
  const cards = Array.isArray(p.cards) ? p.cards : [];
  uniqueKeys(problems, `${where}.cards`, cards, 'id');
  cards.forEach((c, i) => {
    if (!isObj(c)) return;
    texts(problems, `${where}.cards[${i}].title`, c.title, 60);
    if (!PLACEMENTS.includes(c.placement)) problems.push(`${where}.cards[${i}].placement: unknown`);
  });
  const settings = Array.isArray(p.settings) ? p.settings : [];
  uniqueKeys(problems, `${where}.settings`, settings, 'key');
  settings.forEach((s, i) => {
    if (!isObj(s)) return;
    texts(problems, `${where}.settings[${i}].label`, s.label, 60);
    if (!SETTING_TYPES.includes(s.type)) problems.push(`${where}.settings[${i}].type: one of ${SETTING_TYPES.join(', ')}`);
    if (s.required !== undefined && typeof s.required !== 'boolean') problems.push(`${where}.settings[${i}].required: true or false`);
    if (s.type === 'select') optionList(problems, `${where}.settings[${i}].options`, s.options, true);
    if (s.type === 'mapping') {
      if (!MAPPING_TARGETS.includes(s.target)) problems.push(`${where}.settings[${i}].target: one of ${MAPPING_TARGETS.join(', ')}`);
      if (s.required === true) problems.push(`${where}.settings[${i}].required: a mapping cannot be required`);
    } else if (s.target !== undefined) problems.push(`${where}.settings[${i}].target: only a mapping has a target`);
  });
  return problems;
}

/** The options of a select (a setting or an action's field): needed for a select, checked wherever given. */
function optionList(problems, at, options, needed) {
  if (options === undefined) {
    if (needed) problems.push(`${at}: a list for a select`);
    return;
  }
  if (!Array.isArray(options) || !options.length) return void problems.push(`${at}: a list for a select`);
  options.forEach((o, j) => {
    if (!isObj(o) || typeof o.value !== 'string' || !o.value) problems.push(`${at}[${j}].value: missing`);
    else texts(problems, `${at}[${j}].label`, o.label, 60);
  });
}

/** Text that may not appear in an icon (CATALOG.md §2). */
export function iconProblems(svg) {
  const problems = [];
  if (!/^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/i.test(svg)) problems.push('icon: not an SVG');
  if (/<script/i.test(svg)) problems.push('icon: contains <script>');
  if (/\son[a-z]+\s*=/i.test(svg)) problems.push('icon: contains an on… attribute');
  for (const m of svg.matchAll(/(?:xlink:)?href\s*=\s*["']([^"']*)["']/gi)) if (!m[1].startsWith('#')) problems.push(`icon: links to "${m[1]}"`);
  if (/<foreignObject/i.test(svg)) problems.push('icon: contains <foreignObject>');
  return problems;
}

/** The files a manifest names, relative to its folder. */
export function filesOf(item) {
  const files = [];
  if (typeof item.icon === 'string') files.push(item.icon);
  const t = item.template;
  if (isObj(t) && typeof t.content === 'string') files.push(t.content);
  return files;
}

function contentProblems(target, content, readFile) {
  const problems = [];
  const langs = (v, where) => {
    if (!isObj(v) || !isObj(v.en) && !Array.isArray(v.en) || !isObj(v.de) && !Array.isArray(v.de)) problems.push(`${where}: needs "en" and "de"`);
  };
  switch (target) {
    case 'pages.page':
      if (!isObj(content.blocks) || !Array.isArray(content.blocks.en) || !Array.isArray(content.blocks.de)) problems.push('content.blocks: lists for "en" and "de"');
      break;
    case 'pages.database':
      if (!isObj(content.database)) problems.push('content.database: missing');
      else langs(content.database.properties, 'content.database.properties');
      break;
    case 'projects.project':
      for (const lang of ['en', 'de']) {
        const plan = content[lang];
        if (!isObj(plan) || !Array.isArray(plan.tasks) || !plan.tasks.length) problems.push(`content.${lang}.tasks: at least one task`);
        else {
          const refs = new Set();
          for (const t of plan.tasks) {
            if (!isObj(t) || typeof t.title !== 'string' || !t.title) problems.push(`content.${lang}: a task without a title`);
            const ref = isObj(t) ? String(t.ref ?? '') : '';
            if (!ref || refs.has(ref)) problems.push(`content.${lang}: task ref "${ref}" missing or twice`);
            refs.add(ref);
          }
          for (const t of plan.tasks) {
            if (!isObj(t)) continue;
            if (t.parent != null && !refs.has(String(t.parent))) problems.push(`content.${lang}: unknown parent "${t.parent}"`);
            for (const d of Array.isArray(t.dependsOn) ? t.dependsOn : []) if (!refs.has(String(d?.ref))) problems.push(`content.${lang}: unknown dependency "${d?.ref}"`);
          }
        }
      }
      break;
    case 'mail.design':
      texts(problems, 'content.name', content.name, 80);
      if (!isObj(content.spec)) problems.push('content.spec: an object');
      break;
    case 'mail.text':
      if (typeof content.key !== 'string' || !content.key) problems.push('content.key: missing');
      texts(problems, 'content.subject', content.subject, 300);
      texts(problems, 'content.body', content.body, 20000);
      break;
    case 'invoices.pdf':
      if (!isObj(content.files) || !Object.keys(content.files).length) problems.push('content.files: at least one Typst file');
      else for (const [name, file] of Object.entries(content.files)) {
        if (!/^[a-z]+\.typ$/.test(name)) problems.push(`content.files: "${name}" is not a template name`);
        const src = typeof file === 'string' && FILE_RE.test(file) ? readFile(file) : null;
        if (src === null) problems.push(`content.files.${name}: file "${file}" missing`);
        else if (/#(?:import|include)\b|\bread\s*\(|\beval\s*\(/.test(src)) problems.push(`content.files.${name}: uses import, include, read() or eval()`);
      }
      break;
    case 'docs.ports':
      texts(problems, 'content.name', content.name, 80);
      if (!Array.isArray(content.ports) || !content.ports.length) problems.push('content.ports: at least one port');
      break;
    case 'tickets.reply':
      texts(problems, 'content.title', content.title, 120);
      texts(problems, 'content.body', content.body, 20000);
      break;
  }
  return problems;
}

/**
 * Validates one item folder. `readFile(name)` answers the text of a file of the folder or null. Answers the manifest,
 * the files it reads (for the bundle) and the problems.
 */
export function validateItem(folderName, readFile) {
  const problems = [];
  const raw = readFile('item.json');
  if (raw === null) return { item: null, files: {}, problems: ['item.json: missing'] };
  let item;
  try {
    item = JSON.parse(raw);
  } catch (e) {
    return { item: null, files: {}, problems: [`item.json: ${e.message}`] };
  }
  if (!isObj(item)) return { item: null, files: {}, problems: ['item.json: not an object'] };
  if (typeof item.id !== 'string' || !ID_RE.test(item.id) || item.id.length > 64) problems.push('id: lower-case words joined by "." or "-", at most 64 characters');
  else if (item.id !== folderName) problems.push(`id: "${item.id}" differs from the folder "${folderName}"`);
  if (!TYPES.includes(item.type)) problems.push(`type: one of ${TYPES.join(', ')}`);
  if (typeof item.version !== 'string' || !VERSION_RE.test(item.version)) problems.push('version: MAJOR.MINOR.PATCH');
  texts(problems, 'name', item.name, 60);
  texts(problems, 'summary', item.summary, 200);
  texts(problems, 'description', item.description, 4000, { optional: true });
  if (!CATEGORIES.includes(item.category)) problems.push(`category: one of ${CATEGORIES.join(', ')}`);
  if (!isObj(item.publisher) || typeof item.publisher.name !== 'string' || !item.publisher.name.trim() || item.publisher.name.length > 80) problems.push('publisher.name: missing');
  else if (item.publisher.url !== undefined && !httpsUrl(item.publisher.url)) problems.push('publisher.url: an https URL');
  if (item.requires !== undefined) {
    const mods = isObj(item.requires) ? item.requires.modules : undefined;
    if (!Array.isArray(mods) || mods.some((m) => !SUITE_MODULES.includes(m))) problems.push(`requires.modules: a list of ${SUITE_MODULES.join(', ')}`);
  }
  if (item.changes !== undefined) {
    if (!isObj(item.changes)) problems.push('changes: version → { "en", "de" }');
    else for (const [v, t] of Object.entries(item.changes)) {
      if (!VERSION_RE.test(v)) problems.push(`changes: "${v}" is not a version`);
      texts(problems, `changes.${v}`, t, 500);
    }
  }

  const files = {};
  let size = Buffer.byteLength(raw);
  for (const name of filesOf(item)) {
    if (!FILE_RE.test(name) || name === 'item.json') {
      problems.push(`file "${name}": not a plain file name of the folder`);
      continue;
    }
    const text = readFile(name);
    if (text === null) problems.push(`file "${name}": missing`);
    else {
      files[name] = text;
      size += Buffer.byteLength(text);
    }
  }
  if (typeof item.icon === 'string' && files[item.icon] !== undefined) {
    if (!item.icon.endsWith('.svg')) problems.push('icon: an .svg file');
    if (Buffer.byteLength(files[item.icon]) > MAX_ICON_BYTES) problems.push('icon: larger than 32 KB');
    problems.push(...iconProblems(files[item.icon]));
  } else if (item.icon !== undefined && typeof item.icon !== 'string') problems.push('icon: a file name');

  const sections = { template: item.template !== undefined, integration: item.integration !== undefined, plugin: item.plugin !== undefined };
  if (item.type === 'template') {
    if (sections.integration || sections.plugin) problems.push('a template has neither "integration" nor "plugin"');
    const t = item.template;
    if (!isObj(t) || !TARGETS.includes(t.target)) problems.push(`template.target: one of ${TARGETS.join(', ')}`);
    else if (typeof t.content !== 'string') problems.push('template.content: the content file');
    else if (files[t.content] !== undefined) {
      let content;
      try {
        content = JSON.parse(files[t.content]);
      } catch (e) {
        problems.push(`template.content: ${e.message}`);
      }
      if (content !== undefined) {
        if (!isObj(content)) problems.push('template.content: an object');
        else {
          const extra = {};
          problems.push(...contentProblems(t.target, content, (name) => {
            const text = readFile(name);
            if (text !== null) {
              extra[name] = text;
              size += Buffer.byteLength(text);
            }
            return text;
          }));
          Object.assign(files, extra);
        }
      }
    }
  } else if (item.type === 'integration') {
    if (sections.template) problems.push('an integration has no "template"');
    if (sections.integration === sections.plugin) problems.push('an integration has either "integration": { "builtin" } or "plugin"');
    else if (sections.integration) {
      if (!isObj(item.integration) || !BUILTINS.includes(item.integration.builtin)) problems.push(`integration.builtin: one of ${BUILTINS.join(', ')}`);
    } else problems.push(...pluginProblems(item.plugin));
  } else if (item.type === 'plugin') {
    if (sections.template || sections.integration) problems.push('a plugin has neither "template" nor "integration"');
    problems.push(...pluginProblems(item.plugin));
  }
  if (size > MAX_ITEM_BYTES) problems.push('the item is larger than 1 MB');
  if (typeof item.version === 'string' && isObj(item.changes) && !(item.version in item.changes)) problems.push(`changes: no entry for ${item.version}`);
  return { item, files, problems };
}

/** A reader of the files of one folder: only plain names inside it, null for a missing file. */
export function folderReader(dir) {
  return (name) => {
    if (!FILE_RE.test(name)) return null;
    const file = path.join(dir, name);
    try {
      return fs.statSync(file).isFile() ? fs.readFileSync(file, 'utf8') : null;
    } catch {
      return null;
    }
  };
}

/** Validates every folder of `itemsDir`: { items: [{ item, files }], problems: ["<id>: …"] }. */
export function validateAll(itemsDir) {
  const items = [];
  const problems = [];
  const names = fs.existsSync(itemsDir) ? fs.readdirSync(itemsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort() : [];
  for (const name of names) {
    const r = validateItem(name, folderReader(path.join(itemsDir, name)));
    problems.push(...r.problems.map((p) => `${name}: ${p}`));
    if (!r.problems.length) items.push({ item: r.item, files: r.files });
  }
  return { items, problems };
}

/** The JSON of a value with sorted keys, so the same input builds the same bytes. */
export function stableJson(value) {
  const sort = (v) => (Array.isArray(v) ? v.map(sort) : isObj(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])])) : v);
  return JSON.stringify(sort(value), null, 1) + '\n';
}

export const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** The catalog index and the bundles (path → text) of valid items (CATALOG.md §5). */
export function buildCatalog(items, { sequence, generatedAt, keyId }) {
  const bundles = {};
  const entries = [];
  for (const { item, files } of [...items].sort((a, b) => a.item.id.localeCompare(b.item.id))) {
    const bundlePath = `${item.id}_${item.version}.json`;
    const text = stableJson({ ...item, files });
    bundles[bundlePath] = text;
    const entry = {
      id: item.id, type: item.type, version: item.version, name: item.name, summary: item.summary, category: item.category,
      publisher: item.publisher, requires: item.requires ?? { modules: [] },
      bundle: bundlePath, sha256: sha256(text), size: Buffer.byteLength(text),
    };
    if (item.template) entry.target = item.template.target;
    if (item.integration) entry.builtin = item.integration.builtin;
    if (item.plugin) entry.scopes = item.plugin.scopes;
    entries.push(entry);
  }
  const index = stableJson({ format: CATALOG_FORMAT, sequence, generatedAt, keyId, items: entries });
  return { index, bundles };
}

/** Signs the exact bytes of the index with an Ed25519 private key (PKCS#8 PEM): base64. */
export const signCatalog = (index, privateKeyPem) => crypto.sign(null, Buffer.from(index), crypto.createPrivateKey(privateKeyPem)).toString('base64');

/** Checks a signature against an Ed25519 public key (SPKI PEM). */
export function verifyCatalog(index, signature, publicKeyPem) {
  try {
    return crypto.verify(null, Buffer.from(index), crypto.createPublicKey(publicKeyPem), Buffer.from(signature.trim(), 'base64'));
  } catch {
    return false;
  }
}

/** A new Ed25519 key pair as PEM strings. */
export function generateKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return { publicKey: publicKey.export({ type: 'spki', format: 'pem' }), privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}
