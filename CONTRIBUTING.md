# Contributing an item

1. Create `items/<id>/` with an `item.json` (CATALOG.md §1–§2) and the files it names. The id is the folder name and
   is never reused. Templates start at `1.0.0`; every later change raises `version` and adds an entry to `changes`.
2. Write every text in English and German (German uses "Sie"; texts to customers may add `de-informal`).
3. Run `npm test` and `npm run validate`. Check a template in a running suite once (the suite validates the content
   with its own rules on install; the repository checks only the shape).
4. Open a pull request. A reviewer checks the content and, for plugins and protocol-based integrations, the scopes
   (as few as the plugin needs), the endpoint's owner and the plugin's handling of the secret and token
   (PROTOCOL.md §7).

## Never in this repository

This repository is public. Never add customer names or data, people's personal data, credentials, keys, tokens,
internal host names or addresses, screenshots of real systems, or content you have no right to publish. Example
values use `example.com` / `example.org` and invented names.

## Plugins

A plugin's code does not live here; only its manifest does. Its endpoint must be operated by its publisher
(`hosting: "publisher"`) or by whoever installs it (`hosting: "self"`). `sdk/sxp.mjs` implements the protocol's
plugin side, `examples/hello-plugin` shows a whole plugin.
