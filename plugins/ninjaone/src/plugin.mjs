// The NinjaOne plugin (Business Suite docs/PLAN.md §10.7): one process serves every installation. It imports the
// devices of the mapped organizations into the IT documentation (`POST /docs/hosts/import`), shows NinjaOne's devices
// on customers, tickets and records, and lets each member post time to NinjaOne tickets and import their time from
// them with their own NinjaOne sign-in (a member token of the action writes the entries as the member).
import crypto from 'node:crypto';
import { createHandler, nodeListener, suiteApi } from '../../../sdk/sxp.mjs';
import { NinjaClient, NinjaError, appTokens, epochToIso, logEntryRange, memberTokens, organizationUrl, parseTicketId, positiveId, ticketUrl, tokenRequest, MEMBER_SCOPES, INSTANCES, instanceUrl } from './ninja.mjs';
import { cardsByDevice, deviceHost, isMachine, parseDevice, softwareByDevice } from './devices.mjs';
import { duration, textsOf } from './texts.mjs';

export const RECORD_MODES = ['inbox', 'update', 'create'];
/** The most postings a move hands over (the suite sends at most 2,000). */
export const MAX_MOVED_POSTINGS = 5000;

const DIGITS = /^\d{1,15}$/;
const isCount = (v, min) => Number.isSafeInteger(v) && v >= min;

/**
 * The postings of the suite's built-in integration in `data.import` of `install`: `postings` as rows
 * `[entry id, user id, ticket id, seconds, log entry id | null, 'posted' | 'imported', posted at]`; a row that does not
 * fit is left out.
 */
export function movedPostings(data) {
  const rows = data && typeof data === 'object' && Array.isArray(data.postings) ? data.postings.slice(0, MAX_MOVED_POSTINGS) : [];
  const out = [];
  for (const r of rows) {
    if (!Array.isArray(r) || r.length !== 7) continue;
    const [entryId, userId, ticketId, seconds, logEntryId, origin, postedAt] = r;
    if (!DIGITS.test(String(entryId)) || !DIGITS.test(String(userId)) || !isCount(ticketId, 1) || !isCount(seconds, 0)) continue;
    if (logEntryId !== null && !isCount(logEntryId, 1)) continue;
    if (origin !== 'posted' && origin !== 'imported') continue;
    if (typeof postedAt !== 'string' || Number.isNaN(Date.parse(postedAt)) || postedAt.length > 40) continue;
    out.push({ entryId: String(entryId), userId: String(userId), ticketId, seconds, logEntryId, origin, postedAt });
  }
  return out;
}

/** The suite takes at most 500 hosts per import. */
const CHUNK = 500;
const DAY_MS = 24 * 3600_000;
/** After a failed run the next try waits 30 minutes, doubled with every failure in a row, at most a day. */
const retryAfterMs = (failures) => Math.min(DAY_MS, 30 * 60_000 * 2 ** Math.max(0, failures - 1));
const SIGN_IN_MS = 10 * 60_000;
/** A note the suite posted appears in the ticket's log shortly after the posting. */
const POSTING_MATCH_MS = 10 * 60_000;
const MAX_CARD_ROWS = 50;
const MAX_CARD_ORGANIZATIONS = 3;

const firstLine = (text) => text.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';
const reasonOf = (e) => String(e?.message ?? e).slice(0, 300);

/** The installation's NinjaOne app from its settings, or null while it is not set up. */
export function appOf(settings) {
  const s = settings ?? {};
  if (!INSTANCES.includes(s.instance) || typeof s.clientId !== 'string' || !s.clientId || typeof s.clientSecret !== 'string' || !s.clientSecret) return null;
  return { instance: s.instance, clientId: s.clientId, clientSecret: s.clientSecret };
}

/** The mapping `{ organizationId: customerId }` as pairs of positive ids. */
export function mappingOf(settings) {
  const raw = settings?.organizations;
  if (!raw || typeof raw !== 'object') return [];
  return Object.entries(raw).flatMap(([org, customer]) => {
    const o = positiveId(org);
    const c = positiveId(customer);
    return o && c ? [{ organizationId: o, customerId: c }] : [];
  });
}

/**
 * Creates the plugin. `store` is `openStore(…)`; `fetchFn` reaches NinjaOne and the suite (tests fake both);
 * `publicUrl` is where members' browsers reach the plugin (the NinjaOne sign-in returns to `<publicUrl>/oauth/callback`);
 * `timeZone` formats the times on cards.
 */
export function ninjaPlugin({ store, fetchFn = fetch, publicUrl = '', now = () => new Date(), timeZone = 'UTC', ninja = {}, log = () => {}, onRun }) {
  const ninjaOpts = { fetchFn, ...ninja };
  /** The app tokens per installation, renewed when the credentials change. */
  const tokenCache = new Map();
  const appClient = (inst) => {
    const app = appOf(inst.settings);
    if (!app) throw new NinjaError('config', 'not set up');
    const key = `${app.instance}|${app.clientId}|${crypto.createHash('sha256').update(app.clientSecret).digest('hex')}`;
    let cached = tokenCache.get(inst.id);
    if (!cached || cached.key !== key) {
      cached = { key, tokens: appTokens(app, ninjaOpts) };
      tokenCache.set(inst.id, cached);
    }
    return new NinjaClient({ instance: app.instance, tokens: cached.tokens, ...ninjaOpts });
  };
  const memberClient = (inst, member) => {
    const app = appOf(inst.settings);
    if (!app) throw new NinjaError('config', 'not set up');
    const tokens = memberTokens(app, member, { ...ninjaOpts, onRenewed: (next) => store.saveMember(inst.id, member.userId, next) });
    return new NinjaClient({ instance: app.instance, tokens, ...ninjaOpts });
  };
  const api = (inst, method, path, body, token) => suiteApi(token ? { ...inst, token } : inst, method, `/api/w/${inst.workspace.id}${path}`, body, fetchFn);
  const when = (iso, lang) => (iso ? new Intl.DateTimeFormat(lang === 'de' ? 'de-AT' : 'en-GB', { dateStyle: 'short', timeStyle: 'short', timeZone }).format(new Date(iso)) : '');

  /* ------------------------------------------------------------------ the device import */

  /** Reads the mapped organizations and sends their devices to the suite. Answers what the run did. */
  async function importDevices(inst) {
    const app = appOf(inst.settings);
    if (!app) throw new NinjaError('config', 'The NinjaOne connection is not set up');
    const client = appClient(inst);
    const recordMode = RECORD_MODES.includes(inst.settings.recordMode) ? inst.settings.recordMode : 'inbox';
    const result = { organizations: 0, devices: 0, rejected: 0, created: 0, updated: 0, inbox: 0, problems: [] };
    for (const { organizationId, customerId } of mappingOf(inst.settings)) {
      let rows;
      try {
        rows = await client.detailedDevices(organizationId);
      } catch (e) {
        // an organization deleted in NinjaOne ends nothing but itself; the app refused or the limit ends the run
        if (e instanceof NinjaError && (e.kind === 'notFound' || e.kind === 'denied')) {
          result.problems.push(`#${organizationId}: ${reasonOf(e)}`);
          continue;
        }
        throw e;
      }
      const locations = new Map((await client.locations(organizationId)).map((l) => [l.id, l.name]));
      const cards = cardsByDevice(await client.query('/v2/queries/network-interfaces', organizationId));
      const software = inst.settings.importSoftware === true ? softwareByDevice(await client.query('/v2/queries/software', organizationId)) : null;
      const hosts = [];
      for (const raw of rows) {
        const parsed = parseDevice(raw);
        if (parsed.problem) {
          result.rejected++;
          if (result.problems.length < 5) result.problems.push(`#${String(raw?.id ?? '?').slice(0, 20)}: ${parsed.problem}`);
          continue;
        }
        const d = parsed.device;
        if (!isMachine(d.nodeClass)) continue;
        hosts.push({ parent: !!d.parentDeviceId, id: d.id, host: deviceHost(d, {
          instance: app.instance, cards: cards.get(d.id), software: software ? software.get(d.id) ?? [] : undefined, site: locations.get(d.locationId), now: now(),
        }) });
      }
      // parents before their guests (the suite links a guest to the system it runs on)
      hosts.sort((a, b) => Number(a.parent) - Number(b.parent) || a.id - b.id);
      result.organizations++;
      result.devices += hosts.length;
      for (let i = 0; i < hosts.length; i += CHUNK) {
        const chunk = hosts.slice(i, i + CHUNK).map((h) => h.host);
        const answer = await api(inst, 'POST', '/docs/hosts/import', { customerId, recordMode, hosts: chunk });
        for (const r of answer?.results ?? []) {
          if (r.state === 'created') result.created++;
          else if (r.state === 'updated') result.updated++;
          else if (r.state === 'inbox') result.inbox++;
        }
        for (const r of answer?.rejected ?? []) {
          result.rejected++;
          if (result.problems.length < 5) result.problems.push(`#${r.externalId ?? '?'}: ${String(r.problem).slice(0, 200)}`);
        }
      }
    }
    return result;
  }

  /** One run of a claimed installation: its result or its error is kept for the status card. */
  async function runClaimed(id) {
    const inst = store.get(id);
    if (!inst) return null;
    try {
      const result = await importDevices(inst);
      store.finishRun(id, now(), { result });
      return result;
    } catch (e) {
      store.finishRun(id, now(), { error: reasonOf(e) });
      log(`run of ${id} failed: ${reasonOf(e)}`);
      return null;
    }
  }

  /** The scheduler's pass: every installation whose run is due (a day after the last, sooner after a failure). */
  async function tick() {
    let runs = 0;
    for (const id of store.installations()) {
      const inst = store.get(id);
      if (!inst || !appOf(inst.settings) || !mappingOf(inst.settings).length) continue;
      const failures = store.failures(id);
      if (!store.claimRun(id, now(), { everyMs: failures ? retryAfterMs(failures) : DAY_MS })) continue;
      await runClaimed(id);
      runs++;
    }
    return runs;
  }

  /* ------------------------------------------------------------------ the members' sign-in */

  /** Starts a member's sign-in: a single-use state with a PKCE verifier; answers NinjaOne's authorize address. */
  async function startSignIn(inst, user) {
    const app = appOf(inst.settings);
    if (!app) throw new NinjaError('config', 'not set up');
    const members = await api(inst, 'GET', '/members');
    const email = (Array.isArray(members) ? members : []).find((m) => String(m.userId) === String(user.id))?.email ?? '';
    const state = crypto.randomBytes(32).toString('base64url');
    const verifier = crypto.randomBytes(48).toString('base64url');
    store.saveSignIn(state, { installation: inst.id, userId: user.id, email, verifier, expiresAt: new Date(now().getTime() + SIGN_IN_MS).toISOString() });
    const q = new URLSearchParams({
      response_type: 'code', client_id: app.clientId, redirect_uri: `${publicUrl}/oauth/callback`, scope: MEMBER_SCOPES.join(' '), state,
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    });
    return `${instanceUrl(app.instance)}/ws/oauth/authorize?${q}`;
  }

  /** The end of a sign-in (`GET /oauth/callback`): the member's tokens kept, their technician found by e-mail address. */
  async function finishSignIn(query) {
    const lang = 'en';
    const signIn = query.state ? store.takeSignIn(query.state, now()) : null;
    const inst = signIn ? store.get(signIn.installation) : null;
    const app = inst ? appOf(inst.settings) : null;
    if (!signIn || !inst || !app || typeof query.code !== 'string' || !query.code) return { status: 400, key: 'pageExpired', lang };
    let tokens;
    try {
      tokens = await tokenRequest({ ...app, ...ninjaOpts, now: () => now().getTime() }, {
        grant_type: 'authorization_code', code: query.code, redirect_uri: `${publicUrl}/oauth/callback`, code_verifier: signIn.verifier,
      });
    } catch (e) {
      return { status: 400, key: 'pageRefused', params: { reason: reasonOf(e) }, lang };
    }
    const client = new NinjaClient({ instance: app.instance, tokens: memberTokens(app, tokens, ninjaOpts), ...ninjaOpts });
    const technician = await client.technicianByEmail(signIn.email).catch(() => null);
    store.saveMember(inst.id, signIn.userId, tokens, technician ?? null);
    return { status: 200, key: technician ? 'pageConnected' : 'pageConnectedNoTechnician', lang };
  }

  /* ------------------------------------------------------------------ the actions */

  /** A NinjaOne error as the answer of an action; a refused sign-in of a member forgets it. */
  function failure(e, t, inst, user) {
    if (e instanceof NinjaError && e.kind === 'refused' && user) {
      store.removeMember(inst.id, user.id);
      return { message: t('signInAgain'), tone: 'warn' };
    }
    if (e instanceof NinjaError && e.kind === 'config') return { message: t('notSetUp'), tone: 'warn' };
    return { message: t('failed', { reason: reasonOf(e) }), tone: 'bad' };
  }

  async function postTime(inst, msg, t) {
    const { user, entity, input, memberToken } = msg.data;
    const member = store.member(inst.id, user.id);
    if (!member) return { message: t('connectFirst'), tone: 'warn' };
    const ticketId = parseTicketId(input?.ticket);
    if (!ticketId) return { message: t('ticketNumber'), tone: 'warn' };
    const known = store.posting(inst.id, entity.id);
    if (known) return { message: t(known.origin === 'imported' ? 'importedFrom' : 'alreadyPosted', { ticket: known.ticket_id }), tone: 'warn' };
    const entry = await api(inst, 'GET', `/time/time-entries/${encodeURIComponent(entity.id)}`, undefined, memberToken);
    if (String(entry.userId) !== String(user.id)) return { message: t('onlyOwnTime'), tone: 'warn' };
    if (!entry.end) return { message: t('stopTimer'), tone: 'warn' };
    const seconds = Math.round(Number(entry.duration) || (Date.parse(entry.end) - Date.parse(entry.start)) / 1000);
    if (!(seconds >= 1)) return { message: t('noDuration'), tone: 'warn' };
    const client = memberClient(inst, member);
    if (!(await client.ticket(ticketId))) return { message: t('ticketUnknown', { ticket: ticketId }), tone: 'warn' };
    // reserved first, so two presses never post the same time twice
    if (!store.reservePosting(inst.id, { entryId: entity.id, userId: user.id, ticketId, seconds })) return { message: t('alreadyPosted', { ticket: ticketId }), tone: 'warn' };
    try {
      await client.postTime(ticketId, { seconds, note: inst.settings.postDescription === true ? entry.description : null });
    } catch (e) {
      store.releasePosting(inst.id, entity.id);
      throw e;
    }
    store.postingDone(inst.id, entity.id, now().toISOString());
    return { message: t('posted', { duration: duration(seconds), ticket: ticketId }), tone: 'good', refresh: true };
  }

  /** Links the notes the suite posted to their log entries (the comment answer has no id), so they are never imported. */
  function claimPostedNotes(inst, userId, ticketId, own, known) {
    for (const p of store.openPostings(inst.id, userId, ticketId)) {
      const postedAt = Date.parse(p.posted_at);
      const match = own
        .filter((e) => !known.has(e.id) && e.seconds === p.seconds && Date.parse(e.createdAt) >= postedAt - POSTING_MATCH_MS)
        .sort((a, b) => Math.abs(Date.parse(a.createdAt) - postedAt) - Math.abs(Date.parse(b.createdAt) - postedAt))[0];
      if (!match) continue;
      store.linkPosting(inst.id, p.entry_id, match.id);
      known.add(match.id);
    }
  }

  /** The project an imported entry gets: the only open project of the customer the ticket's organization is mapped to. */
  async function projectFor(inst, organizationId, memberToken) {
    const customerId = mappingOf(inst.settings).find((m) => m.organizationId === organizationId)?.customerId;
    if (!customerId) return null;
    const projects = await api(inst, 'GET', '/time/projects', undefined, memberToken).catch(() => []);
    const open = (Array.isArray(projects) ? projects : []).filter((p) => Number(p.clientId) === customerId && !p.archived);
    return open.length === 1 ? open[0].id : null;
  }

  async function importTime(inst, msg, t) {
    const { user, input, memberToken } = msg.data;
    const member = store.member(inst.id, user.id);
    if (!member) return { message: t('connectFirst'), tone: 'warn' };
    if (!member.technicianId && !member.technicianUid) return { message: t('noTechnician'), tone: 'warn' };
    const ticketId = parseTicketId(input?.ticket);
    if (!ticketId) return { message: t('ticketNumber'), tone: 'warn' };
    const client = memberClient(inst, member);
    const ticket = await client.ticket(ticketId);
    if (!ticket) return { message: t('ticketUnknown', { ticket: ticketId }), tone: 'warn' };
    const isOwn = (e) => (member.technicianUid && e.authorUid ? e.authorUid === member.technicianUid
      : member.technicianId !== null && e.authorId === member.technicianId && (!e.authorType || e.authorType === 'TECHNICIAN'));
    const own = (await client.logEntries(ticketId)).filter((e) => e.seconds > 0 && isOwn(e));
    const known = store.knownLogEntries(inst.id);
    claimPostedNotes(inst, user.id, ticketId, own, known);
    const open = own.filter((e) => !known.has(e.id)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    if (!open.length) return { message: t('importedNone', { ticket: ticketId }), tone: 'neutral' };
    const projectId = await projectFor(inst, ticket.organizationId, memberToken);
    let imported = 0;
    const failed = [];
    for (const e of open) {
      if (!store.reserveImport(inst.id, e.id)) continue;
      try {
        const description = `${(firstLine(e.body) || ticket.subject || `Ticket #${ticketId}`).slice(0, 2900)} (NinjaOne #${ticketId})`;
        const created = await api(inst, 'POST', '/time/time-entries', { description, projectId, ...logEntryRange(e) }, memberToken);
        store.importDone(inst.id, e.id, created.id, { userId: user.id, ticketId, seconds: e.seconds, at: e.createdAt });
        imported++;
      } catch (err) {
        store.releaseImport(inst.id, e.id);
        failed.push(reasonOf(err));
      }
    }
    const message = [t('imported', { count: imported, ticket: ticketId }), ...(failed.length ? [t('importFailed', { count: failed.length, reason: failed[0] })] : [])].join(' ');
    return { message: message.slice(0, 500), tone: failed.length ? 'warn' : 'good', refresh: imported > 0 };
  }

  async function onAction(msg) {
    const inst = store.get(msg.installation);
    const t = textsOf(msg.data.user?.lang);
    try {
      switch (msg.data.action) {
        case 'sync': {
          if (!appOf(inst.settings)) return { message: t('notSetUp'), tone: 'warn' };
          if (!store.claimRun(inst.id, now(), { force: true })) return { message: t('syncRunning'), tone: 'neutral' };
          // the suite waits ten seconds for an answer: the run goes on after it
          const run = runClaimed(inst.id);
          onRun?.(run);
          return { message: t('syncStarted'), tone: 'good' };
        }
        case 'connect':
          if (!publicUrl) return { message: t('noPublicUrl'), tone: 'bad' };
          if (!appOf(inst.settings)) return { message: t('notSetUp'), tone: 'warn' };
          return { message: t('signInOpened'), tone: 'neutral', open: await startSignIn(inst, msg.data.user) };
        case 'disconnect':
          store.removeMember(inst.id, msg.data.user.id);
          return { message: t('disconnected'), tone: 'good', refresh: true };
        case 'postTime':
          return await postTime(inst, msg, t);
        case 'importTime':
          return await importTime(inst, msg, t);
        default:
          return { message: 'Unknown action', tone: 'bad' };
      }
    } catch (e) {
      return failure(e, t, inst, msg.data.user);
    }
  }

  /* ------------------------------------------------------------------ the cards */

  function statusCard(inst, user, t) {
    const member = store.member(inst.id, user.id);
    const r = inst.lastResult;
    const facts = [
      { label: t('lastSync'), value: inst.runStartedAt ? t('running') : inst.lastRunAt ? when(inst.lastRunAt, user.lang) : t('never') },
      { label: t('organizations'), value: String(mappingOf(inst.settings).length) },
      ...(r && !inst.lastError ? [
        { label: t('devices'), value: String(r.devices) }, { label: t('created'), value: String(r.created) }, { label: t('updated'), value: String(r.updated) },
        { label: t('inbox'), value: String(r.inbox) }, ...(r.rejected ? [{ label: t('rejected'), value: String(r.rejected) }] : []),
      ] : []),
      { label: t('account'), value: member ? (member.technicianName ? t('connectedAs', { name: member.technicianName }) : t('connectedNoTechnician')) : t('notConnected') },
    ];
    return {
      ttl: 30,
      blocks: [
        { type: 'facts', items: facts },
        ...(inst.lastError ? [{ type: 'badge', text: t('lastError'), tone: 'bad' }, { type: 'text', text: inst.lastError.slice(0, 500) }] : []),
        ...(r?.problems?.length && !inst.lastError ? [{ type: 'text', text: r.problems.join('\n').slice(0, 500) }] : []),
        { type: 'button', text: t('syncNow'), action: 'sync' },
        { type: 'button', text: t('connect'), action: 'connect' },
      ],
    };
  }

  /** The devices of the organizations mapped to a customer, live. */
  async function devicesCard(inst, customerId, user, t) {
    const app = appOf(inst.settings);
    if (!app) return { ttl: 60, blocks: [{ type: 'text', text: t('notSetUp') }] };
    const orgs = mappingOf(inst.settings).filter((m) => m.customerId === customerId).slice(0, MAX_CARD_ORGANIZATIONS);
    if (!orgs.length) return { ttl: 300, blocks: [{ type: 'text', text: t('noOrganization') }] };
    const client = appClient(inst);
    const blocks = [];
    for (const { organizationId } of orgs) {
      const devices = await client.organizationDevices(organizationId);
      const online = devices.filter((d) => d.online).length;
      blocks.push(
        { type: 'facts', items: [{ label: t('onlineCount'), value: String(online) }, { label: t('offlineCount'), value: String(devices.length - online) }] },
        { type: 'table', columns: [t('name'), t('status'), t('lastContact')], rows: devices.slice(0, MAX_CARD_ROWS).map((d) => [d.name, d.online ? t('online') : t('offline'), when(d.lastContact, user.lang)]) },
        ...(devices.length > MAX_CARD_ROWS ? [{ type: 'text', text: t('more', { count: devices.length - MAX_CARD_ROWS }) }] : []),
        { type: 'link', text: t('openOrganization'), url: organizationUrl(app.instance, organizationId) },
      );
    }
    return { ttl: 300, blocks };
  }

  /** The NinjaOne device a record of the IT documentation is linked to, live. */
  async function deviceCard(inst, entity, user, t) {
    const app = appOf(inst.settings);
    if (!app) return { ttl: 60, blocks: [{ type: 'text', text: t('notSetUp') }] };
    const [kind, id] = String(entity.id).split(':');
    const systemId = kind === 'system' ? positiveId(id) : null;
    const hosts = systemId ? await api(inst, 'GET', `/docs/hosts?systemId=${systemId}`) : [];
    const deviceId = positiveId((Array.isArray(hosts) ? hosts : [])[0]?.externalId);
    if (!deviceId) return { ttl: 300, blocks: [{ type: 'text', text: t('notLinked') }] };
    const d = await appClient(inst).device(deviceId);
    if (!d) return { ttl: 300, blocks: [{ type: 'text', text: t('deviceGone') }] };
    const name = String(d.displayName || d.systemName || d.dnsName || `#${deviceId}`).slice(0, 500);
    const lastContact = when(epochToIso(d.lastContact), user.lang);
    return {
      ttl: 120,
      blocks: [
        { type: 'heading', text: name },
        { type: 'badge', text: d.offline === false ? t('online') : t('offline'), tone: d.offline === false ? 'good' : 'warn' },
        { type: 'facts', items: [
          ...(lastContact ? [{ label: t('lastContact'), value: lastContact }] : []),
          ...(d.os?.name ? [{ label: t('os'), value: String(d.os.name).slice(0, 500) }] : []),
          ...(d.nodeClass ? [{ label: t('deviceClass'), value: String(d.nodeClass).slice(0, 500) }] : []),
        ] },
        { type: 'link', text: t('openDevice'), url: `${instanceUrl(app.instance)}/#/deviceDashboard/${deviceId}/overview` },
      ],
    };
  }

  function entryCard(inst, entity, user, t) {
    const p = store.posting(inst.id, entity.id);
    if (!p || (p.origin === 'posted' && !p.posted_at)) {
      // the button that posts is the action of this placement; a member without a sign-in is offered one
      const connect = store.member(inst.id, user.id) ? [] : [{ type: 'text', text: t('connectFirst') }];
      return { ttl: 30, blocks: [{ type: 'text', text: t('entryNone') }, ...connect] };
    }
    const app = appOf(inst.settings);
    return {
      ttl: 60,
      blocks: [
        { type: 'facts', items: [
          { label: p.origin === 'imported' ? t('entryImported') : t('entryPosted'), value: `#${p.ticket_id}` },
          { label: t('time'), value: duration(p.seconds) },
          ...(p.posted_at ? [{ label: t('postedAt'), value: when(p.posted_at, user.lang) }] : []),
        ] },
        ...(app ? [{ type: 'link', text: t('openTicket', { ticket: p.ticket_id }), url: ticketUrl(app.instance, p.ticket_id) }] : []),
      ],
    };
  }

  async function onCard(msg) {
    const inst = store.get(msg.installation);
    const user = msg.data.user ?? {};
    const t = textsOf(user.lang);
    try {
      switch (msg.data.card) {
        case 'status':
          return statusCard(inst, user, t);
        case 'customerDevices':
          return await devicesCard(inst, positiveId(msg.data.entity?.id), user, t);
        case 'ticketDevices': {
          const ticket = await api(inst, 'GET', `/tickets/tickets/${encodeURIComponent(msg.data.entity?.id)}`);
          const customerId = positiveId(ticket?.customerId);
          return customerId ? await devicesCard(inst, customerId, user, t) : { ttl: 300, blocks: [{ type: 'text', text: t('noCustomer') }] };
        }
        case 'device':
          return await deviceCard(inst, msg.data.entity ?? {}, user, t);
        case 'entry':
          return entryCard(inst, msg.data.entity ?? {}, user, t);
        default:
          return { blocks: [] };
      }
    } catch (e) {
      // a card that fails says why, briefly; the suite shows it again after a minute
      return { ttl: 60, blocks: [{ type: 'badge', text: t('failed', { reason: reasonOf(e) }).slice(0, 500), tone: 'bad' }] };
    }
  }

  /* ------------------------------------------------------------------ the lifecycle */

  /** Install and configure: the token proves the suite issued it; the NinjaOne app, when entered, must give a token. */
  async function checkSetup(msg) {
    const inst = store.get(msg.installation);
    if (msg.type === 'install') {
      const me = await suiteApi(inst, 'GET', '/api/sxp/v1/installation', undefined, fetchFn);
      if (me?.installation !== msg.installation) throw new Error('the token belongs to another installation');
      // a move from the suite's built-in integration hands over the time it posted (PROTOCOL.md §4.1 `import`)
      const moved = movedPostings(msg.data?.import);
      if (moved.length) log(`installation ${inst.id}: took over ${store.adoptPostings(inst.id, moved)} postings of the built-in integration`);
    }
    if (appOf(inst.settings)) {
      tokenCache.delete(inst.id);
      await appClient(inst).tokens.get(true);
    }
  }

  const handler = createHandler({
    store,
    now: () => now().getTime(),
    onInstall: checkSetup,
    onConfigure: checkSetup,
    onUninstall: (msg) => void tokenCache.delete(msg.installation),
    onOptions: async (msg) => {
      if (msg.data.setting !== 'organizations') return { items: [] };
      const orgs = await appClient(store.get(msg.installation)).organizations();
      return { items: orgs.slice(0, 2000).map((o) => ({ value: String(o.id), label: o.name.slice(0, 200) || `#${o.id}` })) };
    },
    onAction,
    onCard,
  });

  /** The HTTP server: `POST /sxp` (and `/`) the protocol, `GET /oauth/callback` the members' sign-in, `GET /health`. */
  const sxp = nodeListener(handler);
  async function listener(req, res) {
    const url = new URL(req.url ?? '/', 'http://plugin');
    if (req.method === 'POST' && (url.pathname === '/sxp' || url.pathname === '/')) return sxp(req, res);
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
      return;
    }
    if (req.method === 'GET' && url.pathname === '/oauth/callback') {
      let page;
      try {
        page = await finishSignIn(Object.fromEntries(url.searchParams));
      } catch (e) {
        page = { status: 502, key: 'pageRefused', params: { reason: reasonOf(e) }, lang: 'en' };
      }
      res.writeHead(page.status, {
        'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'", 'x-frame-options': 'DENY',
      }).end(htmlPage(page));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
  }

  return { handler, listener, tick, importDevices, runClaimed, finishSignIn, store };
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** The page the browser shows at the end of a sign-in, in English and German (the browser's language is unknown). */
export function htmlPage({ key, params = {} }) {
  const en = textsOf('en')(key, params);
  const de = textsOf('de')(key, params);
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>NinjaOne</title>
<style>body{font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem;line-height:1.5}p+p{color:#555}</style></head>
<body><h1>NinjaOne</h1><p>${escapeHtml(en)}</p><p lang="de">${escapeHtml(de)}</p></body></html>`;
}
