// NinjaOne's devices as hosts of the suite's import (`POST /docs/hosts/import`, the agents' host schema plus
// `externalUrl`, `deviceClass`, `parentExternalId`, `firstSeenAt`, `site`). Every field is checked and bounded here,
// so a device that does not fit is rejected alone with its first problem and never reaches the suite as blanks.
import { deviceUrl, epochToIso, positiveId, text } from './ninja.mjs';

/** Classes that are no machine (a monitored URL, an SLA probe, the network monitoring's own agent): never a host. */
export const SKIPPED_CLASSES = new Set(['CLOUD_MONITOR_TARGET', 'NMS_IPSLA', 'NMS_NETWORK_MANAGEMENT_AGENT']);
export const isMachine = (nodeClass) => !SKIPPED_CLASSES.has(String(nodeClass ?? '').trim().toUpperCase());

const DISK_TYPES_LEFT_OUT = /network|removable|cd-?rom|dvd|optical|floppy/i;
const LOOPBACK = /^(127\.|::1$)/;
const MAX_SOFTWARE = 2000;
const MAX_CARDS = 32;

/**
 * A list of addresses as NinjaOne answers it: an entry may hold several (separated by commas, semicolons, pipes or
 * blanks); parts longer than 64 characters cannot be an address and are left out; at most 64 are kept.
 */
export function addressList(v) {
  const out = [];
  for (const entry of Array.isArray(v) ? v : []) {
    if (typeof entry !== 'string') continue;
    for (const part of entry.slice(0, 2000).split(/[\s,;|]+/)) if (part && part.length <= 64 && !out.includes(part)) out.push(part);
  }
  return out.slice(0, 64);
}

class Bad extends Error {}
const optText = (v, max, path) => {
  if (v === null || v === undefined) return '';
  if (typeof v !== 'string') throw new Bad(`${path}: not a text`);
  if (v.length > max) throw new Bad(`${path}: longer than ${max}`);
  return v.trim();
};
const optNumber = (v, path) => {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new Bad(`${path}: not a number`);
  return v;
};
const optObject = (v, path) => {
  if (v === null || v === undefined) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new Bad(`${path}: not an object`);
  return v;
};
const optList = (v, max, path) => {
  if (v === null || v === undefined) return [];
  if (!Array.isArray(v) || v.length > max) throw new Bad(`${path}: not a list of at most ${max}`);
  return v;
};

/** A device of `GET /v2/devices-detailed` checked: `{ device }` or `{ problem }`. */
export function parseDevice(raw) {
  try {
    if (!raw || typeof raw !== 'object') throw new Bad('device: not an object');
    const id = positiveId(raw.id);
    if (!id) throw new Bad('id: missing');
    const nodeClass = optText(raw.nodeClass, 100, 'nodeClass');
    if (!nodeClass) throw new Bad('nodeClass: missing');
    const os = optObject(raw.os, 'os');
    const system = optObject(raw.system, 'system');
    const memory = optObject(raw.memory, 'memory');
    return {
      device: {
        id,
        organizationId: positiveId(raw.organizationId),
        locationId: positiveId(raw.locationId),
        nodeClass,
        parentDeviceId: positiveId(raw.parentDeviceId),
        systemName: optText(raw.systemName, 253, 'systemName'),
        dnsName: optText(raw.dnsName, 253, 'dnsName'),
        displayName: optText(raw.displayName, 253, 'displayName'),
        ipAddresses: addressList(raw.ipAddresses),
        macAddresses: addressList(raw.macAddresses),
        created: epochToIso(optNumber(raw.created, 'created')),
        lastContact: epochToIso(optNumber(raw.lastContact, 'lastContact')),
        os: { name: optText(os.name, 200, 'os.name'), buildNumber: optText(os.buildNumber, 100, 'os.buildNumber'), architecture: optText(os.architecture, 50, 'os.architecture') },
        system: {
          manufacturer: optText(system.manufacturer, 200, 'system.manufacturer'), model: optText(system.model, 200, 'system.model'),
          biosSerialNumber: optText(system.biosSerialNumber, 100, 'system.biosSerialNumber'), chassisType: optText(system.chassisType, 50, 'system.chassisType'),
        },
        memoryBytes: optNumber(memory.capacity, 'memory.capacity'),
        processors: optList(raw.processors, 64, 'processors').map((p, i) => ({ name: optText(optObject(p, `processors.${i}`).name, 200, `processors.${i}.name`) })),
        volumes: optList(raw.volumes, 64, 'volumes').map((v, i) => {
          const o = optObject(v, `volumes.${i}`);
          return { name: optText(o.name, 200, `volumes.${i}.name`), capacity: optNumber(o.capacity, `volumes.${i}.capacity`), deviceType: optText(o.deviceType, 50, `volumes.${i}.deviceType`) };
        }),
      },
    };
  } catch (e) {
    if (e instanceof Bad) return { problem: e.message.slice(0, 200) };
    throw e;
  }
}

/** An install date as NinjaOne answers it (`2024-05-01`, an ISO time or epoch seconds) as midnight UTC, or undefined. */
export function installedAt(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? `${new Date(v > 1e12 ? v : v * 1000).toISOString().slice(0, 10)}T00:00:00.000Z` : undefined;
  const m = typeof v === 'string' ? /^(\d{4}-\d{2}-\d{2})/.exec(v) : null;
  return m ? `${m[1]}T00:00:00.000Z` : undefined;
}

/** The software rows of a query, by device (rows that do not fit are skipped). */
export function softwareByDevice(rows) {
  const out = new Map();
  for (const r of rows) {
    const deviceId = positiveId(r?.deviceId);
    const name = text(r?.name, 300);
    if (!deviceId || !name) continue;
    const list = out.get(deviceId) ?? [];
    if (list.length >= MAX_SOFTWARE) continue;
    const at = installedAt(r.installDate);
    list.push({ name, ...(text(r.version, 100) ? { version: text(r.version, 100) } : {}), ...(text(r.publisher, 200) ? { vendor: text(r.publisher, 200) } : {}), ...(at ? { installedAt: at } : {}) });
    out.set(deviceId, list);
  }
  return out;
}

/** The network adapters of a query, by device: loopback addresses and adapters without an address or MAC left out. */
export function cardsByDevice(rows) {
  const out = new Map();
  for (const r of rows) {
    const deviceId = positiveId(r?.deviceId);
    if (!deviceId) continue;
    const ips = addressList(r.ipAddress).filter((a) => !LOOPBACK.test(a));
    const macs = addressList(r.macAddress).slice(0, 8);
    if (!ips.length && !macs.length) continue;
    const list = out.get(deviceId) ?? [];
    if (list.length < MAX_CARDS) list.push({ name: (text(r.interfaceName, 100) || text(r.adapterName, 100)), ips, macs });
    out.set(deviceId, list);
  }
  return out;
}

/**
 * A device as a host of the suite's import: its facts, its network cards when NinjaOne reported adapters, its software
 * when read (undefined: not read, so the suite keeps what it has), its site (the location's name) and its page.
 */
export function deviceHost(d, { instance, software, cards, site, now = new Date() }) {
  const disks = d.volumes
    .filter((v) => (v.capacity ?? 0) > 0 && !DISK_TYPES_LEFT_OUT.test(v.deviceType))
    .map((v) => ({ name: v.name, sizeGb: Math.round(((v.capacity ?? 0) / 1e9) * 10) / 10, ...(v.deviceType ? { type: v.deviceType } : {}) }));
  const opt = (key, v) => (v ? { [key]: v } : {});
  const hardware = {
    ...opt('manufacturer', d.system.manufacturer), ...opt('model', d.system.model), ...opt('serial', d.system.biosSerialNumber), ...opt('cpu', d.processors[0]?.name),
    ...(d.memoryBytes ? { ramMb: Math.min(1_000_000_000, Math.round(d.memoryBytes / 1024 ** 2)) } : {}), ...(disks.length ? { disks } : {}), ...opt('chassis', d.system.chassisType),
  };
  return {
    externalId: String(d.id),
    hostname: d.systemName || d.displayName,
    ...opt('fqdn', d.dnsName),
    ips: d.ipAddresses,
    macs: d.macAddresses,
    ...(cards?.length ? { interfaces: cards } : {}),
    ...(d.os.name ? { os: { name: d.os.name, ...opt('version', d.os.buildNumber), ...opt('arch', d.os.architecture) } } : {}),
    ...(Object.keys(hardware).length ? { hardware } : {}),
    ...(software ? { software } : {}),
    source: 'host',
    seenAt: d.lastContact ?? d.created ?? now.toISOString(),
    ...(d.created ? { firstSeenAt: d.created } : {}),
    deviceClass: d.nodeClass.slice(0, 50),
    ...(d.parentDeviceId ? { parentExternalId: String(d.parentDeviceId) } : {}),
    externalUrl: deviceUrl(instance, d.id),
    ...(site ? { site: site.slice(0, 200) } : {}),
  };
}
