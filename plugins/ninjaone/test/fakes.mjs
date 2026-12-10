// A fake NinjaOne instance (eu) and a fake suite for the plugin's tests: no network. The data is made up.
import { signedHeaders } from '../../../sdk/sxp.mjs';

export const NOW = Date.UTC(2026, 11, 10, 8);
export const SECRET = 'plugin-secret-plugin-secret-plugin-secret-0';
export const SUITE = 'https://suite.example';
export const NINJA = 'https://eu.ninjarmm.com';
const json = (status, body, headers = {}) => new Response(body === undefined ? '' : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const epoch = (iso) => Date.parse(iso) / 1000;

/** NinjaOne with two organizations, devices, adapters, software, tickets with their logs and one technician. */
export function fakeNinja() {
  const state = {
    clientId: 'ninja-client', clientSecret: 'ninja-secret',
    organizations: [{ id: 17, name: 'Example Ltd' }, { id: 18, name: 'Demo Org' }],
    locations: { 17: [{ id: 3, name: 'Head office' }] },
    devices: {
      17: [
        {
          id: 101, organizationId: 17, locationId: 3, nodeClass: 'WINDOWS_SERVER', systemName: 'SRV01', dnsName: 'srv01.example.test', displayName: 'SRV01',
          ipAddresses: ['10.0.0.10, fe80::1'], macAddresses: ['00:11:22:33:44:55'], created: epoch('2025-01-02T00:00:00Z'), lastContact: epoch('2026-12-10T07:00:00Z'),
          os: { name: 'Windows Server 2022', buildNumber: '20348', architecture: '64-bit' },
          system: { manufacturer: 'Example Corp', model: 'Box 1', biosSerialNumber: 'SN-1', chassisType: 'RACK' }, memory: { capacity: 17179869184 },
          processors: [{ name: 'CPU X' }], volumes: [{ name: 'C:', capacity: 256e9, deviceType: 'Fixed Disk' }, { name: 'D:', capacity: 4e9, deviceType: 'CD-ROM' }],
        },
        { id: 102, organizationId: 17, nodeClass: 'VMWARE_VM_GUEST', parentDeviceId: 101, systemName: 'VM01', ipAddresses: [], macAddresses: [], lastContact: epoch('2026-12-10T06:00:00Z') },
        { id: 103, organizationId: 17, nodeClass: 'CLOUD_MONITOR_TARGET', displayName: 'https://example.test' },
        { id: 104, organizationId: 17, nodeClass: 'WINDOWS_WORKSTATION', systemName: 12 },
      ],
    },
    interfaces: { 17: [{ deviceId: 101, interfaceName: 'Ethernet', ipAddress: ['10.0.0.10', '127.0.0.1'], macAddress: ['00:11:22:33:44:55'] }] },
    software: { 17: [{ deviceId: 101, name: 'Editor', version: '1.2', publisher: 'Example Soft', installDate: '2026-01-05' }] },
    tickets: { 1042: { subject: 'Printer offline', clientId: 17 } },
    logs: {
      1042: [
        { id: 900, appUserContactId: 5, appUserContactUid: 'tech-5', appUserContactType: 'TECHNICIAN', type: 'COMMENT', body: 'Replaced the toner\nmore', createTime: epoch('2026-12-09T10:30:00Z'), timeTracked: 1800 },
        { id: 901, appUserContactId: 6, appUserContactUid: 'tech-6', appUserContactType: 'TECHNICIAN', type: 'COMMENT', body: 'Other person', createTime: epoch('2026-12-09T11:00:00Z'), timeTracked: 600 },
        { id: 902, appUserContactId: 5, appUserContactUid: 'tech-5', appUserContactType: 'TECHNICIAN', type: 'COMMENT', body: '', createTime: epoch('2026-12-09T12:00:00Z'), ticketTimeEntry: { inHours: { timeTracked: 300 }, offHours: { timeTracked: 60 } } },
        { id: 903, appUserContactId: 5, appUserContactUid: 'tech-5', appUserContactType: 'TECHNICIAN', type: 'COMMENT', body: 'no time', createTime: epoch('2026-12-09T12:30:00Z') },
      ],
    },
    technicians: [{ id: 5, uid: 'tech-5', firstName: 'Alex', lastName: 'Tech', email: 'alex@example.test', userType: 'TECHNICIAN' }],
    comments: [],
    requests: [],
    tokens: 0,
    refuse: false,
    rateLimit: 0,
  };
  const fetchFn = async (url, init = {}) => {
    const u = new URL(url);
    state.requests.push(`${init.method ?? 'GET'} ${u.pathname}${u.search}`);
    if (u.pathname === '/ws/oauth/token') {
      const p = new URLSearchParams(init.body);
      if (state.refuse || p.get('client_id') !== state.clientId || p.get('client_secret') !== state.clientSecret) return json(401, { error: 'invalid_client' });
      state.tokens++;
      if (p.get('grant_type') === 'client_credentials') return json(200, { access_token: 'app-token', expires_in: 3600 });
      if (p.get('grant_type') === 'authorization_code') {
        if (p.get('code') !== 'good-code' || !p.get('code_verifier')) return json(400, { error: 'invalid_grant' });
        return json(200, { access_token: 'member-token', refresh_token: 'member-refresh', expires_in: 3600 });
      }
      if (p.get('grant_type') === 'refresh_token') {
        if (p.get('refresh_token') !== 'member-refresh') return json(400, { error: 'invalid_grant' });
        return json(200, { access_token: 'member-token-2', expires_in: 3600 });
      }
      return json(400, { error: 'unsupported_grant_type' });
    }
    const auth = init.headers?.authorization ?? '';
    if (state.refuse || !['Bearer app-token', 'Bearer member-token', 'Bearer member-token-2'].includes(auth)) return json(401, { error: 'unauthorized' });
    if (state.rateLimit > 0) {
      state.rateLimit--;
      return json(429, { error: 'slow down' }, { 'retry-after': '0' });
    }
    const after = Number(u.searchParams.get('after') ?? 0);
    let m;
    if (u.pathname === '/v2/organizations') return json(200, state.organizations.filter((o) => o.id > after));
    if ((m = /^\/v2\/organization\/(\d+)\/locations$/.exec(u.pathname))) return json(200, state.locations[m[1]] ?? []);
    if ((m = /^\/v2\/organization\/(\d+)\/devices$/.exec(u.pathname))) {
      return json(200, (state.devices[m[1]] ?? []).map((d) => ({ id: d.id, organizationId: d.organizationId, displayName: d.displayName ?? d.systemName, nodeClass: d.nodeClass, offline: d.id !== 101, lastContact: d.lastContact })));
    }
    if (u.pathname === '/v2/devices-detailed') {
      const org = /org=(\d+)/.exec(u.searchParams.get('df') ?? '')?.[1];
      if (!state.devices[org] && !state.organizations.some((o) => String(o.id) === org)) return json(404, { errorMessage: 'no such organization' });
      return json(200, (state.devices[org] ?? []).filter((d) => d.id > after));
    }
    if ((m = /^\/v2\/device\/(\d+)$/.exec(u.pathname))) {
      const d = Object.values(state.devices).flat().find((x) => x.id === Number(m[1]));
      return d ? json(200, { ...d, offline: d.id !== 101 }) : json(404, { errorMessage: 'not found' });
    }
    if (u.pathname === '/v2/queries/network-interfaces' || u.pathname === '/v2/queries/software') {
      const org = /org=(\d+)/.exec(u.searchParams.get('df') ?? '')?.[1];
      const results = (u.pathname.endsWith('software') ? state.software : state.interfaces)[org] ?? [];
      return json(200, { cursor: null, results });
    }
    if ((m = /^\/v2\/ticketing\/ticket\/(\d+)$/.exec(u.pathname))) {
      const t = state.tickets[m[1]];
      return t ? json(200, { id: Number(m[1]), ...t }) : json(404, { errorMessage: 'not found' });
    }
    if ((m = /^\/v2\/ticketing\/ticket\/(\d+)\/log-entry$/.exec(u.pathname))) return json(200, state.logs[m[1]] ?? []);
    if ((m = /^\/v2\/ticketing\/ticket\/(\d+)\/comment$/.exec(u.pathname)) && init.method === 'POST') {
      const part = String(init.body).split('\r\n\r\n')[1].split('\r\n')[0];
      state.comments.push({ ticket: Number(m[1]), contentType: init.headers['content-type'], comment: JSON.parse(part) });
      return json(200, {});
    }
    if (u.pathname === '/v2/ticketing/app-user-contact') {
      const q = (u.searchParams.get('searchCriteria') ?? '').toLowerCase();
      return json(200, state.technicians.filter((x) => x.email.includes(q)));
    }
    return json(404, { errorMessage: `unknown ${u.pathname}` });
  };
  return { state, fetchFn };
}

/** The suite of workspace 12 as far as the plugin calls it. */
export function fakeSuite() {
  const state = {
    installation: 'inst-1',
    imports: [],
    entries: { 55: { id: 55, userId: 3, description: 'Fixed the printer', start: '2026-12-09T09:00:00.000Z', end: '2026-12-09T10:30:00.000Z', duration: 5400 } },
    created: [],
    projects: [{ id: 8, clientId: 7, archived: false }, { id: 9, clientId: 7, archived: true }],
    members: [{ userId: 3, email: 'Alex@example.test' }, { userId: 4, email: 'nobody@example.test' }],
    tickets: { 481: { id: 481, customerId: 7 }, 482: { id: 482, customerId: null } },
    hosts: [{ id: 1, externalId: '101', systemId: 44 }],
    requests: [],
  };
  const fetchFn = async (url, init = {}) => {
    const u = new URL(url);
    const auth = init.headers?.authorization ?? '';
    state.requests.push(`${init.method ?? 'GET'} ${u.pathname}${u.search} ${auth}`);
    if (u.pathname === '/api/sxp/v1/installation') return json(200, { installation: state.installation });
    const body = init.body ? JSON.parse(init.body) : undefined;
    let m;
    if (u.pathname === '/api/w/12/docs/hosts/import') {
      if (auth !== 'Bearer sxp_token') return json(403, { error: 'only the installation' });
      state.imports.push(body);
      return json(200, { results: body.hosts.map((h, i) => ({ externalId: h.externalId, state: i === 0 ? 'created' : 'inbox' })), rejected: [] });
    }
    if (u.pathname === '/api/w/12/docs/hosts') return json(200, state.hosts.filter((h) => String(h.systemId) === u.searchParams.get('systemId')));
    if (u.pathname === '/api/w/12/members') return json(200, state.members);
    if ((m = /^\/api\/w\/12\/tickets\/tickets\/(\d+)$/.exec(u.pathname))) return state.tickets[m[1]] ? json(200, state.tickets[m[1]]) : json(404, { error: 'Ticket not found' });
    if (u.pathname === '/api/w/12/time/projects') return json(200, state.projects);
    if ((m = /^\/api\/w\/12\/time\/time-entries\/(\d+)$/.exec(u.pathname))) {
      if (!auth.startsWith('Bearer sxm_')) return json(403, { error: 'a member token' });
      return state.entries[m[1]] ? json(200, state.entries[m[1]]) : json(404, { error: 'Time entry not found' });
    }
    if (u.pathname === '/api/w/12/time/time-entries' && init.method === 'POST') {
      if (!auth.startsWith('Bearer sxm_')) return json(403, { error: 'a member token' });
      if (body.description.includes('FAIL')) return json(400, { error: 'refused' });
      const entry = { id: 100 + state.created.length, ...body };
      state.created.push(entry);
      return json(201, entry);
    }
    return json(404, { error: `unknown ${u.pathname}` });
  };
  return { state, fetchFn };
}

/** One fetch for both: by host. */
export const both = (ninja, suite) => (url, init) => (String(url).startsWith(SUITE) ? suite.fetchFn(url, init) : ninja.fetchFn(url, init));

let n = 0;
/** Sends a signed message of the suite to a handler; answers `{ status, body }` with the body parsed. */
export async function send(handler, type, data, { installation = 'inst-1', now = NOW } = {}) {
  const id = `d-${++n}`;
  const body = JSON.stringify({ sxp: 1, type, id, installation, item: { id: 'integrations.ninjaone', version: '2.0.0' }, workspace: { id: '12', name: 'Main' }, sentAt: '', data });
  const res = await handler({ headers: signedHeaders({ secret: SECRET, installation, delivery: id, body, now }), body: Buffer.from(body) });
  return { status: res.status, body: res.body ? JSON.parse(res.body) : null };
}

export const SETTINGS = {
  instance: 'eu', clientId: 'ninja-client', clientSecret: 'ninja-secret', organizations: { 17: '7' }, recordMode: 'create', importSoftware: true, postDescription: false,
};
export const install = (handler, settings = SETTINGS, opts) => send(handler, 'install', { apiBase: SUITE, secret: SECRET, token: 'sxp_token', scopes: ['customers:read', 'tickets:read', 'time:write', 'docs:write', 'members:read'], settings, lang: 'en' }, opts);
