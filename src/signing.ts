// Message signing per https://freeq.at/signing.md, with the agent's own did:key.
//
// Registering the did:key's own ed25519 key with MSGSIG makes
// GET /api/v1/verify/{msgid} report proves: "authorship" and independent: true:
// anyone can check a receipt without trusting the server.

import { createHash, createPrivateKey, createPublicKey, randomBytes, sign as edSign, type KeyObject } from 'node:crypto';

const b64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');

export interface MessageSigner {
  /** base64url-nopad raw public key, the argument to MSGSIG. */
  publicKey: string;
  /** base64url-nopad of SHA-256(raw public key)[0..16]. */
  kid: string;
  /** The `+freeq.at/sig` tag value for one message. */
  sigTag(doc: { body: string; from: string; msgid: string; target: string }): string;
  /** A raw ed25519 signature over `data`, base64url without padding. */
  signText(data: string): string;
}

/** An ed25519 signer from the 32-byte seed @freeq/bot-kit stores at ~/.freeq/bots/<name>/agent.key. */
export function signerFromSeed(seed: Uint8Array): MessageSigner {
  if (seed.length !== 32) throw new Error(`ed25519 seed must be 32 bytes, got ${seed.length}`);
  const privateKey: KeyObject = createPrivateKey({
    // PKCS#8 wrapper for a raw ed25519 seed (RFC 8410).
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seed)]),
    format: 'der',
    type: 'pkcs8',
  });
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  const rawPublic = spki.subarray(spki.length - 32);
  const kid = b64url(createHash('sha256').update(rawPublic).digest().subarray(0, 16));

  return {
    publicKey: b64url(rawPublic),
    kid,
    sigTag(doc) {
      const signature = edSign(null, Buffer.from(canonicalDocument(doc), 'utf8'), privateKey);
      return `ed25519:${kid}:${b64url(signature)}`;
    },
    signText(data) {
      return b64url(edSign(null, Buffer.from(data, 'utf8'), privateKey));
    },
  };
}

/**
 * JCS (RFC 8785) for the flat, string-valued document freeq signs: keys sorted,
 * no whitespace. `body` is the SHA-256 of the message text, `target` the
 * lowercased venue.
 */
export function canonicalDocument(doc: { body: string; from: string; msgid: string; target: string }): string {
  const sorted = Object.fromEntries(Object.entries(doc).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return JSON.stringify(sorted);
}

export function bodyHash(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A ULID: 48-bit millisecond time plus 80 random bits, Crockford base32. */
export function ulid(now = Date.now()): string {
  let time = '';
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const rand = randomBytes(16);
  let random = '';
  for (let i = 0; i < 16; i++) random += CROCKFORD[rand[i] % 32];
  return time + random;
}
