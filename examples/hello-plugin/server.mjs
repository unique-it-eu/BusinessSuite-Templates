#!/usr/bin/env node
// npm run hello: serves the hello plugin at http://localhost:${PORT:-3900}/ (put a TLS proxy in front of it; the
// suite calls https endpoints only, unless MARKETPLACE_ALLOW_PRIVATE_HOSTS=true for a local test).
import http from 'node:http';
import { nodeListener } from '../../sdk/sxp.mjs';
import { helloPlugin } from './plugin.mjs';

const port = Number(process.env.PORT ?? 3900);
http.createServer(nodeListener(helloPlugin().handler)).listen(port, () => console.log(`hello plugin on :${port}`));
