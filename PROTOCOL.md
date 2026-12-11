# Suite Extension Protocol (SXP), version 1

How Business Suite talks to a **plugin** or a protocol-based **integration**, and how they talk back. A plugin is an
HTTPS service run by its publisher (or by the installation's owner); the suite never runs a plugin's code. The suite
calls the plugin's one endpoint with signed JSON messages, and the plugin calls the suite's REST API with the scoped
token it received on install.

The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119. `sdk/sxp.mjs` implements the plugin's side,
`examples/hello-plugin` is a complete plugin; the suite's side lives in Business Suite's `platform/server/src/sxp.ts`.

## 1. Overview

```
 Business Suite                                         Plugin (https://plugin.example.com/sxp)
 ─────────────                                          ───────────────────────────────────────
 admin installs the item ──── install  (secret, token) ──▶ stores the installation
                         ◀─── GET /api/sxp/v1/installation ─ (optional) proves the suite issued the token
 a ticket is created     ──── event    ticket.created  ───▶ reacts
 user presses an action  ──── action   <actionId>      ───▶ answers a message / a link to open
 a screen shows a card   ──── card     <cardId>        ───▶ answers UI blocks
                         ◀─── REST API, Bearer sxp_… ─────── reads and writes within its scopes
 admin changes settings  ──── configure                ───▶
 admin uninstalls        ──── uninstall                ───▶ forgets the installation (token already revoked)
```

## 2. The manifest

A plugin is described by the `plugin` object of its item (`CATALOG.md` §2):

| Field | Type | Meaning |
|---|---|---|
| `protocol` | `1` | The protocol version this document describes. |
| `hosting` | `"publisher"` \| `"self"` | `publisher`: the plugin runs at `endpoint`. `self`: the installation's admin enters the endpoint on install (the plugin is run by them). |
| `endpoint` | https URL | Required with `hosting: "publisher"`, absent with `self`. No credentials, no fragment. |
| `scopes` | string[] | What the token may do (§6). Only the scopes listed are ever granted. |
| `events` | string[] | The events the plugin wants (§5.1); each needs the read scope of its area. |
| `actions` | Action[] | Buttons the suite shows (§5.2): `id`, `label` {en, de}, `placement`, optional `confirm` {en, de}, optional `fields` (§2.2). |
| `cards` | Card[] | Panels the suite shows (§5.3): `id`, `title` {en, de}, `placement`. |
| `settings` | Setting[] | Fields the admin fills in on install: `key`, `type` (`text`, `secret`, `select`, `boolean`, `url`, `mapping`), `label` {en, de}, `required`, `options` (select), `target` (mapping, §2.1). |

Ids (`actions[].id`, `cards[].id`, `settings[].key`) match `^[a-z][a-zA-Z0-9]{0,39}$` and are unique per list.

**Placements** (where an action or card appears; the screen passes its entity): `workspace` (the start screen),
`customers.customer`, `tickets.ticket`, `projects.project`, `projects.task`, `invoices.document`, `docs.record`,
`pages.page`, `time.entry`.

### 2.1 Mappings

A setting of type `mapping` links values of the plugin to entities of the suite, for example the organizations of a
remote management tool to customers. It needs `target` (in version 1 only `"customers"`), never `required`, and has
its options come from the plugin: once installed, the suite asks the plugin for them with the message `options` (§5.4)
and the admin picks a customer for each. Its value is an object `{ "<plugin value>": "<customer id>" }` (ids as
decimal strings); values without a customer are left out. The suite accepts only customers of the installation's
workspace and sends the mapping in `install` and `configure` like every other setting. A mapping is empty at install
unless the installation moves a built-in integration (§4.1).

### 2.2 Action fields

An action may ask the member for up to 5 values before it runs: `fields` is a list of `key`
(`^[a-z][a-zA-Z0-9]{0,39}$`, unique), `type` (`text`, `number`, `select`), `label` {en, de}, `required` and, for
`select`, `options` [{`value`, `label` {en, de}}]. The suite shows a small form, checks the values (text at most 500
characters, numbers decimal with at most 10^12 in magnitude, a select one of its options, unknown keys dropped) and
sends them as `input` (§5.2); a missing required value or a bad one is refused with `400` before the plugin is called.

## 3. Transport and signatures

Every message from the suite is an HTTP `POST` to the plugin's endpoint with a JSON body (UTF-8, at most 256 KB) and
these headers:

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `SXP-Version` | `1` |
| `SXP-Installation` | the installation id (a UUID) |
| `SXP-Delivery` | the message id (a UUID, unique; retries keep it) |
| `SXP-Timestamp` | Unix time in seconds when this attempt was signed |
| `SXP-Signature` | `v1=` + lower-case hex of HMAC-SHA256(secret, `<timestamp>.<raw body>`) |

The **secret** is the installation's shared secret (32 random bytes, base64url), sent once in the `install` message.

A plugin MUST, for every message but `install`:
1. reject a timestamp more than 300 seconds from its clock (answer `401`),
2. compute the HMAC over the raw bytes of the body exactly as received and compare it in constant time (else `401`),
3. treat `SXP-Delivery` as idempotency key: a delivery seen before is answered as before and not processed twice.

The suite MUST NOT follow redirects, MUST call only `https` endpoints whose host name and every resolved address are
public (unless the server's `MARKETPLACE_ALLOW_PRIVATE_HOSTS=true`), and gives each call 10 seconds.

### 3.1 The body

```json
{
  "sxp": 1,
  "type": "event",
  "id": "4f1b…",                       // = SXP-Delivery
  "installation": "9b2c…",             // = SXP-Installation
  "item": { "id": "acme.hello", "version": "1.2.0" },
  "workspace": { "id": "12", "name": "Main" },
  "sentAt": "2026-12-10T08:00:00.000Z",
  "data": { }
}
```

`type` is one of `install`, `configure`, `uninstall`, `ping`, `event`, `action`, `card`, `options`. Unknown fields MUST be
ignored by both sides (later minor revisions only add fields).

### 3.2 Answers

A plugin answers `2xx` with a JSON body for `action` and `card`, any `2xx` for the rest. An error answer is
`{"error": "<text>"}` with a `4xx` or `5xx` status; the suite shows the text (at most 300 characters) to the admin or
user. Answers larger than 64 KB are refused.

## 4. Lifecycle

### 4.1 `install`

Sent when an admin installs the item, before the installation becomes active.

```json
"data": {
  "apiBase": "https://suite.example.com",
  "secret": "base64url…",
  "token": "sxp_…",
  "scopes": ["customers:read", "tickets:read"],
  "settings": { "region": "eu", "apiKey": "…" },
  "lang": "de"
}
```

The install message is signed with the secret it carries; a plugin cannot check that signature against anything it
knew before, so install is **trust on first use**. A plugin SHOULD confirm the installation with
`GET {apiBase}/api/sxp/v1/installation` and the token (§6.2): that answer proves that the suite at `apiBase` issued the
token. A plugin MAY refuse `apiBase` hosts it does not serve. A `2xx` answer makes the installation active; any other
answer (or none) aborts it and the suite revokes the token.

**Moving a built-in integration.** When an item that was a built-in integration of the suite becomes a plugin (its
`integration.builtin` replaced by `plugin` in a new version), an admin moves the workspace's integration to it. The
suite then sends an ordinary `install` whose `settings` are proposed from the integration (a `mapping` may be filled
already; secrets are typed again, a stored secret never leaves the suite) and which carries **`data.import`** once: an
object whose shape the item's plugin defines and documents (at most what fits the 256 KB of a message), for example the
records the integration kept that the plugin must know. A plugin ignores an `import` it does not know. Only after the
plugin's `2xx` does the suite hand the integration's data to the installation and remove the integration; a refused
install leaves the integration as it was.

### 4.2 `configure`

Sent when the admin changes the settings: `data.settings` holds every setting (secrets included). A non-`2xx` answer
keeps the old settings and shows the error.

### 4.3 `uninstall`

Sent after the token was revoked; `data` is `{}`. The plugin SHOULD delete what it keeps of the installation. The
answer is not waited for: uninstalling never fails because of the plugin.

### 4.4 `ping`

Sent by *Test connection* and before an update; `data` is `{}`. The plugin answers `2xx`.

### 4.5 Updates and scopes

An item update that only changes texts, actions or cards applies at once (followed by a `configure` with the current
settings). An update that adds **scopes** or **events** is held until an admin accepts it; until then the installation
runs with the version it had. Removing scopes applies at once.

## 5. Messages while installed

### 5.1 `event`

```json
"data": {
  "event": "ticket.created",
  "entity": { "type": "ticket", "id": "481", "url": "https://suite.example.com/tickets/T-481" },
  "actor": { "type": "member", "id": "3", "name": "Anna Berger" },
  "object": { }
}
```

`object` is the entity as the REST API answers it at the time of the event, read with the installation's scopes
(fields the scopes do not cover are left out). Events are delivered **at least once**, in order per entity as far as
retries allow, through the suite's outbox: a delivery that gets no answer, a timeout, `408`, `429` or `5xx` is retried
after 1, 5, 30, 120 and 720 minutes, then given up. After 20 deliveries in a row were given up the installation turns
`failing` and its admins are notified; events wait (up to 7 days) until a `ping` succeeds.

Events of version 1 (each needs the scope in brackets):

| Area | Events |
|---|---|
| customers (`customers:read`) | `customer.created`, `customer.updated`, `customer.archived`, `contact.created`, `contact.updated` |
| tickets (`tickets:read`) | `ticket.created`, `ticket.updated`, `ticket.replied`, `ticket.resolved` |
| projects (`projects:read`) | `project.created`, `project.updated`, `task.created`, `task.completed` |
| time (`time:read`) | `timeEntry.created`, `timeEntry.updated` |
| invoices (`invoices:read`) | `document.issued`, `document.paid`, `document.cancelled` |
| pages (`pages:read`) | `page.created`, `page.updated` |
| docs (`docs:read`) | `record.created`, `record.updated` |

An event is sent only while the module of its area is switched on for the workspace.

### 5.2 `action`

Sent when a member presses one of the plugin's actions; the suite waits for the answer (10 seconds).

```json
"data": {
  "action": "sync",
  "placement": "tickets.ticket",
  "entity": { "type": "ticket", "id": "481" },
  "user": { "id": "3", "name": "Anna Berger", "lang": "de" },
  "input": { "ticket": "T-1042", "hours": 1.5 },
  "memberToken": "sxm_…"
}
```

`input` holds the checked values of the action's `fields` (§2.2), `{}` without fields. `memberToken` lets the plugin
act **as the member who pressed the action** for the next five minutes (§6.3).

Answer:

```json
{ "message": "Synchronised.", "tone": "good", "open": "https://plugin.example.com/t/481", "refresh": true }
```

All fields are optional. `message` is plain text (at most 500 characters), `tone` one of `neutral`, `good`, `warn`,
`bad`; `open` an `https` URL the suite opens in a new tab (never in the suite's own frame); `refresh` reloads the
screen's data.

### 5.3 `card`

Sent when a screen with one of the plugin's cards is shown (the answer is cached for `ttl` seconds per entity and
user, default 60, at most 3600).

```json
"data": { "card": "summary", "placement": "customers.customer", "entity": { "type": "customer", "id": "7" },
          "user": { "id": "3", "name": "Anna Berger", "lang": "de" } }
```

Answer: `{ "blocks": [ … ], "ttl": 300 }`. A card is **data, never HTML**: web and iOS render the blocks natively,
and nothing in them is evaluated. At most 50 blocks and 32 KB.

| Block | Fields |
|---|---|
| `heading` | `text` |
| `text` | `text` (plain, line breaks kept) |
| `facts` | `items`: [{`label`, `value`}] (at most 20) |
| `badge` | `text`, `tone` (`neutral`, `good`, `warn`, `bad`) |
| `link` | `text`, `url` (`https` only) |
| `button` | `text`, `action` (an action id of the manifest with the same placement) |
| `table` | `columns`: string[] (at most 6), `rows`: string[][] (at most 50) |
| `divider` | – |

Every `text`, `label`, `value` and cell is a string of at most 500 characters. Unknown block types are skipped.
A card never carries a member token.

### 5.4 `options`

Sent when the admin opens the settings of an installed plugin with a `mapping` setting (§2.1). The suite caches the
answer for ten minutes per installation, version and setting; the admin can ask again (*Reload list*).

```json
"data": { "setting": "organizations", "lang": "de" }
```

Answer: `{ "items": [ { "value": "17", "label": "Example Ltd" } ] }`, at most 2000 items; `value` and `label` are
non-empty strings of at most 200 characters. Items with a value seen before are dropped (the first wins). An answer that
does not match is refused (`502` to the admin).

## 6. The plugin's access to the suite

### 6.1 The token and the scopes

The install message carries a token `sxp_…` (shown once; the suite keeps its SHA-256 only). The plugin sends it as
`Authorization: Bearer sxp_…` to the suite's REST API (`{apiBase}/api/w/{workspaceId}/…`). The token acts as the
installation, a member without a person: its writes name the plugin in the activity log, it never sees what its
scopes do not grant, and it never reaches the account routes (`/api/auth`), the workspace's settings, members, roles,
backups, the marketplace itself, credentials of the IT documentation or anything sealed.

| Scope | Grants |
|---|---|
| `customers:read` / `customers:write` | customers and contacts |
| `tickets:read` / `tickets:write` | tickets and their public and internal messages |
| `projects:read` / `projects:write` | lists, projects and tasks (every project of the workspace) |
| `time:read` / `time:write` | time entries |
| `invoices:read` / `invoices:write` | documents (write: drafts only; issuing stays with people), payments read |
| `pages:read` / `pages:write` | pages and databases of the workspace's shared teamspaces |
| `docs:read` / `docs:write` | records of the IT documentation without credentials |
| `members:read` | names and e-mail addresses of the members |

A write scope includes its read scope. Requests are limited to 600 a minute per installation (`429` with
`Retry-After` above that).

### 6.2 `GET /api/sxp/v1/installation`

With the token, answers:

```json
{ "installation": "9b2c…", "item": { "id": "acme.hello", "version": "1.2.0" },
  "workspace": { "id": "12", "name": "Main" }, "scopes": ["customers:read"], "status": "active" }
```

`401` for a revoked or unknown token.

### 6.3 Member tokens

An `action` message carries a member token `sxm_…` (43 base64url characters after the prefix). Sent as
`Authorization: Bearer sxm_…`, it acts as the member who pressed the action, for five minutes: its permissions are
those **both** the member and the plugin's scopes grant (never more than either), its writes name the member in the
activity log, and it ends early when the installation is disabled or removed. Only the workspace of the installation
answers to it; a guest never gets one. The same rate limit as the installation's token applies. A plugin uses it for
work that must be the member's own (a time entry booked as them) and keeps it no longer than the action needs.

## 7. Security rules (both sides)

- The suite stores the secret and the settings of type `secret` sealed (AES-256-GCM, purpose `marketplace`), never
  shows them again and never puts them in logs, backups' plain text or activity.
- A plugin MUST keep the secret and token as credentials and MUST NOT log message bodies that carry them (`install`,
  `configure`).
- Personal data reaches a plugin only through the scopes an admin accepted; the scopes are shown before install and
  again before an update that adds any.
- Links (`open`, `link.url`) are `https` and open outside the suite; the suite shows the host name before it leaves.
- A plugin's answers are bounded (§3.2, §5.3) and treated as untrusted text everywhere.

## 8. Versioning of the protocol

`sxp` in the body and `SXP-Version` name the major version. Version 1 only grows: new message types, events, blocks,
placements, scopes and fields are added, never renamed or removed; both sides ignore what they do not know. A change
that breaks this is version 2, and a manifest names the one version it speaks.
