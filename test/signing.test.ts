import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bodyHash, canonicalDocument, signerFromSeed, ulid } from '../src/signing.ts';

// Frozen vectors from https://github.com/freeq-irc/freeq/blob/main/spec/chat-signing-vectors.json
const { vectors } = JSON.parse(readFileSync(new URL('./chat-signing-vectors.json', import.meta.url), 'utf8')) as {
  vectors: Array<{
    name: string;
    seed: string;
    publicKey: string;
    kid: string;
    canonical: string;
    sigTag: string;
    input: { kind: string; bodyText?: string; from: string; msgid: string; target: string; reply?: unknown; edit?: unknown; tags?: unknown };
  }>;
};

// The bot sends plain messages only: no reply, edit, attachment or coordination tags.
const plain = vectors.filter((v) => v.input.kind === 'message' && v.input.bodyText !== undefined && !v.input.reply && !v.input.edit && !v.input.tags);

test('there are plain-message vectors to check against', () => {
  assert.ok(plain.length > 0);
});

for (const v of plain) {
  test(`reproduces freeq vector ${v.name} byte for byte`, () => {
    const signer = signerFromSeed(Buffer.from(v.seed, 'hex'));
    const doc = { body: bodyHash(v.input.bodyText!), from: v.input.from, msgid: v.input.msgid, target: v.input.target };
    assert.equal(signer.publicKey, v.publicKey);
    assert.equal(signer.kid, v.kid);
    assert.equal(canonicalDocument(doc), v.canonical);
    assert.equal(signer.sigTag(doc), v.sigTag);
  });
}

test('ulid is 26 Crockford characters and sorts by time', () => {
  const a = ulid(1_700_000_000_000);
  const b = ulid(1_700_000_000_001);
  assert.match(a, /^[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.ok(a.slice(0, 10) < b.slice(0, 10));
});
