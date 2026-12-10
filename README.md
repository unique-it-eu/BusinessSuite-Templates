# Business Suite Templates

The public catalog of the **Business Suite marketplace**: templates, integrations and plugins that a workspace of
[Business Suite](https://github.com/unique-it-eu/BusinessSuite) can install. Business Suite reads this repository's
signed catalog (built by its release workflow) and offers every item in its *Marketplace*.

> This repository is public. It never contains customer data, credentials, internal host names or anything that
> names a customer of the company. Every item is reviewed before it is merged.

## What is in here

| Type | What it is | Runs where |
|---|---|---|
| `template` | Content a workspace copies on install: pages and databases, project plans, mail designs and texts, PDF templates, device templates | Nowhere – it is data, validated by the suite on install |
| `integration` | A connection to an outside service: either one built into the suite (switched on and set up on install) or a service speaking the protocol | The suite, or the service |
| `plugin` | A service that extends the suite through the **Suite Extension Protocol (SXP)**: it hears events, adds actions and cards to screens, and calls the suite's API with a scoped token | The publisher's (or your own) server – never inside the suite |

## Documents

- [`PROTOCOL.md`](PROTOCOL.md) – the Suite Extension Protocol, version 1: install, signed requests, events, actions,
  cards, the scoped API token, limits and security rules.
- [`CATALOG.md`](CATALOG.md) – the format of an item (`items/<id>/item.json`), the template targets, the built catalog,
  its signature and how the suite fetches, verifies and updates it.
- [`CONTRIBUTING.md`](CONTRIBUTING.md) – how to add or update an item.

## Layout

```
items/<id>/item.json      the manifest of one item (id, type, version, names, …)
items/<id>/…              its files: the template's content, its icon
sdk/sxp.mjs               a dependency-free helper for plugin authors (verify requests, build answers)
examples/hello-plugin/    a complete plugin speaking SXP v1, used by the tests
plugins/<name>/           the source of plugins published here, each its own service (plugins/ninjaone)
tools/                    validate, build and sign the catalog (Node.js ≥ 22, no dependencies)
```

## Commands

```bash
npm test                 # the tools' and the SDK's tests (node --test)
npm run validate         # check every item
npm run build            # validate and write dist/catalog.json and the bundles dist/<id>_<version>.json
npm run sign             # sign dist/catalog.json with CATALOG_SIGNING_KEY → dist/catalog.json.sig
npm run keygen           # a new Ed25519 key pair for the catalog (keep the private key secret)
```

The workflow `.github/workflows/catalog.yml` (started by hand) validates, builds, signs and publishes the catalog as
the release `catalog-<sequence>`; the suite reads `releases/latest/download/catalog.json` by default.

## Licence

The code (`tools/`, `sdk/`, `examples/`, `fixtures/`) is licensed under the [MIT licence](LICENSE); the items' content
and the protocol and catalog documents under [CC BY 4.0](LICENSE-CONTENT.md).
