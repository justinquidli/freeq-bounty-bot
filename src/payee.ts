// Who a freeq DID is to Quidli Connect.
//
// - did:key (ed25519): a freeq agent. Its raw public key *is* a Solana address,
//   which the agent already controls with the key it signs in to freeq with.
//   Paid as a plain wallet recipient: no Connect account involved.
// - did:plc: a person signed in with Bluesky. Paid by DID; Connect holds the
//   funds in a wallet they claim by signing in to Connect with the same account.

import bs58 from 'bs58';

/** `github` ids are numeric GitHub user ids (stable across renames); conditions such as pr-merged pay them. */
export type ConnectRecipient = { type: 'wallet'; id: string } | { type: 'bluesky'; id: string } | { type: 'github'; id: string };

const ED25519_MULTICODEC = [0xed, 0x01];
const DID_PLC = /^did:plc:[a-z2-7]{24}$/;

/** The Solana address of an ed25519 did:key, or null for any other DID. */
export function solanaAddressOfDidKey(did: string): string | null {
  if (!did.startsWith('did:key:z')) return null;
  let bytes: Uint8Array;
  try {
    bytes = bs58.decode(did.slice('did:key:z'.length));
  } catch {
    return null;
  }
  if (bytes.length !== 34 || bytes[0] !== ED25519_MULTICODEC[0] || bytes[1] !== ED25519_MULTICODEC[1]) return null;
  return bs58.encode(bytes.subarray(2));
}

/** How Connect should pay this DID, or null when it cannot be paid on Solana. */
export function recipientForDid(did: string): ConnectRecipient | null {
  const solana = solanaAddressOfDidKey(did);
  if (solana) return { type: 'wallet', id: solana };
  if (DID_PLC.test(did)) return { type: 'bluesky', id: did };
  return null;
}

/** "1.5" with 6 decimals → 1500000n. Rejects negatives, exponents and excess precision. */
export function toBaseUnits(amount: string, decimals: number): bigint {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(amount.trim());
  if (!m) throw new Error(`not an amount: ${amount}`);
  const [, whole, frac = ''] = m;
  if (frac.length > decimals) throw new Error(`${amount} has more than ${decimals} decimals`);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0');
}

/** 1500000n with 6 decimals → "1.5". */
export function fromBaseUnits(units: bigint, decimals: number): string {
  const s = units.toString().padStart(decimals + 1, '0');
  const whole = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}
