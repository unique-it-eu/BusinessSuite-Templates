// The plugin's side of the Suite Extension Protocol, version 1 (PROTOCOL.md). Node.js ≥ 22, no dependencies:
// verify the suite's signed messages, keep deliveries idempotent, and check answers against the limits the suite
// applies. Copy this file into a plugin or import it from this repository.
import crypto from 'node:crypto';

export const SXP_VERSION = 1;
export const MESSAGE_TYPES = ['install', 'configure', 'uninstall', 'ping', 'event', 'action', 'card', 'options'];
export const MAX_OPTIONS = 2000;
export const TOLERANCE_SECONDS = 300;
export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_ANSWER_BYTES = 64 * 1024;
export const TONES = ['neutral', 'good', 'warn', 'bad'];
export const BLOCK_TYPES = ['heading', 'text', 'facts', 'badge', 'link', 'button', 'table', 'divider'];

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const header = (headers, name) => {
  const v = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
};

/** `v1=` + hex HMAC-SHA256(secret, `<timestamp>.<body>`) (PROTOCOL.md §3). */
export function signature(secret, timestamp, body) {
  return 'v1=' + crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex');
}

/** The headers of a signed message (the suite's side; tests and local tools use it). */
export function signedHeaders({ secret, installation, delivery, body, now = Date.now() }) {
  const timestamp = String(Math.floor(now / 1000));
  return {
    'content-type': 'application/json',
    'sxp-version': String(SXP_VERSION),
    'sxp-installation': installation,
    'sxp-delivery': delivery,
    'sxp-timestamp': timestamp,
    'sxp-signature': signature(secret, timestamp, body),
  };
}

/**
 * Checks a message's signature and freshness. `body` is the raw body (Buffer or string) exactly as received.
 * Answers { ok: true } or { ok: false, reason }.
 */
export function verifySignature({ headers, body, secret, now = Date.now(), toleranceSeconds = TOLERANCE_SECONDS }) {
  if (header(headers, 'sxp-version') !== String(SXP_VERSION)) return { ok: false, reason: 'version' };
  const ts = header(headers, 'sxp-timestamp');
  if (!ts || !/^\d{1,12}$/.test(ts)) return { ok: false, reason: 'timestamp' };
  if (Math.abs(now / 1000 - Number(ts)) > toleranceSeconds) return { ok: false, reason: 'stale' };
  const given = header(headers, 'sxp-signature') ?? '';
  const expected = signature(secret, ts, body);
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'signature' };
  return { ok: true };
}

/** Parses and checks the envelope of a message (PROTOCOL.md §3.1): the message or null. */
export function parseMessage(body, headers = {}) {
  let msg;
  try {
    msg = JSON.parse(Buffer.isBuffer(body) ? body.toString('utf8') : body);
  } catch {
    return null;
  }
  if (!isObj(msg) || msg.sxp !== SXP_VERSION || !MESSAGE_TYPES.includes(msg.type)) return null;
  if (typeof msg.id !== 'string' || typeof msg.installation !== 'string' || !isObj(msg.data)) return null;
  const inst = header(headers, 'sxp-installation');
  const delivery = header(headers, 'sxp-delivery');
  if ((inst !== undefined && inst !== msg.installation) || (delivery !== undefined && delivery !== msg.id)) return null;
  return msg;
}

const httpsUrl = (v) => {
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && !u.username && !u.password;
  } catch {
    return false;
  }
};
const shortText = (v, max = 500) => typeof v === 'string' && v.length <= max;

/** The problems of an answer to `action` (PROTOCOL.md §5.2). */
export function actionAnswerProblems(a) {
  if (!isObj(a)) return ['not an object'];
  const p = [];
  if (a.message !== undefined && !shortText(a.message)) p.push('message: text of at most 500 characters');
  if (a.tone !== undefined && !TONES.includes(a.tone)) p.push(`tone: one of ${TONES.join(', ')}`);
  if (a.open !== undefined && !httpsUrl(a.open)) p.push('open: an https URL');
  if (a.refresh !== undefined && typeof a.refresh !== 'boolean') p.push('refresh: true or false');
  return p;
}

/** The problems of an answer to `card` (PROTOCOL.md §5.3); unknown block types are allowed (the suite skips them). */
export function cardAnswerProblems(a) {
  if (!isObj(a) || !Array.isArray(a.blocks)) return ['blocks: a list'];
  const p = [];
  if (a.blocks.length > 50) p.push('blocks: at most 50');
  if (a.ttl !== undefined && !(Number.isInteger(a.ttl) && a.ttl >= 0 && a.ttl <= 3600)) p.push('ttl: 0 to 3600 seconds');
  if (Buffer.byteLength(JSON.stringify(a)) > 32 * 1024) p.push('larger than 32 KB');
  a.blocks.forEach((b, i) => {
    const at = `blocks[${i}]`;
    if (!isObj(b) || typeof b.type !== 'string') return void p.push(`${at}: needs a type`);
    switch (b.type) {
      case 'heading':
      case 'text':
        if (!shortText(b.text)) p.push(`${at}.text: text of at most 500 characters`);
        break;
      case 'facts':
        if (!Array.isArray(b.items) || b.items.length > 20 || b.items.some((f) => !isObj(f) || !shortText(f.label) || !shortText(f.value))) p.push(`${at}.items: at most 20 { label, value }`);
        break;
      case 'badge':
        if (!shortText(b.text) || !TONES.includes(b.tone)) p.push(`${at}: text and a tone`);
        break;
      case 'link':
        if (!shortText(b.text) || !httpsUrl(b.url)) p.push(`${at}: text and an https url`);
        break;
      case 'button':
        if (!shortText(b.text) || typeof b.action !== 'string' || !/^[a-z][a-zA-Z0-9]{0,39}$/.test(b.action)) p.push(`${at}: text and an action id`);
        break;
      case 'table':
        if (!Array.isArray(b.columns) || b.columns.length > 6 || b.columns.some((c) => !shortText(c))) p.push(`${at}.columns: at most 6 texts`);
        if (!Array.isArray(b.rows) || b.rows.length > 50 || b.rows.some((r) => !Array.isArray(r) || r.some((c) => !shortText(c)))) p.push(`${at}.rows: at most 50 rows of texts`);
        break;
    }
  });
  return p;
}

/** The problems of an answer to `options` (PROTOCOL.md §5.4); a value listed twice is allowed (the suite keeps the first). */
export function optionsAnswerProblems(a) {
  if (!isObj(a) || !Array.isArray(a.items)) return ['items: a list'];
  const p = [];
  if (a.items.length > MAX_OPTIONS) p.push(`items: at most ${MAX_OPTIONS}`);
  const text = (v) => typeof v === 'string' && v.trim().length > 0 && v.trim().length <= 200;
  a.items.forEach((o, i) => {
    if (!isObj(o) || !text(o.value) || !text(o.label)) p.push(`items[${i}]: a value and a label of 1 to 200 characters`);
  });
  return p;
}

/** Remembers deliveries for a day, so a retried delivery is answered as before (PROTOCOL.md §3). */
export function memoryDeliveries({ max = 10_000 } = {}) {
  const seen = new Map();
  return {
    get: (id) => seen.get(id),
    set: (id, answer) => {
      seen.set(id, answer);
      if (seen.size > max) seen.delete(seen.keys().next().value);
    },
  };
}

const json = (status, body) => ({ status, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });

/**
 * A framework-free handler of the protocol. `store` keeps installations: `get(id)` → { secret, … } | undefined,
 * `save(id, installation)`, `remove(id)`. The hooks answer the message's result (or throw to answer 500):
 * onInstall(msg) (after the installation was saved), onConfigure, onUninstall, onPing, onEvent, onAction → action
 * answer, onCard → card answer, onOptions → options answer (`{ items }`, for a `mapping` setting). Answers `(request: { headers, body }) => Promise<{ status, body, headers }>`.
 */
export function createHandler({ store, deliveries = memoryDeliveries(), now = () => Date.now(), ...hooks }) {
  return async ({ headers, body }) => {
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) return json(413, { error: 'too large' });
    const msg = parseMessage(body, headers);
    if (!msg) return json(400, { error: 'not an SXP message' });
    const known = await store.get(msg.installation);
    if (msg.type === 'install') {
      // trust on first use: the message carries its own secret (PROTOCOL.md §4.1)
      const secret = typeof msg.data.secret === 'string' ? msg.data.secret : '';
      if (!secret || !verifySignature({ headers, body, secret, now: now() }).ok) return json(401, { error: 'bad signature' });
      if (known && known.secret !== secret) return json(409, { error: 'installation exists' });
    } else {
      if (!known) return json(404, { error: 'unknown installation' });
      const check = verifySignature({ headers, body, secret: known.secret, now: now() });
      if (!check.ok) return json(401, { error: check.reason });
    }
    const earlier = deliveries.get(msg.id);
    if (earlier) return earlier;
    let answer;
    try {
      switch (msg.type) {
        case 'install': {
          const { apiBase, secret, token, scopes, settings } = msg.data;
          await store.save(msg.installation, { secret, token, apiBase, scopes, settings, workspace: msg.workspace, item: msg.item });
          await hooks.onInstall?.(msg);
          answer = json(200, {});
          break;
        }
        case 'configure':
          await store.save(msg.installation, { ...known, settings: msg.data.settings });
          await hooks.onConfigure?.(msg);
          answer = json(200, {});
          break;
        case 'uninstall':
          await hooks.onUninstall?.(msg);
          await store.remove(msg.installation);
          answer = json(200, {});
          break;
        case 'ping':
          await hooks.onPing?.(msg);
          answer = json(200, {});
          break;
        case 'event':
          await hooks.onEvent?.(msg);
          answer = json(200, {});
          break;
        case 'action': {
          const a = (await hooks.onAction?.(msg)) ?? {};
          const problems = actionAnswerProblems(a);
          answer = problems.length ? json(500, { error: `invalid action answer: ${problems[0]}` }) : json(200, a);
          break;
        }
        case 'options': {
          const o = (await hooks.onOptions?.(msg)) ?? { items: [] };
          const problems = optionsAnswerProblems(o);
          answer = problems.length ? json(500, { error: `invalid options: ${problems[0]}` }) : json(200, o);
          break;
        }
        case 'card': {
          const c = (await hooks.onCard?.(msg)) ?? { blocks: [] };
          const problems = cardAnswerProblems(c);
          answer = problems.length ? json(500, { error: `invalid card: ${problems[0]}` }) : json(200, c);
          break;
        }
      }
    } catch (e) {
      return json(500, { error: String(e?.message ?? e).slice(0, 300) });
    }
    deliveries.set(msg.id, answer);
    return answer;
  };
}

/** Adapts a handler to `http.createServer`: POST only, body read up to the limit. */
export function nodeListener(handler) {
  return (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' }).end();
      return;
    }
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        res.writeHead(413).end();
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', async () => {
      if (res.writableEnded) return;
      const answer = await handler({ headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(answer.status, answer.headers).end(answer.body);
    });
  };
}

/** Calls the suite's API with the installation's token (PROTOCOL.md §6). */
export async function suiteApi(installation, method, apiPath, body, fetchFn = fetch) {
  const res = await fetchFn(new URL(apiPath, installation.apiBase), {
    method,
    redirect: 'error',
    headers: { authorization: `Bearer ${installation.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
  return data;
}
