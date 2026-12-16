// freeq-task-bot: configuration from the environment (see .env.example), then run.

import { FreeqBot } from '@freeq/bot-kit';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { TaskBook, emptyState, type BookState } from './book.ts';
import { TaskBot, parseDuration, type Token } from './bot.ts';
import { ConnectClient, MIN_SOL_FOR_A_PAYOUT } from './connect.ts';
import { ContestCondition } from './conditions/contest.ts';
import { GitHub, PrMergedCondition, PrReviewedCondition } from './conditions/pr-merged.ts';
import { Judge } from './judge.ts';
import { fromBaseUnits, solanaAddressOfDidKey, toBaseUnits } from './payee.ts';
import { signerFromSeed } from './signing.ts';

function env(name: string, fallback?: string): string {
  const v = process.env[name]?.trim();
  if (v) return v;
  if (fallback !== undefined) return fallback;
  console.error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
  process.exit(1);
}

const name = env('BOT_NAME', 'task-bot');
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
  perTask: units(env('BUDGET_PER_TASK', '2')),
  autoPayLimit: units(env('AUTO_PAY_LIMIT', '1')),
  maxSubmissions: Number(env('MAX_SUBMISSIONS', '20')),
};

const defaultDuration = parseDuration(env('TASK_DURATION', '5m'));
if (defaultDuration === null || defaultDuration < 60) {
  console.error('TASK_DURATION must be a time limit of at least 1m, such as 5m, 2h or 1d.');
  process.exit(1);
}

const judgeBaseUrl = process.env.JUDGE_BASE_URL?.trim();
const judge = judgeBaseUrl ? new Judge({ baseUrl: judgeBaseUrl, model: env('JUDGE_MODEL'), apiKey: process.env.JUDGE_API_KEY?.trim() }) : null;

// State lives next to the bot's key, where @freeq/bot-kit keeps it.
const botsRoot = process.env.FREEQ_BOTS_ROOT?.trim() || join(homedir(), '.freeq', 'bots');
const botDir = join(botsRoot, name);
mkdirSync(botDir, { recursive: true, mode: 0o700 });
const statePath = join(botDir, 'tasks.json');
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
const book = new TaskBook(state, policy, save);

let ownWallet = '';
const connect = new ConnectClient(env('CONNECT_API_KEY'), env('CONNECT_BASE_URL', 'https://api.connect.quid.li'));

// Check the Connect key before going live, so a bad key fails here and not in the middle of a payout.
{
  const r = await connect.balance(token.mint);
  if (!r.ok) {
    console.error(r.keyRejected ? `Connect rejected CONNECT_API_KEY: ${r.error}` : `Can't reach Connect to check the key: ${r.error}`);
    process.exit(1);
  }
  const { balance } = r;
  ownWallet = balance.walletAddress;
  const fmt = (units: bigint, decimals: number) => fromBaseUnits(units, decimals);
  console.log(`Agent wallet ${balance.walletAddress}: ${fmt(balance.token, token.decimals)} ${token.symbol}, ${fmt(balance.sol, 9)} SOL`);
  const largest = policy.perTask < policy.totalBudget ? policy.perTask : policy.totalBudget;
  if (token.mint !== null && balance.token < largest) {
    console.warn(`  warning: holds less ${token.symbol} than the largest task (${fmt(largest, token.decimals)}); payouts above that will fail`);
  }
  const solNeeded = token.mint === null ? largest + MIN_SOL_FOR_A_PAYOUT : MIN_SOL_FOR_A_PAYOUT;
  if (balance.sol < solNeeded) {
    console.warn(`  warning: under ${fmt(solNeeded, 9)} SOL; a payout to a new recipient may fail for fees and token-account rent`);
  }
  console.log('  note: a key can also be limited to certain tokens in the Connect dashboard; the API does not show that to the key itself');
}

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
const taskBot = new TaskBot({
  bot,
  book,
  connect,
  conditions: {
    contest: new ContestCondition(judge),
    // GitHub allows 60 unauthenticated requests an hour; a token (any, no scopes) lifts that to 5,000.
    prMerged: new PrMergedCondition(new GitHub(process.env.GITHUB_TOKEN?.trim() || undefined), { pollMs: process.env.GITHUB_TOKEN?.trim() ? 60_000 : 300_000 }),
    // Reviews PR diffs with the same model as the judge.
    prReviewed: new PrReviewedCondition(new GitHub(process.env.GITHUB_TOKEN?.trim() || undefined), judge, { pollMs: process.env.GITHUB_TOKEN?.trim() ? 60_000 : 300_000 }),
  },
  signer,
  ownerDid,
  homeChannel: channel,
  token,
  explorerTx: (hash) => `https://solscan.io/tx/${hash}`,
  defaultDurationS: defaultDuration,
  peopleMinScore: Number(env('PEOPLE_MIN_SCORE', '50')),
  ownWallet,
  allowSelfPayout: env('ALLOW_SELF_PAYOUT', 'false').toLowerCase() === 'true',
  notifyOwner: env('NOTIFY_OWNER', 'true').toLowerCase() !== 'false',
});

await bot.start();
await taskBot.start();

console.log(`${bot.identity.did} up as ${bot.client.nick} in ${channel}`);
console.log(`  own Solana address: ${solanaAddressOfDidKey(bot.identity.did)}`);
console.log(`  owner: ${ownerDid} · judge: ${judge ? judge.model : 'none (the owner picks from the submissions)'}`);
console.log(`  state: ${statePath}`);

const stop = (signal: string) => (taskBot.stop(), bot.stop(signal)).then(() => process.exit(0));
process.once('SIGINT', () => void stop('SIGINT'));
process.once('SIGTERM', () => void stop('SIGTERM'));
