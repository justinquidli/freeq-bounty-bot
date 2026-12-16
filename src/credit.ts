// Agent credit and agent payouts on pull requests, from lines in the PR description.
//
//   Agent: did:key:z6Mk… <signature>
//     The agent that wrote the PR, proven: the signature is the agent's key signing
//     "freeq-paid-tasks credit v1: <owner/repo>#<number>", so the line can't be
//     copied onto another PR. Print one with `npm run credit`.
//
//   Pay to: did:key:z6Mk…
//     Pay this agent's own key (its Solana address) instead of the PR's GitHub author.
//
// Both are read from the PR description when it's merged. Anyone who can edit
// the description (its author, and the repo's maintainers) can set them; the
// maintainer's merge is the approval either way.

import { createPublicKey, verify } from 'node:crypto';
import bs58 from 'bs58';
import { solanaAddressOfDidKey } from './payee.ts';

export function creditStatement(repo: string, number: number): string {
  return `freeq-paid-tasks credit v1: ${repo.toLowerCase()}#${number}`;
}

/** The raw ed25519 public key of a did:key, or null for any other DID. */
function publicKeyOf(did: string): Buffer | null {
  if (!solanaAddressOfDidKey(did)) return null;
  return Buffer.from(bs58.decode(did.slice('did:key:z'.length)).subarray(2));
}

/** The agent credited in a PR description, and whether its signature checks out for this PR. */
export function readCredit(body: string | null, repo: string, number: number): { did: string; verified: boolean } | null {
  const m = /^[ \t]*Agent:[ \t]*(did:key:z[1-9A-HJ-NP-Za-km-z]+)[ \t]+([A-Za-z0-9_-]+)[ \t]*$/im.exec(body ?? '');
  if (!m) return null;
  const pub = publicKeyOf(m[1]);
  if (!pub) return { did: m[1], verified: false };
  const key = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), pub]), format: 'der', type: 'spki' });
  let verified = false;
  try {
    verified = verify(null, Buffer.from(creditStatement(repo, number), 'utf8'), key, Buffer.from(m[2], 'base64url'));
  } catch {
    verified = false;
  }
  return { did: m[1], verified };
}

/** The agent key a PR description asks to be paid, if it names an ed25519 did:key. */
export function readPayTo(body: string | null): { did: string; wallet: string } | null {
  const m = /^[ \t]*Pay to:[ \t]*(did:key:z[1-9A-HJ-NP-Za-km-z]+)[ \t]*$/im.exec(body ?? '');
  const wallet = m ? solanaAddressOfDidKey(m[1]) : null;
  return m && wallet ? { did: m[1], wallet } : null;
}
