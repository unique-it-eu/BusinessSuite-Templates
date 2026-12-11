# The catalog

How an item is written, how the catalog is built and signed, and how Business Suite reads it. `tools/catalog.mjs`
is the reference implementation of every rule here; `npm run validate` applies it to `items/`.

## 1. An item

Every item is a folder `items/<id>/` with a manifest `item.json` and the files it names. The folder name is the id.

```json
{
  "id": "pages.incident-review",
  "type": "template",
  "version": "1.0.0",
  "name": { "en": "Incident review", "de": "Störungsanalyse" },
  "summary": { "en": "A blameless review of an outage", "de": "Eine Analyse einer Störung ohne Schuldzuweisung" },
  "category": "operations",
  "publisher": { "name": "Unique IT" },
  "icon": "icon.svg",
  "requires": { "modules": ["pages"] },
  "changes": { "1.0.0": { "en": "First version", "de": "Erste Version" } },
  "template": { "target": "pages.page", "content": "content.json" }
}
```

## 2. Fields

| Field | Rule |
|---|---|
| `id` | `^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$`, at most 64 characters, equal to the folder name, never reused for another item |
| `type` | `template`, `integration` or `plugin` |
| `version` | semantic version `MAJOR.MINOR.PATCH`; every change of an item raises it |
| `name`, `summary` | `{ "en", "de" }`, at most 60 and 200 characters |
| `description` | optional `{ "en", "de" }`, plain text, at most 4000 characters |
| `category` | `operations`, `sales`, `finance`, `projects`, `support`, `documentation`, `communication`, `integrations`, `productivity` |
| `publisher` | `name` (at most 80), optional `url` (https) |
| `icon` | optional SVG file of the folder, at most 32 KB, no `<script>`, no `on…` attributes, no `href`/`xlink:href` other than `#…` |
| `requires.modules` | modules that must be switched on: `projects`, `pages`, `docs`, `tickets`, `invoices`, `time` |
| `changes` | optional, version → `{ "en", "de" }` |
| `template` | with `type: "template"` (§3) |
| `integration` | with `type: "integration"`: `{ "builtin": "<key>" }` (§4) or a `plugin` object instead |
| `plugin` | with `type: "plugin"` (and protocol-based integrations): the manifest of `PROTOCOL.md` §2 |

Files of an item are UTF-8 text (JSON, Typst, SVG) and together at most 1 MB. Nothing else is read from the folder.

## 3. Template targets

`template.target` names what the content becomes; `template.content` is the content file. The suite validates the
content with the same rules as its own writers on install (a template that fails installs nothing).

| Target | Content | Becomes |
|---|---|---|
| `pages.page` | a page of the template library: `{ icon, blocks: { en, de } }` (blocks of the pages module's block contract) | a template in *New page* |
| `pages.database` | a database template of the library: `{ icon, database: { properties, views, templates }, automations? }` per language | a template in *New page* |
| `projects.project` | a plan per language: `{ "en": { sections, tasks }, "de": { … } }` (`POST /projects/plan`'s body) | a project template |
| `mail.design` | an e-mail design: `{ name: { en, de }, spec }` | a design under *Settings → Mail* |
| `mail.text` | texts of a mail template: `{ key, subject: { en, de, "de-informal"? }, body: { … } }` | an override of that mail template |
| `invoices.pdf` | Typst sources: `{ "files": { "document.typ": "document.typ" } }` naming files of the folder | the workspace's own PDF templates (`manageSettings`) |
| `docs.ports` | a port template: `{ name: { en, de }, ports: [ … ] }` | a port template of the IT documentation |
| `tickets.reply` | a canned response: `{ title: { en, de }, body: { en, de, "de-informal"? } }` | a canned response |

## 4. Built-in integrations

`integration.builtin` names an integration the suite has: `ninjaone`, `weclapp`, `onepassword`, `requesty`, `nuntly`.
Microsoft 365 is not offered here: it is part of the suite itself (sign-in, mailboxes, the IT documentation's tenant
scanner) and is set up in the global settings only. Installing it switches its modules on and opens its setup screen; the catalog item only carries the texts,
the icon and the category. A built-in key the suite does not know is shown as *needs a newer suite*.

A built-in integration may become a plugin: a new version of the same item drops `integration.builtin`, takes
`type: "plugin"` and the plugin's manifest, and keeps its source under `plugins/<name>/` (NinjaOne, version 2.0.0, from
`plugins/ninjaone/`). A workspace with the built-in integration does not update it; it moves it to the plugin
(`PROTOCOL.md` §4.1).

## 5. The built catalog

`npm run build` validates every item and writes:

- `dist/<id>_<version>.json` – the **bundle** (a flat name, so every file can be a release asset): the manifest plus `files` (`{ name: text }`) of every file it
  names;
- `dist/catalog.json` – the index:

```json
{
  "format": 1,
  "sequence": 1765353600,
  "generatedAt": "2026-12-10T08:00:00.000Z",
  "keyId": "2026-12",
  "items": [
    { "id": "pages.incident-review", "type": "template", "version": "1.0.0", "name": { … }, "summary": { … },
      "category": "operations", "publisher": { … }, "requires": { … }, "target": "pages.page",
      "bundle": "pages.incident-review_1.0.0.json", "sha256": "<hex of the bundle's bytes>", "size": 2048 }
  ]
}
```

`sequence` only grows (the build time in seconds, or `CATALOG_SEQUENCE`). Items are sorted by id.

## 6. Signature

`npm run sign` signs the exact bytes of `dist/catalog.json` with Ed25519 (key in `CATALOG_SIGNING_KEY`, a PKCS#8
PEM; its id in `CATALOG_KEY_ID`) and writes the base64 signature to `dist/catalog.json.sig`. The bundles are covered
through their `sha256` in the signed index.

## 7. How the suite reads it

1. It fetches `catalog.json` and `catalog.json.sig` from `MARKETPLACE_URL` (default
   `https://github.com/unique-it-eu/BusinessSuite-Templates/releases/latest/download/`), at most once an hour and on
   *Refresh*.
2. It verifies the signature with a trusted public key of `keyId` (built in; `MARKETPLACE_PUBLIC_KEYS` adds keys for
   a mirror or a rotation) and refuses a catalog whose `sequence` is lower than the last one it accepted (no
   rollback to old versions).
3. It downloads a bundle only when installing or updating, and refuses it unless its SHA-256 matches the index.
4. It keeps the last good catalog, so the marketplace works while GitHub cannot be reached; an installation without
   internet access sets `MARKETPLACE_URL` to a mirror (a copy of a release's files) or `MARKETPLACE=off`.

## 8. Versions and updates

An installed item keeps the version it was installed with. When the catalog has a higher version the marketplace
shows *Update*; plugin updates that add scopes or events need an admin (`PROTOCOL.md` §4.5). A template update
replaces copies nobody changed since install and adds the new version next to changed ones. An item removed from the
catalog stays installed and is marked *no longer offered*.
