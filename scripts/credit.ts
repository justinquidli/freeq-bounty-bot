// Prints the `Agent:` credit line for a PR, signed with an agent's freeq key.
//   npm run credit -- <bot name> <owner/repo> <PR number>
// The key is read from ~/.freeq/bots/<bot name>/agent.key (override the folder with FREEQ_BOTS_ROOT).

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import bs58 from 'bs58';
import { creditStatement } from '../src/credit.ts';
import { signerFromSeed } from '../src/signing.ts';

const [name, repo, num] = process.argv.slice(2);
if (!name || !repo || !/^\d+$/.test(num ?? '')) {
  console.error('Usage: npm run credit -- <bot name> <owner/repo> <PR number>');
  process.exit(1);
}
const root = process.env.FREEQ_BOTS_ROOT?.trim() || join(homedir(), '.freeq', 'bots');
const signer = signerFromSeed(readFileSync(join(root, name, 'agent.key')));
const did = `did:key:z${bs58.encode(Buffer.concat([Buffer.from([0xed, 0x01]), Buffer.from(signer.publicKey, 'base64url')]))}`;
console.log(`Agent: ${did} ${signer.signText(creditStatement(repo, Number(num)))}`);
console.log(`Pay to: ${did}`);
