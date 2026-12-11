// The plugin's own state in one SQLite file (node:sqlite): the installations with their sealed secret, token and
// settings, the members' NinjaOne connections (tokens sealed), the sign-ins in progress, the device runs and which
// time entries were posted to or imported from NinjaOne. Nothing of a customer is kept: devices go straight to the suite.
import { DatabaseSync } from 'node:sqlite';
import { seal, unseal } from './seal.mjs';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS installations (
  id TEXT PRIMARY KEY,
  workspace TEXT NOT NULL,
  item TEXT NOT NULL,
  api_base TEXT NOT NULL,
  scopes TEXT NOT NULL,
  sealed TEXT NOT NULL,
  created_at TEXT NOT NULL,
  run_started_at TEXT,
  last_run_at TEXT,
  last_result TEXT,
  last_error TEXT,
  failures INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS members (
  installation TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  sealed TEXT NOT NULL,
  technician_id INTEGER,
  technician_uid TEXT,
  technician_name TEXT NOT NULL DEFAULT '',
  connected_at TEXT NOT NULL,
  PRIMARY KEY (installation, user_id)
);
CREATE TABLE IF NOT EXISTS sign_ins (
  state TEXT PRIMARY KEY,
  installation TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  sealed TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS postings (
  installation TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
  entry_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  ticket_id INTEGER NOT NULL,
  seconds INTEGER NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('posted', 'imported')),
  posted_at TEXT,
  log_entry_id INTEGER,
  PRIMARY KEY (installation, entry_id)
);
CREATE TABLE IF NOT EXISTS imported (
  installation TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
  log_entry_id INTEGER NOT NULL,
  entry_id TEXT,
  PRIMARY KEY (installation, log_entry_id)
);
`;

const INSTALLATION = 'installation';
const MEMBER = 'member';
const SIGN_IN = 'sign-in';

/**
 * Opens the store at `file` (':memory:' in tests) with the sealing key. `store.get/save/remove` are what the SDK's
 * handler needs; the rest serves the runs, the sign-ins and the time.
 */
export function openStore(file, key) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);

  const installationOf = (row) => {
    if (!row) return undefined;
    const plain = unseal(key, INSTALLATION, row.sealed);
    // a store opened with another PLUGIN_KEY cannot read its installations: they are unknown, the suite's calls fail
    if (plain === null) return undefined;
    const { secret, token, settings } = JSON.parse(plain);
    return {
      id: row.id, workspace: { id: row.workspace }, item: JSON.parse(row.item), apiBase: row.api_base, scopes: JSON.parse(row.scopes),
      secret, token, settings: settings ?? {},
      lastRunAt: row.last_run_at, runStartedAt: row.run_started_at, lastResult: row.last_result ? JSON.parse(row.last_result) : null, lastError: row.last_error,
    };
  };

  return {
    db,
    close: () => db.close(),

    /* ----- the SDK's store ----- */
    get: (id) => installationOf(one('SELECT * FROM installations WHERE id = ?', id)),
    save(id, inst) {
      const sealed = seal(key, INSTALLATION, JSON.stringify({ secret: inst.secret, token: inst.token, settings: inst.settings ?? {} }));
      run(`INSERT INTO installations (id, workspace, item, api_base, scopes, sealed, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET workspace = excluded.workspace, item = excluded.item, api_base = excluded.api_base,
             scopes = excluded.scopes, sealed = excluded.sealed`,
        id, String(inst.workspace?.id ?? ''), JSON.stringify(inst.item ?? {}), String(inst.apiBase ?? ''), JSON.stringify(inst.scopes ?? []), sealed, new Date().toISOString());
    },
    remove: (id) => void run('DELETE FROM installations WHERE id = ?', id),
    installations: () => all('SELECT id FROM installations ORDER BY id').map((r) => r.id),

    /* ----- the device runs ----- */
    /** Claims an installation's run when it is due (or `force`); false while another run holds it (an hour at most). */
    claimRun(id, now, { force = false, everyMs = 24 * 3600_000, staleMs = 3600_000 } = {}) {
      const at = now.toISOString();
      const stale = new Date(now.getTime() - staleMs).toISOString();
      const due = new Date(now.getTime() - everyMs).toISOString();
      const { changes } = run(
        `UPDATE installations SET run_started_at = ? WHERE id = ? AND (run_started_at IS NULL OR run_started_at < ?)
         ${force ? '' : 'AND (last_run_at IS NULL OR last_run_at < ?)'}`,
        ...(force ? [at, id, stale] : [at, id, stale, due]),
      );
      return changes > 0;
    },
    /** Ends a run: its result or error; failures in a row count for the backoff. */
    finishRun(id, now, { result = null, error = null }) {
      run(`UPDATE installations SET run_started_at = NULL, last_run_at = ?, last_result = ?, last_error = ?,
           failures = CASE WHEN ? IS NULL THEN 0 ELSE failures + 1 END WHERE id = ?`,
        now.toISOString(), result ? JSON.stringify(result) : null, error, error, id);
    },
    failures: (id) => Number(one('SELECT failures FROM installations WHERE id = ?', id)?.failures ?? 0),

    /* ----- the members' NinjaOne connections ----- */
    member(installation, userId) {
      const row = one('SELECT * FROM members WHERE installation = ? AND user_id = ?', installation, String(userId));
      const plain = row ? unseal(key, MEMBER, row.sealed) : null;
      if (!row || plain === null) return null;
      return { userId: row.user_id, ...JSON.parse(plain), technicianId: row.technician_id, technicianUid: row.technician_uid, technicianName: row.technician_name, connectedAt: row.connected_at };
    },
    saveMember(installation, userId, tokens, technician) {
      const sealed = seal(key, MEMBER, JSON.stringify({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken ?? null, expiresAt: tokens.expiresAt }));
      if (technician === undefined) {
        run('UPDATE members SET sealed = ? WHERE installation = ? AND user_id = ?', sealed, installation, String(userId));
        return;
      }
      run(`INSERT INTO members (installation, user_id, sealed, technician_id, technician_uid, technician_name, connected_at) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (installation, user_id) DO UPDATE SET sealed = excluded.sealed, technician_id = excluded.technician_id,
             technician_uid = excluded.technician_uid, technician_name = excluded.technician_name, connected_at = excluded.connected_at`,
        installation, String(userId), sealed, technician?.id ?? null, technician?.uid ?? null, technician?.name ?? '', new Date().toISOString());
    },
    removeMember: (installation, userId) => void run('DELETE FROM members WHERE installation = ? AND user_id = ?', installation, String(userId)),

    /* ----- sign-ins in progress (single use) ----- */
    saveSignIn(state, { installation, userId, email, verifier, expiresAt }) {
      run('DELETE FROM sign_ins WHERE expires_at < ?', new Date().toISOString());
      run('INSERT INTO sign_ins (state, installation, user_id, email, sealed, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
        state, installation, String(userId), email ?? '', seal(key, SIGN_IN, verifier), expiresAt);
    },
    /** Takes a sign-in once: the row is deleted whatever it held; null when unknown or expired. */
    takeSignIn(state, now = new Date()) {
      const row = one('SELECT * FROM sign_ins WHERE state = ?', String(state));
      if (!row) return null;
      run('DELETE FROM sign_ins WHERE state = ?', row.state);
      const verifier = unseal(key, SIGN_IN, row.sealed);
      if (row.expires_at < now.toISOString() || verifier === null) return null;
      return { installation: row.installation, userId: row.user_id, email: row.email, verifier };
    },

    /* ----- time posted and imported ----- */
    posting: (installation, entryId) => one('SELECT * FROM postings WHERE installation = ? AND entry_id = ?', installation, String(entryId)) ?? null,
    /** Reserves an entry's posting; false when it was posted (or imported) before. */
    reservePosting(installation, { entryId, userId, ticketId, seconds }) {
      const { changes } = run(`INSERT INTO postings (installation, entry_id, user_id, ticket_id, seconds, origin) VALUES (?, ?, ?, ?, ?, 'posted')
        ON CONFLICT DO NOTHING`, installation, String(entryId), String(userId), ticketId, seconds);
      return changes > 0;
    },
    releasePosting: (installation, entryId) => void run("DELETE FROM postings WHERE installation = ? AND entry_id = ? AND posted_at IS NULL", installation, String(entryId)),
    postingDone: (installation, entryId, at) => void run('UPDATE postings SET posted_at = ? WHERE installation = ? AND entry_id = ?', at, installation, String(entryId)),
    /** Postings of a member on a ticket whose log entry is not known yet (NinjaOne's comment answer has no id). */
    openPostings: (installation, userId, ticketId) => all(
      "SELECT * FROM postings WHERE installation = ? AND user_id = ? AND ticket_id = ? AND origin = 'posted' AND posted_at IS NOT NULL AND log_entry_id IS NULL ORDER BY posted_at",
      installation, String(userId), ticketId),
    linkPosting: (installation, entryId, logEntryId) => void run('UPDATE postings SET log_entry_id = ? WHERE installation = ? AND entry_id = ?', logEntryId, installation, String(entryId)),
    /** The log entries that belong to an entry already: posted from the suite or imported. */
    knownLogEntries(installation) {
      const ids = all('SELECT log_entry_id AS id FROM postings WHERE installation = ? AND log_entry_id IS NOT NULL UNION SELECT log_entry_id AS id FROM imported WHERE installation = ?',
        installation, installation);
      return new Set(ids.map((r) => Number(r.id)));
    },
    /**
     * The time the suite's built-in integration posted or imported before the move (install `data.import`): kept as
     * done postings, so their cards show them and their log entries are never imported again. Answers how many were new.
     */
    adoptPostings(installation, rows) {
      let added = 0;
      for (const r of rows) {
        added += run(`INSERT INTO postings (installation, entry_id, user_id, ticket_id, seconds, origin, posted_at, log_entry_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT DO NOTHING`, installation, r.entryId, r.userId, r.ticketId, r.seconds, r.origin, r.postedAt, r.logEntryId).changes;
      }
      return added;
    },
    /** Reserves a log entry's import; false when it was imported before. */
    reserveImport: (installation, logEntryId) => run('INSERT INTO imported (installation, log_entry_id) VALUES (?, ?) ON CONFLICT DO NOTHING', installation, logEntryId).changes > 0,
    releaseImport: (installation, logEntryId) => void run('DELETE FROM imported WHERE installation = ? AND log_entry_id = ? AND entry_id IS NULL', installation, logEntryId),
    importDone(installation, logEntryId, entryId, { userId, ticketId, seconds, at }) {
      run('UPDATE imported SET entry_id = ? WHERE installation = ? AND log_entry_id = ?', String(entryId), installation, logEntryId);
      // imported time lives in NinjaOne already: the entry is never posted back
      run(`INSERT INTO postings (installation, entry_id, user_id, ticket_id, seconds, origin, posted_at, log_entry_id) VALUES (?, ?, ?, ?, ?, 'imported', ?, ?)
           ON CONFLICT DO NOTHING`, installation, String(entryId), String(userId), ticketId, seconds, at, logEntryId);
    },
  };
}
