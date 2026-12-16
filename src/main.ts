// freeq-bounty-bot: configuration from the environment (see .env.example), then run.

import { FreeqBot } from '@freeq/bot-kit';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { BountyBook, emptyState, type BookState } from './book.ts';
import { BountyBot, type Token } from './bot.ts';
import { ConnectClient } from './connect.ts';
import { Judge } from './judge.ts';
import { solanaAddressOfDidKey, toBaseUnits } from './payee.ts';
import { signerFromSeed } from './signing.ts';

function env(name: string, fallback?: string): string {
  const v = process.env[name]?.trim();
  if (v) return v;
  if (fallback !== undefined) return fallback;
  console.error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
  process.exit(1);
}

const name = env('BOT_NAME', 'bounty-bot');
const ownerDid = env('OWNER_DID');
const channel = env('CHANNEL').toLowerCase();
const token: Token = {
  symbol: env('TOKEN_SYMBOL', 'USDC'),
  decimals: Number(env('TOKEN_DECIMALS', '6')),
  mint: env('TOKEN_MINT', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v') === 'SOL' ? null : env('TOKEN_MINT', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'),
};
const units = (v: string) => toBaseUnits(v, token.decimals);
const policy = {
  totalBudget: units(env('BUDGET_TOTAL', '5')),
  perBounty: units(env('BUDGET_PER_BOUNTY', '2')),
  autoPayLimit: units(env('AUTO_PAY_LIMIT', '1')),
  claimCooldownS: Number(env('CLAIM_COOLDOWN_S', '30')),
};

const judgeBaseUrl = process.env.JUDGE_BASE_URL?.trim();
const judge = judgeBaseUrl ? new Judge({ baseUrl: judgeBaseUrl, model: env('JUDGE_MODEL'), apiKey: process.env.JUDGE_API_KEY?.trim() }) : null;

// State lives next to the bot's key, where @freeq/bot-kit keeps it.
const botsRoot = process.env.FREEQ_BOTS_ROOT?.trim() || join(homedir(), '.freeq', 'bots');
const botDir = join(botsRoot, name);
mkdirSync(botDir, { recursive: true, mode: 0o700 });
const statePath = join(botDir, 'bounties.json');
let state: BookState;
try {
  state = JSON.parse(readFileSync(statePath, 'utf8')) as BookState;
} catch {
  state = emptyState();
}
const save = (s: BookState) => {
  writeFileSync(`${statePath}.tmp`, JSON.stringify(s, null, 2), { mode: 0o600 });
  renameSync(`${statePath}.tmp`, statePath);
};
const book = new BountyBook(state, policy, save);

const bot = await FreeqBot.create({
  name,
  ownerDid,
  nick: env('BOT_NICK', name),
  url: env('FREEQ_URL', 'wss://irc.freeq.at/irc'),
  channels: [channel],
  actorClass: 'agent',
  // The bot registers its own did:key for signing (see src/signing.ts) instead of a per-session key.
  autoMsgSig: false,
  root: botsRoot,
});

const signer = signerFromSeed(readFileSync(join(botDir, 'agent.key')));
const bountyBot = new BountyBot({
  bot,
  book,
  connect: new ConnectClient(env('CONNECT_API_KEY'), env('CONNECT_BASE_URL', 'https://api.connect.quid.li')),
  judge,
  signer,
  ownerDid,
  homeChannel: channel,
  token,
  explorerTx: (hash) => `https://solscan.io/tx/${hash}`,
});

await bot.start();
await bountyBot.start();

console.log(`${bot.identity.did} up as ${bot.client.nick} in ${channel}`);
console.log(`  own Solana address: ${solanaAddressOfDidKey(bot.identity.did)}`);
console.log(`  owner: ${ownerDid} · judge: ${judge ? judge.model : 'none (every claim goes to the owner)'}`);
console.log(`  state: ${statePath}`);

const stop = (signal: string) => bot.stop(signal).then(() => process.exit(0));
process.once('SIGINT', () => void stop('SIGINT'));
process.once('SIGTERM', () => void stop('SIGTERM'));
