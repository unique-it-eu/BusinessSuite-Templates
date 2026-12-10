// A client of NinjaOne's Public API 2.0. The host comes from INSTANCES, never from a typed address; every call has a
// timeout and follows no redirect (the request carries a secret or a token); a refused token is renewed once; a 429
// waits for Retry-After once per client, a second one ends the work (`NinjaError` kind 'rateLimited'). Answers are
// checked field by field: a device that does not fit is rejected alone (devices.mjs), never sent as blanks.

/** The regional instances of NinjaOne: the host is `<instance>.ninjarmm.com`. */
export const INSTANCES = ['app', 'us2', 'eu', 'ca', 'oc'];
export const instanceUrl = (instance) => {
  if (!INSTANCES.includes(instance)) throw new NinjaError('config', `unknown NinjaOne instance "${instance}"`);
  return `https://${instance}.ninjarmm.com`;
};
/** The pages people open in NinjaOne's console (links, never fetched). */
export const deviceUrl = (instance, id) => `${instanceUrl(instance)}/#/deviceDashboard/${id}/overview`;
export const organizationUrl = (instance, id) => `${instanceUrl(instance)}/#/customerDashboard/${id}/overview`;
export const ticketUrl = (instance, id) => `${instanceUrl(instance)}/#/ticketing/ticket/${id}`;

/** The scopes of a member's own sign-in (reading tickets, writing time on them, the refresh token). */
export const MEMBER_SCOPES = ['monitoring', 'management', 'offline_access'];

/**
 * An error of NinjaOne or of the way there. `kind`: 'refused' (the app or the member's sign-in was refused: set up or
 * connect again), 'rateLimited', 'notFound', 'denied' (403), 'unreachable', 'answer' (an answer that does not fit),
 * 'config'.
 */
export class NinjaError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

const MAX_ANSWER_BYTES = 32 * 1024 * 1024;
const TOKEN_MARGIN_MS = 60_000;

/** Reads an answer's text up to a limit (a larger answer is refused). */
async function textOf(res, max = MAX_ANSWER_BYTES) {
  const length = Number(res.headers.get('content-length'));
  if (Number.isFinite(length) && length > max) throw new NinjaError('answer', 'NinjaOne answered too much');
  const text = await res.text();
  if (Buffer.byteLength(text) > max) throw new NinjaError('answer', 'NinjaOne answered too much');
  return text;
}
const parse = (text) => {
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Posts to the token endpoint (client credentials, an authorization code, a refresh token). Answers
 * `{ accessToken, refreshToken, expiresAt }`; a refused grant is kind 'refused'.
 */
export async function tokenRequest({ instance, clientId, clientSecret, fetchFn = fetch, timeoutMs = 30_000, now = Date.now }, params) {
  let res;
  try {
    res = await fetchFn(`${instanceUrl(instance)}/ws/oauth/token`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...params }).toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new NinjaError('unreachable', `NinjaOne cannot be reached: ${e?.message ?? e}`);
  }
  if (res.status >= 300 && res.status < 400) throw new NinjaError('unreachable', `NinjaOne cannot be reached: HTTP ${res.status}`);
  const data = parse(await textOf(res, 64 * 1024)) ?? {};
  if (!res.ok || typeof data.access_token !== 'string' || !data.access_token) {
    const detail = String(data.error_description || data.error || `HTTP ${res.status}`).slice(0, 200);
    if ([400, 401, 403].includes(res.status) || ['invalid_grant', 'invalid_client', 'unauthorized_client'].includes(data.error)) {
      throw new NinjaError('refused', `NinjaOne refused the sign-in: ${detail}`);
    }
    throw new NinjaError('answer', `NinjaOne: ${detail}`);
  }
  const seconds = Number(data.expires_in) > 0 ? Number(data.expires_in) : 3600;
  return { accessToken: data.access_token, refreshToken: typeof data.refresh_token === 'string' ? data.refresh_token : null, expiresAt: now() + seconds * 1000 };
}

/** The token of the installation's app (client credentials, scope `monitoring`), kept until a minute before it ends. */
export function appTokens(app, opts = {}) {
  let cached = null;
  const now = opts.now ?? Date.now;
  return {
    async get(force = false) {
      if (!force && cached && cached.expiresAt - TOKEN_MARGIN_MS > now()) return cached.accessToken;
      cached = await tokenRequest({ ...app, ...opts }, { grant_type: 'client_credentials', scope: 'monitoring' });
      return cached.accessToken;
    },
  };
}

/**
 * The tokens of a member's own sign-in: the access token while it holds, else renewed with the refresh token
 * (`onRenewed` keeps the new pair; a refused refresh token is kind 'refused': connect again).
 */
export function memberTokens(app, tokens, { onRenewed, ...opts } = {}) {
  let current = tokens;
  const now = opts.now ?? Date.now;
  return {
    async get(force = false) {
      if (!force && current.accessToken && current.expiresAt - TOKEN_MARGIN_MS > now()) return current.accessToken;
      if (!current.refreshToken) throw new NinjaError('refused', 'the NinjaOne sign-in expired');
      const next = await tokenRequest({ ...app, ...opts }, { grant_type: 'refresh_token', refresh_token: current.refreshToken });
      current = { ...next, refreshToken: next.refreshToken ?? current.refreshToken };
      await onRenewed?.(current);
      return current.accessToken;
    },
  };
}

/** A client of one instance with one source of tokens. */
export class NinjaClient {
  constructor({ instance, tokens, fetchFn = fetch, timeoutMs = 30_000, maxRetryAfterMs = 60_000 }) {
    this.base = instanceUrl(instance);
    this.tokens = tokens;
    this.fetchFn = fetchFn;
    this.timeoutMs = timeoutMs;
    this.maxRetryAfterMs = maxRetryAfterMs;
    this.waited = false;
  }

  /** One call: `json` or `multipart` ({ body, contentType }) as body; answers the parsed JSON (undefined when empty). */
  async request(path, { method = 'GET', json, multipart } = {}) {
    for (let attempt = 0; ; attempt++) {
      const headers = { authorization: `Bearer ${await this.tokens.get(attempt > 0)}`, accept: 'application/json' };
      let body;
      if (multipart) {
        headers['content-type'] = multipart.contentType;
        body = multipart.body;
      } else if (json !== undefined) {
        headers['content-type'] = 'application/json';
        body = JSON.stringify(json);
      }
      let res;
      try {
        res = await this.fetchFn(`${this.base}${path}`, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(this.timeoutMs) });
      } catch (e) {
        throw new NinjaError('unreachable', `NinjaOne cannot be reached: ${e?.message ?? e}`);
      }
      if (res.status >= 300 && res.status < 400) throw new NinjaError('unreachable', `NinjaOne cannot be reached: HTTP ${res.status}`);
      if (res.status === 401) {
        await res.text().catch(() => '');
        if (attempt === 0) continue;
        throw new NinjaError('refused', 'NinjaOne refused the token (HTTP 401)');
      }
      if (res.status === 429) {
        await res.text().catch(() => '');
        if (this.waited) throw new NinjaError('rateLimited', 'NinjaOne limits the requests; the next run continues');
        this.waited = true;
        const seconds = Number(res.headers.get('retry-after'));
        await new Promise((resolve) => setTimeout(resolve, Math.min(Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 1000, this.maxRetryAfterMs)));
        attempt = -1;
        continue;
      }
      const data = parse(await textOf(res));
      if (!res.ok) {
        const detail = String(data?.errorMessage || data?.message || data?.error || `HTTP ${res.status}`).slice(0, 200);
        if (res.status === 403) throw new NinjaError('denied', `NinjaOne denied the request: ${detail}`);
        if (res.status === 404) throw new NinjaError('notFound', `NinjaOne: ${detail}`);
        throw new NinjaError('answer', `NinjaOne: ${detail}`);
      }
      return data;
    }
  }

  /** A list answer: an array, else the whole answer is refused (the shape changed). */
  async list(path) {
    const data = await this.request(path);
    if (!Array.isArray(data)) throw new NinjaError('answer', `NinjaOne answered no list for ${path.split('?')[0]}`);
    return data;
  }

  /** Every page of a list paged by the last id (`after`). */
  async pagesAfter(path, pageSize, maxPages = 200) {
    const out = [];
    let after = null;
    for (let page = 0; page < maxPages; page++) {
      const rows = await this.list(`${path}${path.includes('?') ? '&' : '?'}pageSize=${pageSize}${after ? `&after=${after}` : ''}`);
      out.push(...rows);
      const last = Number(rows.at(-1)?.id);
      if (rows.length < pageSize || !Number.isInteger(last) || last <= 0 || last === after) break;
      after = last;
    }
    return out;
  }

  /** The rows of a query of an organization's devices (`/v2/queries/…`, paged by the answer's cursor). */
  async query(path, organizationId, pageSize = 1000, maxPages = 200) {
    const out = [];
    let cursor = null;
    for (let page = 0; page < maxPages; page++) {
      const q = new URLSearchParams({ df: `org=${organizationId}`, pageSize: String(pageSize) });
      if (cursor) q.set('cursor', cursor);
      const data = await this.request(`${path}?${q}`);
      if (!data || !Array.isArray(data.results)) throw new NinjaError('answer', `NinjaOne answered no results for ${path}`);
      out.push(...data.results);
      const next = typeof data.cursor?.name === 'string' ? data.cursor.name : null;
      if (data.results.length < pageSize || !next || next === cursor) break;
      cursor = next;
    }
    return out;
  }

  /** The organizations of the instance, sorted by name. */
  async organizations() {
    const out = new Map();
    for (const o of await this.pagesAfter('/v2/organizations', 500)) {
      const id = positiveId(o?.id);
      if (id) out.set(id, { id, name: text(o.name, 200) || `#${id}` });
    }
    return [...out.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id);
  }

  async locations(organizationId) {
    return (await this.list(`/v2/organization/${organizationId}/locations`)).flatMap((l) => {
      const id = positiveId(l?.id);
      return id ? [{ id, name: text(l.name, 200) || `#${id}` }] : [];
    });
  }

  /** The raw rows of the detailed devices of an organization (devices.mjs checks them). */
  detailedDevices(organizationId) {
    return this.pagesAfter(`/v2/devices-detailed?df=${encodeURIComponent(`org=${organizationId}`)}`, 200);
  }

  /** The devices of an organization as the cards list them, sorted by name. */
  async organizationDevices(organizationId) {
    const rows = await this.pagesAfter(`/v2/organization/${organizationId}/devices`, 500, 10);
    return rows.flatMap((d) => {
      const id = positiveId(d?.id);
      if (!id) return [];
      return [{ id, name: text(d.displayName, 253) || text(d.systemName, 253) || text(d.dnsName, 253) || `#${id}`, nodeClass: text(d.nodeClass, 100), online: d.offline === false, lastContact: epochToIso(d.lastContact) }];
    }).sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id);
  }

  /** One device (live), or null when NinjaOne does not know it. */
  async device(id) {
    try {
      return await this.request(`/v2/device/${id}`);
    } catch (e) {
      if (e instanceof NinjaError && e.kind === 'notFound') return null;
      throw e;
    }
  }

  /* ----- ticketing, with a member's own token ----- */

  /** A ticket: its subject and organization (`clientId`), or null when NinjaOne does not know it. */
  async ticket(id) {
    let t;
    try {
      t = await this.request(`/v2/ticketing/ticket/${id}`);
    } catch (e) {
      if (e instanceof NinjaError && e.kind === 'notFound') return null;
      throw e;
    }
    return { id, subject: text(t?.subject, 500), organizationId: positiveId(t?.clientId) };
  }

  /** The technician whose e-mail address is `email` (exact, any case), or null. */
  async technicianByEmail(email) {
    const wanted = String(email ?? '').trim().toLowerCase();
    if (!wanted) return null;
    const q = new URLSearchParams({ userType: 'TECHNICIAN', pageSize: '50', searchCriteria: wanted.slice(0, 200) });
    for (const u of await this.list(`/v2/ticketing/app-user-contact?${q}`)) {
      if (!Number.isInteger(u?.id) || (u.userType && u.userType !== 'TECHNICIAN')) continue;
      if (String(u.email ?? '').trim().toLowerCase() !== wanted) continue;
      const name = [u.firstName, u.lastName].map((x) => text(x, 100)).filter(Boolean).join(' ');
      return { id: u.id, uid: typeof u.uid === 'string' ? u.uid : null, name: name || u.email };
    }
    return null;
  }

  /**
   * The log entries of a ticket with the seconds tracked on them. Some instances answer the untyped request with 500:
   * then the log is read per type (notes and the description carry time).
   */
  async logEntries(ticketId) {
    const read = async (type) => {
      const q = new URLSearchParams({ pageSize: '500' });
      if (type) q.set('type', type);
      return this.list(`/v2/ticketing/ticket/${ticketId}/log-entry?${q}`);
    };
    let rows;
    try {
      rows = await read();
    } catch (e) {
      if (!(e instanceof NinjaError) || e.kind !== 'answer') throw e;
      const byId = new Map();
      for (const type of ['COMMENT', 'DESCRIPTION']) for (const r of await read(type)) if (Number.isInteger(r?.id)) byId.set(r.id, r);
      rows = [...byId.values()];
    }
    return rows.flatMap((e) => {
      const createdAt = epochToIso(e?.createTime);
      if (!Number.isInteger(e?.id) || !createdAt) return [];
      return [{
        id: e.id, body: text(e.body, 10_000), createdAt, seconds: logEntrySeconds(e), startedAt: epochToIso(e.ticketTimeEntry?.startDate),
        authorId: Number.isInteger(e.appUserContactId) ? e.appUserContactId : null, authorUid: typeof e.appUserContactUid === 'string' ? e.appUserContactUid : null,
        authorType: typeof e.appUserContactType === 'string' ? e.appUserContactType : null,
      }];
    });
  }

  /**
   * Records time on a ticket: NinjaOne has no endpoint of its own for time entries; time is a private log entry with
   * `timeTracked`, which NinjaOne lists as the ticket's time. Without a note it carries nothing but the time.
   */
  async postTime(ticketId, { seconds, note }) {
    const comment = { public: false, timeTracked: seconds };
    if (note?.trim()) comment.body = note.trim().slice(0, 10_000);
    await this.request(`/v2/ticketing/ticket/${ticketId}/comment`, { method: 'POST', multipart: commentMultipart(comment) });
  }
}

/** The `comment` part of the comment endpoint: a plain form field with a JSON body, as NinjaOne's own clients send it. */
export function commentMultipart(comment, boundary = `----sxpninjaone${crypto.randomUUID().replace(/-/g, '')}`) {
  const body = [`--${boundary}`, 'Content-Disposition: form-data; name="comment"', 'Content-Type: application/json; charset=utf-8', '', JSON.stringify(comment), `--${boundary}--`, ''].join('\r\n');
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

const seconds = (v) => Math.max(0, Math.round(Number(v) || 0));
/** Seconds tracked with a log entry: its own `timeTracked`, else its billing time entry's (work hours plus off hours). */
export function logEntrySeconds(e) {
  const own = seconds(e?.timeTracked);
  if (own > 0) return own;
  const te = e?.ticketTimeEntry;
  if (!te) return 0;
  const total = seconds(te.timeTracked);
  return total > 0 ? total : seconds(te.inHours?.timeTracked) + seconds(te.offHours?.timeTracked);
}

/** Start and end of the time of a log entry: from its time entry's start when known, else ending when it was written. */
export function logEntryRange(e) {
  const ms = e.seconds * 1000;
  if (e.startedAt) return { start: e.startedAt, end: new Date(Date.parse(e.startedAt) + ms).toISOString() };
  return { start: new Date(Date.parse(e.createdAt) - ms).toISOString(), end: e.createdAt };
}

/** A ticket number as people write it (`1042`, `#1042`, `T-1042`, a link ending in the number), or null. */
export function parseTicketId(value) {
  const m = /(\d{1,9})\D*$/.exec(String(value ?? '').trim());
  const id = m ? Number(m[1]) : 0;
  return id > 0 ? id : null;
}

export function positiveId(v) {
  const n = typeof v === 'string' && /^\d{1,15}$/.test(v) ? Number(v) : v;
  return Number.isInteger(n) && n > 0 ? n : null;
}
export const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
/** Epoch seconds (NinjaOne answers fractions; milliseconds are recognised) as an ISO time, or null. */
export function epochToIso(v) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return null;
  return new Date(n > 1e12 ? n : n * 1000).toISOString();
}
