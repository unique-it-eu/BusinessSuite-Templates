# NinjaOne plugin

The Business Suite's NinjaOne integration as a plugin of the **Suite Extension Protocol** ([`PROTOCOL.md`](../../PROTOCOL.md)).
It runs as its own service – never inside the suite – and talks to the suite only through signed SXP requests and the
suite's API with the installation's scoped token.

What it does:

- **Devices**: once a day (and on *Sync NinjaOne devices*) it reads the devices of every NinjaOne organization that an
  admin mapped to a customer, with their locations, network adapters and – when switched on – their software, and hands
  them to the IT documentation (`POST /docs/hosts/import`). The setting *New devices* decides whether a new device waits
  in the inbox, updates a matching system or creates one.
- **Cards**: NinjaOne's devices on a customer, a ticket and a documented system, the state of the last run on the
  workspace, and the posting of a time entry.
- **Time**: each member connects their own NinjaOne account (*Connect NinjaOne*). *Post to NinjaOne* on a time entry
  posts the member's own stopped entry to a NinjaOne ticket; *Import time from NinjaOne* turns the member's own time
  on a NinjaOne ticket into time entries of the suite. A posting is made once; an imported log entry is never posted back.

## Set up NinjaOne

In NinjaOne under *Administration → Apps → API → Client app IDs* add a **Web** application:

| Setting | Value |
| --- | --- |
| Scopes | Monitoring, Management |
| Allowed grant types | Client credentials, Authorization code, Refresh token |
| Redirect URI | `<PUBLIC_URL>/oauth/callback` |

The client credentials (scope *monitoring*) read devices for the import and the cards. A member's sign-in
(authorization code with PKCE, scopes `monitoring management offline_access`) is used only for that member's time.

## Run it

The plugin needs Node.js ≥ 22 (it keeps its state in SQLite through `node:sqlite`) and no other dependency.

```bash
docker run -d --name ninjaone -p 3910:3910 -v ninjaone-data:/data \
  -e PLUGIN_KEY="$(openssl rand -base64 48)" -e PUBLIC_URL=https://ninjaone.example.com \
  ghcr.io/unique-it-eu/businesssuite-ninjaone:latest
```

or [`docker-compose.yml`](docker-compose.yml), or from a checkout: `node plugins/ninjaone/server.mjs`.

| Variable | Meaning |
| --- | --- |
| `PLUGIN_KEY` | at least 32 random characters; seals everything the plugin keeps (keep it secret and keep it: without it the stored data cannot be read) |
| `PUBLIC_URL` | the https address the suite and the members' browsers reach the plugin at |
| `DATA_DIR` | where the SQLite file `ninjaone.db` lives (default `./data`, `/data` in the container) |
| `PORT` | default `3910` |
| `TIME_ZONE` | the time zone of times on cards (default `UTC`) |
| `ALLOW_HTTP` | `true` lets `PUBLIC_URL` be http – for a local test only |

Put a TLS proxy in front; the suite calls plugins over https only. `GET /health` answers `200` while the process runs.

## Install it in the suite

*Marketplace → NinjaOne → Install*: enter the plugin's address (`<PUBLIC_URL>/sxp`), grant the scopes, then in the
installation's settings choose the NinjaOne instance, enter the app's client ID and secret, map the organizations to
customers and choose what happens with new devices.

A workspace that used the suite's built-in NinjaOne integration sees *Move to the plugin* under *Marketplace →
Installed* instead: the instance, the client ID, the mapped organizations and the record mode are taken over, the
secret is entered again. The suite hands the plugin the time already posted to NinjaOne once (`data.import` of
`install`), so it is shown on the entries and never imported back; the devices keep their documented systems. Each
member connects their NinjaOne account once more.

## Security

- Every SXP request is checked with the installation's signing secret (`sdk/sxp.mjs`); the plugin acts only through
  the scoped token the suite gave it, and for a member only with a five-minute member token the suite issues for that
  member's action.
- The installation's secret, token and settings, the members' NinjaOne tokens and the sign-in verifiers are stored
  sealed with AES-256-GCM under a key derived from `PLUGIN_KEY`; the database file is readable by its owner only.
- Requests to NinjaOne go only to the chosen instance's fixed host, never follow redirects, time out, renew a refused
  token once and wait once on a rate limit.
- No data of any company is part of this repository: the tests run against fakes with example names.

## Develop

```bash
node --test plugins/ninjaone/test/*.test.mjs                               # the plugin's tests
node --test --experimental-test-coverage plugins/ninjaone/test/*.test.mjs  # with coverage
```

`src/ninja.mjs` is NinjaOne's API, `src/devices.mjs` turns devices into the suite's hosts, `src/plugin.mjs` the SXP
handler, the runs and the sign-in, `src/store.mjs` the state, `src/seal.mjs` the sealing. The catalog item is
[`items/integrations.ninjaone`](../../items/integrations.ninjaone/item.json) (version 2.0.0; 1.0.0 was the suite's
built-in integration, which an admin moves to this plugin with *Move to the plugin*).
