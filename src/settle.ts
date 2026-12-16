// Minimal Quidli Connect settlement listener for native freeq `bounty` acts.
//
// freeq enforces the bounty lifecycle (offer -> bid -> award -> submit -> accept-work)
// across federated servers. This listener watches GET /api/v1/actions for bounties
// whose offer and accept-work are authored by OWNER_DID, pays the assignee through
// Quidli Connect (within MAX_PAYOUT and Connect Limits), and posts the receipt.
//
// Run: npm run settle (uses .env; optional SETTLE_CHANNELS, SETTLE_MAX_PAYOUT, SETTLE_DRY_RUN).

import { FreeqBot } from '@freeq/bot-kit';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConnectClient } from './connect.ts';
import { fromBaseUnits, recipientForDid, toBaseUnits, type ConnectRecipient } from './payee.ts';

export interface TokenConfig {
  symbol: string;
  decimals: number;
  contract: string | null;
}

export interface ActionSummary {
  act_id: string;
  kind: string;
  offerer: string;
  assignee: string | null;
  state: string;
  venue: string;
  updated: number;
}

export interface ActionEvent {
  actor_did: string;
  event_id: string;
  canonical: string;
  confirm_state: string | null;
  signature: string;
  timestamp: number;
  venue: string;
}

export interface ActionDetail {
  act_id: string;
  venue: string;
  task: ActionSummary;
  events: ActionEvent[];
}

export interface SettlementPlan {
  actId: string;
  venue: string;
  title: string;
  assignee: string;
  recipient: ConnectRecipient;
  amount: bigint;
}

export type SettlementDecision = { ok: true; plan: SettlementPlan } | { ok: false; reason: string };

/** Parses "<amount> <SYMBOL>" matching the configured token (case-insensitive). Rejects <= 0 or mismatched symbols. */
export function parsePrice(raw: string | undefined, token: { symbol: string; decimals: number }): bigint | null {
  if (!raw) return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s+([A-Za-z0-9_-]+)\s*$/.exec(raw);
  if (!m) return null;
  if (m[2].toUpperCase() !== token.symbol.toUpperCase()) return null;
  try {
    const units = toBaseUnits(m[1], token.decimals);
    return units > 0n ? units : null;
  } catch {
    return null;
  }
}

function parseCanonical(raw: string): Record<string, string> | null {
  try {
    const obj = JSON.parse(raw) as unknown;
    return obj && typeof obj === 'object' ? (obj as Record<string, string>) : null;
  } catch {
    return null;
  }
}

/**
 * Decides whether a freeq bounty action is ready to settle for `ownerDid`.
 * Requires both the offer and an `accept-work` event authored by `ownerDid`.
 * Uses the awarded bid's `act-bid` price if present, otherwise the offer's `act-price`.
 */
export function settlementFor(
  detail: ActionDetail,
  opts: { ownerDid: string; token: { symbol: string; decimals: number }; maxPayout: bigint },
): SettlementDecision {
  const { task, events } = detail;
  if (task.kind !== 'bounty') return { ok: false, reason: `kind is ${task.kind}, not bounty` };
  if (task.offerer !== opts.ownerDid) return { ok: false, reason: 'not offered by owner' };
  if (!task.assignee) return { ok: false, reason: 'no assignee' };

  const parsed = events
    .map((e) => ({ event: e, c: parseCanonical(e.canonical) }))
    .filter((x): x is { event: ActionEvent; c: Record<string, string> } => x.c !== null && x.c.act === 'bounty');

  const accepted = parsed.find((x) => x.c['act-verb'] === 'accept-work' && x.event.actor_did === opts.ownerDid && x.c.from === opts.ownerDid);
  if (!accepted) return { ok: false, reason: 'no accept-work from owner' };

  const offer = parsed.find((x) => x.c['act-verb'] === 'offer' && x.event.actor_did === opts.ownerDid);
  if (!offer) return { ok: false, reason: 'no offer event from owner' };

  // Prefer the winning bid price when an award names a bid with `act-bid`; otherwise fall back to offer's `act-price`.
  const award = [...parsed].reverse().find((x) => x.c['act-verb'] === 'award' && x.event.actor_did === opts.ownerDid);
  const acceptedBidId = award?.c['act-accepts'];
  const winningBid = acceptedBidId ? parsed.find((x) => x.event.event_id === acceptedBidId && x.c['act-verb'] === 'bid') : undefined;
  const rawPrice = winningBid?.c['act-bid'] ?? offer.c['act-price'];

  const amount = parsePrice(rawPrice, opts.token);
  if (amount === null) return { ok: false, reason: `unpayable price "${rawPrice ?? ''}" for ${opts.token.symbol}` };
  if (amount > opts.maxPayout) {
    return { ok: false, reason: `price ${fromBaseUnits(amount, opts.token.decimals)} ${opts.token.symbol} exceeds max ${fromBaseUnits(opts.maxPayout, opts.token.decimals)}` };
  }

  const recipient = recipientForDid(task.assignee);
  if (!recipient) return { ok: false, reason: `unsupported assignee DID ${task.assignee}` };

  return {
    ok: true,
    plan: {
      actId: detail.act_id,
      venue: detail.venue || task.venue,
      title: offer.c['act-title'] ?? detail.act_id,
      assignee: task.assignee,
      recipient,
      amount,
    },
  };
}

export interface SettledRecord {
  status: 'pending' | 'paid' | 'failed';
  idempotencyKey: string;
  amount: string;
  assignee: string;
  transferHash?: string;
  error?: string;
  at: string;
}

export type SettledStore = Record<string, SettledRecord>;

export async function settleOnce(deps: {
  apiBase: string;
  ownerDid: string;
  channels: string[];
  token: TokenConfig;
  maxPayout: bigint;
  dryRun: boolean;
  connect: ConnectClient;
  store: SettledStore;
  saveStore: () => void;
  announce?: (venue: string, line: string) => void;
  log?: (line: string) => void;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const log = deps.log ?? console.log;
  const listRes = await fetchImpl(`${deps.apiBase.replace(/\/$/, '')}/api/v1/actions`, { signal: AbortSignal.timeout(15_000) });
  if (!listRes.ok) throw new Error(`GET /api/v1/actions: HTTP ${listRes.status}`);
  const { tasks = [] } = (await listRes.json()) as { tasks?: ActionSummary[] };

  const allowedChannels = new Set(deps.channels.map((c) => c.toLowerCase()));

  for (const task of tasks) {
    if (task.kind !== 'bounty' || task.offerer !== deps.ownerDid || !task.assignee) continue;
    if (allowedChannels.size > 0 && !allowedChannels.has(task.venue.toLowerCase())) continue;

    const prev = deps.store[task.act_id];
    if (prev && (prev.status === 'paid' || prev.status === 'failed')) continue;

    const detailRes = await fetchImpl(`${deps.apiBase.replace(/\/$/, '')}/api/v1/actions/${encodeURIComponent(task.act_id)}`, {
      signal: AbortSignal.timeout(15_000),
    });
    if (!detailRes.ok) {
      log(`bounty ${task.act_id}: GET detail HTTP ${detailRes.status}`);
      continue;
    }
    const detail = (await detailRes.json()) as ActionDetail;
    const decision = settlementFor(detail, { ownerDid: deps.ownerDid, token: deps.token, maxPayout: deps.maxPayout });
    if (!decision.ok) continue;

    const { plan } = decision;
    const humanAmount = `${fromBaseUnits(plan.amount, deps.token.decimals)} ${deps.token.symbol}`;

    if (deps.dryRun) {
      log(`[dry-run] would pay ${humanAmount} to ${plan.assignee} for bounty ${plan.actId} ("${plan.title}") in ${plan.venue}`);
      continue;
    }

    // Persist the idempotency key before calling Connect so a crash mid-flight never double-pays.
    const idempotencyKey = prev?.idempotencyKey ?? randomUUID();
    deps.store[plan.actId] = {
      status: 'pending',
      idempotencyKey,
      amount: plan.amount.toString(),
      assignee: plan.assignee,
      at: new Date().toISOString(),
    };
    deps.saveStore();

    const result = await deps.connect.drop({
      recipient: plan.recipient,
      amount: plan.amount,
      tokenContract: deps.token.contract,
      idempotencyKey,
    });

    if (!result.ok) {
      deps.store[plan.actId] = {
        status: result.retryable ? 'pending' : 'failed',
        idempotencyKey,
        amount: plan.amount.toString(),
        assignee: plan.assignee,
        error: result.error,
        at: new Date().toISOString(),
      };
      deps.saveStore();
      log(`bounty ${plan.actId}: payout failed (${result.error})`);
      continue;
    }

    deps.store[plan.actId] = {
      status: 'paid',
      idempotencyKey,
      amount: plan.amount.toString(),
      assignee: plan.assignee,
      transferHash: result.transferHash,
      at: new Date().toISOString(),
    };
    deps.saveStore();

    const receipt = `https://solscan.io/tx/${result.transferHash}`;
    log(`paid bounty ${plan.actId}: ${humanAmount} -> ${plan.assignee} (${receipt})`);
    deps.announce?.(plan.venue, `Paid ${humanAmount} to ${plan.assignee} for bounty ${plan.actId} ("${plan.title}") via Quidli Connect. Receipt: ${receipt}`);
  }
}

async function main(): Promise<void> {
  const env = (name: string, fallback?: string): string => {
    const v = process.env[name]?.trim();
    if (v) return v;
    if (fallback !== undefined) return fallback;
    console.error(`Missing ${name}`);
    process.exit(1);
  };

  const apiBase = env('FREEQ_API_BASE', 'https://irc.freeq.at');
  const ownerDid = env('OWNER_DID');
  const offererDid = env('SETTLE_OFFERER_DID', ownerDid);
  const token: TokenConfig = {
    symbol: env('TOKEN_SYMBOL', 'USDC'),
    decimals: Number(env('TOKEN_DECIMALS', '6')),
    contract: process.env.TOKEN_CONTRACT?.trim() || 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  };
  const maxPayout = toBaseUnits(env('SETTLE_MAX_PAYOUT', env('AUTO_PAY_LIMIT', '0.01')), token.decimals);
  const pollMs = Number(env('SETTLE_POLL_MS', '10000'));
  const dryRun = env('SETTLE_DRY_RUN', 'false').toLowerCase() === 'true';
  const channels = (process.env.SETTLE_CHANNELS ?? process.env.CHANNEL ?? '')
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);

  const botName = env('SETTLE_BOT_NAME', env('BOT_NAME', 'quidli-tasks'));
  const root = process.env.FREEQ_BOTS_ROOT?.trim() || join(homedir(), '.freeq', 'bots');
  const storePath = join(root, botName, 'settled-bounties.json');
  mkdirSync(dirname(storePath), { recursive: true });
  const store: SettledStore = existsSync(storePath) ? (JSON.parse(readFileSync(storePath, 'utf8')) as SettledStore) : {};
  const saveStore = () => writeFileSync(storePath, JSON.stringify(store, null, 2), { mode: 0o600 });

  const connect = new ConnectClient(env('CONNECT_API_KEY'), env('CONNECT_API_URL', 'https://api.connect.quid.li'));

  let announce: ((venue: string, line: string) => void) | undefined;
  let bot: FreeqBot | undefined;
  if (env('SETTLE_ANNOUNCE', 'false').toLowerCase() === 'true' && channels.length > 0) {
    bot = await FreeqBot.create({
      name: botName,
      ownerDid,
      nick: env('SETTLE_BOT_NICK', `${botName}-pay`),
      url: env('FREEQ_URL', 'wss://irc.freeq.at/irc'),
      channels,
      actorClass: 'agent',
    });
    await bot.start();
    announce = (venue, line) => bot!.client.sendMessage(venue, line);
  }

  const log = (line: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${line}`);
  log(
    `watching ${apiBase}/api/v1/actions for bounties by ${offererDid}` +
      `${channels.length ? ` in ${channels.join(', ')}` : ' (all channels)'}; max ${fromBaseUnits(maxPayout, token.decimals)} ${token.symbol}` +
      `${dryRun ? ' [DRY RUN]' : ''}`,
  );

  const tick = () =>
    settleOnce({ apiBase, ownerDid: offererDid, channels, token, maxPayout, dryRun, connect, store, saveStore, announce, log }).catch((err: unknown) =>
      log(`poll error: ${(err as Error).message}`),
    );

  await tick();
  const interval = setInterval(() => void tick(), pollMs);

  const stop = async () => {
    clearInterval(interval);
    if (bot) await bot.stop('shutdown');
    process.exit(0);
  };
  process.once('SIGINT', () => void stop());
  process.once('SIGTERM', () => void stop());
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await main();
}
