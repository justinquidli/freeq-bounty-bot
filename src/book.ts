// Bounties, budget and the decisions the bot makes. No I/O beyond the
// load/save functions it is given, so every rule here is unit-tested.
//
// Budget rules (the owner's policy, set in config):
// - totalBudget: everything ever paid plus everything currently offered must
//   stay under it. Offering a bounty reserves its amount.
// - perBounty: no single bounty above it.
// - autoPayLimit: the agent pays a claim it judges complete on its own only up
//   to this amount. Above it, the claim waits for the owner's `!pay`.
// - paused: no new bounties and no autonomous payouts. The owner's own `!pay`
//   still works.

import { randomUUID } from 'node:crypto';
import type { Verdict } from './judge.ts';

export type BountyStatus = 'open' | 'awaiting_owner' | 'paying' | 'paid' | 'closed';

export interface Claim {
  did: string;
  nick: string;
  proof: string;
  verdict?: Verdict;
}

export interface Bounty {
  id: number;
  task: string;
  /** Smallest token units, as a decimal string (JSON has no bigint). */
  amount: string;
  status: BountyStatus;
  createdAt: string;
  /** People-only bounty: claimants need at least this Quidli score (Connect's reputation, 0–100). */
  minScore?: number;
  /** The claim waiting on the owner, or being paid. */
  claim?: Claim;
  /** Set before Connect is called, so a restart retries with the same key and never pays twice. */
  idempotencyKey?: string;
  transferHash?: string;
  paidAt?: string;
}

export interface BookState {
  nextId: number;
  paused: boolean;
  /** Smallest token units paid so far. */
  spent: string;
  bounties: Bounty[];
}

export interface Policy {
  totalBudget: bigint;
  perBounty: bigint;
  autoPayLimit: bigint;
  /** Seconds a DID must wait between claims. */
  claimCooldownS: number;
}

export type ClaimDecision =
  | { kind: 'rejected'; reason: string }
  | { kind: 'judge' }
  | { kind: 'await_owner'; reason: string };

export type AfterVerdict = { kind: 'pay' } | { kind: 'await_owner'; reason: string } | { kind: 'rejected'; reason: string };

export const emptyState = (): BookState => ({ nextId: 1, paused: false, spent: '0', bounties: [] });

const LIVE: BountyStatus[] = ['open', 'awaiting_owner', 'paying'];

export class BountyBook {
  private readonly lastClaimAt = new Map<string, number>();

  constructor(
    private state: BookState,
    private readonly policy: Policy,
    private readonly save: (state: BookState) => void,
    private readonly now: () => number = Date.now,
  ) {}

  get paused(): boolean {
    return this.state.paused;
  }

  get spent(): bigint {
    return BigInt(this.state.spent);
  }

  /** Paid plus currently offered. */
  get committed(): bigint {
    return this.spent + this.state.bounties.filter((b) => LIVE.includes(b.status)).reduce((sum, b) => sum + BigInt(b.amount), 0n);
  }

  get remaining(): bigint {
    return this.policy.totalBudget - this.committed;
  }

  get(id: number): Bounty | undefined {
    return this.state.bounties.find((b) => b.id === id);
  }

  live(): Bounty[] {
    return this.state.bounties.filter((b) => LIVE.includes(b.status));
  }

  /** Bounties a restart must finish paying: their Connect call may or may not have gone through. */
  inFlight(): Bounty[] {
    return this.state.bounties.filter((b) => b.status === 'paying');
  }

  create(task: string, amount: bigint, opts: { minScore?: number } = {}): { ok: true; bounty: Bounty } | { ok: false; reason: string } {
    if (this.state.paused) return { ok: false, reason: 'paused by the owner' };
    if (amount <= 0n) return { ok: false, reason: 'amount must be above zero' };
    if (amount > this.policy.perBounty) return { ok: false, reason: 'over the per-bounty limit' };
    if (amount > this.remaining) return { ok: false, reason: 'over the remaining budget' };
    const trimmed = task.trim();
    if (!trimmed) return { ok: false, reason: 'the task is empty' };
    const bounty: Bounty = {
      id: this.state.nextId++,
      task: trimmed.slice(0, 400),
      amount: amount.toString(),
      status: 'open',
      createdAt: new Date(this.now()).toISOString(),
      ...(opts.minScore !== undefined ? { minScore: opts.minScore } : {}),
    };
    this.state.bounties.push(bounty);
    this.save(this.state);
    return { ok: true, bounty };
  }

  close(id: number): Bounty | undefined {
    const b = this.get(id);
    if (!b || !['open', 'awaiting_owner'].includes(b.status)) return undefined;
    b.status = 'closed';
    delete b.claim;
    this.save(this.state);
    return b;
  }

  setPaused(paused: boolean): void {
    this.state.paused = paused;
    this.save(this.state);
  }

  /** First gate for `!claim`: is this claim even eligible, and does it go to the judge or the owner? */
  receiveClaim(
    id: number,
    claim: Claim,
    ctx: { botDid: string; ownerDid: string; payable: boolean; judgeAvailable: boolean; score?: number | null },
  ): ClaimDecision {
    const b = this.get(id);
    if (!b) return { kind: 'rejected', reason: `there is no bounty #${id}` };
    if (b.status === 'awaiting_owner') return { kind: 'rejected', reason: `#${id} already has a claim waiting on the owner` };
    if (b.status !== 'open') return { kind: 'rejected', reason: `#${id} is ${b.status.replace('_', ' ')}` };
    if (claim.did === ctx.botDid) return { kind: 'rejected', reason: 'the bot cannot claim its own bounty' };
    if (claim.did === ctx.ownerDid) return { kind: 'rejected', reason: 'the owner cannot claim their own bounty' };
    if (!ctx.payable) return { kind: 'rejected', reason: 'only a did:key agent or a Bluesky (did:plc) account can be paid' };
    if (!claim.proof.trim()) return { kind: 'rejected', reason: 'add your work after the bounty number' };
    if (b.minScore !== undefined) {
      const score = ctx.score ?? null;
      if (score === null || score < b.minScore) {
        return {
          kind: 'rejected',
          reason: `#${id} is for people with a Quidli score of ${b.minScore}+ (yours: ${score ?? 'none'}); link accounts at connect.quid.li to build one`,
        };
      }
    }

    const last = this.lastClaimAt.get(claim.did);
    if (last !== undefined && this.now() - last < this.policy.claimCooldownS * 1000) {
      return { kind: 'rejected', reason: `wait ${this.policy.claimCooldownS}s between claims` };
    }
    this.lastClaimAt.set(claim.did, this.now());

    if (!ctx.judgeAvailable) {
      this.hold(b, claim);
      return { kind: 'await_owner', reason: 'no judge is configured' };
    }
    return { kind: 'judge' };
  }

  /** What the judge's verdict leads to. */
  afterVerdict(id: number, claim: Claim): AfterVerdict {
    const b = this.get(id);
    if (!b || b.status !== 'open') return { kind: 'rejected', reason: `#${id} is no longer open` };
    if (!claim.verdict?.approve) return { kind: 'rejected', reason: claim.verdict?.reason ?? 'not approved' };
    if (this.state.paused) {
      this.hold(b, claim);
      return { kind: 'await_owner', reason: 'the bot is paused' };
    }
    if (BigInt(b.amount) > this.policy.autoPayLimit) {
      this.hold(b, claim);
      return { kind: 'await_owner', reason: 'above the auto-pay limit' };
    }
    this.startPaying(b, claim);
    return { kind: 'pay' };
  }

  /** The owner's `!pay <id>`: pays the claim waiting on them. */
  ownerApproves(id: number): { ok: true; bounty: Bounty } | { ok: false; reason: string } {
    const b = this.get(id);
    if (!b) return { ok: false, reason: `there is no bounty #${id}` };
    if (b.status !== 'awaiting_owner' || !b.claim) return { ok: false, reason: `#${id} has no claim waiting on you` };
    this.startPaying(b, b.claim);
    return { ok: true, bounty: b };
  }

  /** The owner's `!reject <id>`: turns down the waiting claim and reopens the bounty. */
  ownerRejects(id: number): Bounty | undefined {
    const b = this.get(id);
    if (!b || b.status !== 'awaiting_owner') return undefined;
    b.status = 'open';
    delete b.claim;
    this.save(this.state);
    return b;
  }

  paid(id: number, transferHash: string): Bounty {
    const b = this.must(id);
    b.status = 'paid';
    b.transferHash = transferHash;
    b.paidAt = new Date(this.now()).toISOString();
    this.state.spent = (this.spent + BigInt(b.amount)).toString();
    this.save(this.state);
    return b;
  }

  /** A payout the bot itself called off before sending (for example, a payment to its own wallet): the bounty reopens. */
  cancelPayout(id: number): Bounty {
    const b = this.must(id);
    b.status = 'open';
    delete b.claim;
    delete b.idempotencyKey;
    this.save(this.state);
    return b;
  }

  /** A payout Connect refused: back to the owner, with a fresh key so the next attempt is a new send. */
  payFailed(id: number): Bounty {
    const b = this.must(id);
    b.status = 'awaiting_owner';
    delete b.idempotencyKey;
    this.save(this.state);
    return b;
  }

  private hold(b: Bounty, claim: Claim): void {
    b.status = 'awaiting_owner';
    b.claim = claim;
    this.save(this.state);
  }

  private startPaying(b: Bounty, claim: Claim): void {
    b.status = 'paying';
    b.claim = claim;
    b.idempotencyKey ??= randomUUID();
    this.save(this.state);
  }

  private must(id: number): Bounty {
    const b = this.get(id);
    if (!b) throw new Error(`no bounty #${id}`);
    return b;
  }
}
