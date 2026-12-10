// The cases both sides of the protocol must agree on; Business Suite's platform/server/src/sxp.test.ts reads a
// byte-identical copy of sxp.fixtures.json.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { actionAnswerProblems, cardAnswerProblems, signature } from '../sdk/sxp.mjs';
import { pluginProblems } from '../tools/catalog.mjs';

const fx = JSON.parse(fs.readFileSync(new URL('./sxp.fixtures.json', import.meta.url), 'utf8'));

test('signatures', () => {
  for (const s of fx.signatures) assert.equal(signature(s.secret, s.timestamp, s.body), s.signature);
});

test('manifests', () => {
  for (const c of fx.manifests) assert.equal(pluginProblems(c.manifest).length === 0, c.valid, `${c.name}: ${pluginProblems(c.manifest).join('; ')}`);
});

test('action answers', () => {
  for (const c of fx.actionAnswers) assert.equal(actionAnswerProblems(c.answer).length === 0, c.valid, c.name);
});

test('card answers', () => {
  for (const c of fx.cardAnswers) assert.equal(cardAnswerProblems(c.answer).length === 0, c.valid, `${c.name}: ${cardAnswerProblems(c.answer).join('; ')}`);
});
