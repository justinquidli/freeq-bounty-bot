// The chat side: commands in, signed messages out, payouts through Connect.

import type { FreeqBot } from '@freeq/bot-kit';
import type { Message } from '@freeq/sdk';
import { BountyBook, type Bounty, type Claim } from './book.ts';
import type { ConnectClient } from './connect.ts';
import type { Judge } from './judge.ts';
import { fromBaseUnits, recipientForDid, toBaseUnits } from './payee.ts';
import { bodyHash, ulid, type MessageSigner } from './signing.ts';

export interface Token {
  symbol: string;
  decimals: number;
  /** SPL mint, or null for native SOL. */
  mint: string | null;
}

export interface BountyBotDeps {
  bot: FreeqBot;
  book: BountyBook;
  connect: ConnectClient;
  judge: Judge | null;
  signer: MessageSigner;
  ownerDid: string;
  /** Where receipts for payouts resumed after a restart are posted. */
  homeChannel: string;
  token: Token;
  explorerTx: (hash: string) => string;
  /** Minimum Quidli score for `people:` bounties. */
  peopleMinScore: number;
  /** The Connect wallet the bot pays from (its API key owner's), on Solana. */
  ownWallet: string;
  /** Pay claimants who resolve to the bot's own wallet. Off by default: no money would move. */
  allowSelfPayout: boolean;
  log?: (line: string) => void;
}

const HELP = [
  'Anyone: !bounties · !budget · !claim <id> <your work>',
  'Owner: !bounty <amount> [people:] <task> · !pay <id> · !reject <id> · !close <id> · !pause · !resume',
].join(' | ');

export class BountyBot {
  private signingReady = false;
  private readonly botDid: string;
  private readonly log: (line: string) => void;

  constructor(private readonly d: BountyBotDeps) {
    this.botDid = d.bot.identity.did;
    this.log = d.log ?? ((line) => console.log(line));
  }

  /** Registers the did:key's own key for message signing, then listens. Call after bot.start(). */
  async start(): Promise<void> {
    this.d.bot.on('raw', (line: string) => {
      if (/\bMSGSIG OK\b/.test(line)) {
        if (!this.signingReady) this.log('signing: messages are signed with the did:key (verify reports independent: true)');
        this.signingReady = true;
      } else if (/\bFAIL MSGSIG\b/.test(line)) {
        this.signingReady = false;
        this.log(`signing refused, falling back to server-signed messages: ${line}`);
      }
    });
    // Re-register after every reconnect: the key is filed per connection.
    this.d.bot.on('registered', () => this.registerSigningKey());
    this.registerSigningKey();

    this.d.bot.on('message', (venue: string, msg: Message) => {
      if (msg.isSelf || msg.isSystem || !msg.text.startsWith('!')) return;
      const replyTo = venue.startsWith('#') ? venue : msg.from;
      this.handle(replyTo, msg).catch((error: unknown) => this.log(`error handling "${msg.text}": ${(error as Error).stack ?? error}`));
    });

    // A payout that was in flight when the bot stopped: retry with the same idempotency key.
    for (const b of this.d.book.inFlight()) void this.pay(b, null);
  }

  private registerSigningKey(): void {
    this.signingReady = false;
    this.d.bot.client.raw(`MSGSIG ${this.d.signer.publicKey}`);
  }

  /** PRIVMSG signed with the bot's own key (see signing.md), or server-signed until MSGSIG is acknowledged. */
  say(target: string, text: string): void {
    const line = text.replace(/[\r\n]+/g, ' ').slice(0, 420);
    if (!this.signingReady) {
      this.d.bot.client.sendMessage(target, line);
      return;
    }
    const msgid = ulid();
    const tag = this.d.signer.sigTag({ body: bodyHash(line), from: this.botDid, msgid, target: target.toLowerCase() });
    this.d.bot.client.raw(`@+freeq.at/eventid=${msgid};+freeq.at/sig=${tag} PRIVMSG ${target} :${line}`);
  }

  private amount(units: bigint | string): string {
    return `${fromBaseUnits(BigInt(units), this.d.token.decimals)} ${this.d.token.symbol}`;
  }

  private async handle(venue: string, msg: Message): Promise<void> {
    const [command, ...rest] = msg.text.trim().split(/\s+/);
    const args = rest.join(' ');
    const senderDid = await this.d.bot.resolveSenderDid(msg);
    const isOwner = senderDid === this.d.ownerDid;
    const ownerOnly = () => this.say(venue, `${msg.from}: only this bot's owner can do that`);

    switch (command.toLowerCase()) {
      case '!help':
        return this.say(venue, HELP);

      case '!bounties': {
        const live = this.d.book.live();
        if (!live.length) return this.say(venue, 'No open bounties.');
        return this.say(venue, live.map((b) => `#${b.id} ${this.amount(b.amount)} [${b.status.replace('_', ' ')}] ${b.task}`).join(' · '));
      }

      case '!budget': {
        const b = this.d.book;
        return this.say(
          venue,
          `Paid ${this.amount(b.spent)} · ${this.amount(b.remaining)} left to offer · ${b.paused ? 'paused' : 'running'}`,
        );
      }

      case '!bounty': {
        if (!isOwner) return ownerOnly();
        const m = /^(\d+(?:\.\d+)?)\s+(.+)$/.exec(args);
        if (!m) return this.say(venue, `Usage: !bounty <amount in ${this.d.token.symbol}> <task>`);
        let units: bigint;
        try {
          units = toBaseUnits(m[1], this.d.token.decimals);
        } catch (error) {
          return this.say(venue, `Not an amount: ${(error as Error).message}`);
        }
        const people = /^people:\s*/i.exec(m[2]);
        const task = people ? m[2].slice(people[0].length) : m[2];
        const r = this.d.book.create(task, units, people ? { minScore: this.d.peopleMinScore } : {});
        if (!r.ok) return this.say(venue, `Can't offer that: ${r.reason}.`);
        const forWhom = r.bounty.minScore !== undefined ? ` People only: claimants need a Quidli score of ${r.bounty.minScore}+.` : '';
        return this.say(venue, `Bounty #${r.bounty.id} open: ${this.amount(r.bounty.amount)} for "${r.bounty.task}".${forWhom} Claim with !claim ${r.bounty.id} <your work>.`);
      }

      case '!claim': {
        const m = /^#?(\d+)\s*([\s\S]*)$/.exec(args);
        if (!m) return this.say(venue, 'Usage: !claim <id> <your work>');
        const id = Number(m[1]);
        if (!senderDid) return this.say(venue, `${msg.from}: sign in (Bluesky, or an agent did:key) to claim; guests can't be paid.`);
        const claim: Claim = { did: senderDid, nick: msg.from, proof: m[2].slice(0, 1500) };
        const recipient = recipientForDid(senderDid);
        let score: number | null | undefined;
        if (this.d.book.get(id)?.minScore !== undefined && recipient) {
          const s = await this.d.connect.quidliScore(recipient);
          if (!s.ok) return this.say(venue, `${msg.from}: couldn't check your Quidli score just now (${s.error}); try again shortly.`);
          score = s.score;
        }
        const decision = this.d.book.receiveClaim(id, claim, {
          score,
          botDid: this.botDid,
          ownerDid: this.d.ownerDid,
          payable: recipient !== null,
          judgeAvailable: this.d.judge !== null,
        });
        if (decision.kind === 'rejected') return this.say(venue, `${msg.from}: ${decision.reason}.`);
        if (decision.kind === 'await_owner') return this.say(venue, `${msg.from}: claim on #${id} noted; waiting on the owner (${decision.reason}). Owner: !pay ${id} or !reject ${id}.`);

        const bounty = this.d.book.get(id)!;
        const verdict = await this.d.judge!.judge(bounty.task, claim.proof);
        this.log(`judge(${this.d.judge!.model}) #${id} ${claim.did}: ${JSON.stringify(verdict)}`);
        const after = this.d.book.afterVerdict(id, { ...claim, verdict });
        if (after.kind === 'rejected') return this.say(venue, `${msg.from}: not yet for #${id}: ${after.reason}`);
        if (after.kind === 'await_owner') {
          return this.say(venue, `${msg.from}: judged complete (${verdict.reason}), but #${id} is ${after.reason}. Owner: !pay ${id} or !reject ${id}.`);
        }
        this.say(venue, `${msg.from}: judged complete (${verdict.reason}). Paying #${id}...`);
        return this.pay(bounty, venue);
      }

      case '!pay': {
        if (!isOwner) return ownerOnly();
        const r = this.d.book.ownerApproves(Number(args.replace('#', '')));
        if (!r.ok) return this.say(venue, `Can't pay: ${r.reason}.`);
        this.say(venue, `Owner approved #${r.bounty.id}. Paying...`);
        return this.pay(r.bounty, venue);
      }

      case '!reject': {
        if (!isOwner) return ownerOnly();
        const b = this.d.book.ownerRejects(Number(args.replace('#', '')));
        return this.say(venue, b ? `Claim on #${b.id} turned down; the bounty is open again.` : 'Nothing waiting on you there.');
      }

      case '!close': {
        if (!isOwner) return ownerOnly();
        const b = this.d.book.close(Number(args.replace('#', '')));
        return this.say(venue, b ? `#${b.id} closed; ${this.amount(b.amount)} back in the budget.` : "Can't close that one.");
      }

      case '!pause':
      case '!resume': {
        if (!isOwner) return ownerOnly();
        this.d.book.setPaused(command.toLowerCase() === '!pause');
        return this.say(venue, this.d.book.paused ? 'Paused: no new bounties, and every payout waits for the owner.' : 'Resumed.');
      }
    }
  }

  /** Pays the bounty's claim through Connect, then posts a receipt signed with the bot's own key. */
  private async pay(b: Bounty, venue: string | null): Promise<void> {
    const claim = b.claim!;
    const recipient = recipientForDid(claim.did)!;
    const where = venue ?? this.d.homeChannel;

    // A claimant whose identity is linked to the paying Connect account would be paid by itself:
    // no money moves, the budget is spent anyway, and the receipt would say "paid".
    if (!this.d.allowSelfPayout) {
      const resolved = await this.d.connect.solanaWalletOf(recipient);
      if (!resolved.ok) {
        this.log(`payout #${b.id}: couldn't check the recipient's wallet: ${resolved.error}`);
        this.d.book.payFailed(b.id);
        this.say(where, `Payout for #${b.id} is on hold: couldn't check the recipient's wallet (${resolved.error}). Owner: !pay ${b.id} to retry.`);
        return;
      }
      if (resolved.wallet === this.d.ownWallet) {
        this.d.book.cancelPayout(b.id);
        this.log(`payout #${b.id} refused: ${claim.did} resolves to the bot's own wallet ${this.d.ownWallet}`);
        this.say(where, `${claim.nick}: #${b.id} can't be paid to you: your account is linked to the Connect account that funds this bot, so it would pay itself. The bounty is open again.`);
        return;
      }
    }

    const result = await this.d.connect.drop({
      recipient,
      amount: BigInt(b.amount),
      tokenContract: this.d.token.mint,
      idempotencyKey: b.idempotencyKey!,
    });

    if (!result.ok) {
      this.log(`payout #${b.id} failed: ${result.error}`);
      if (result.retryable) {
        // Keep it in flight with the same key; the next restart (or !pay) retries without paying twice.
        this.say(where, `Payout for #${b.id} didn't go through yet (${result.error}); it will be retried.`);
        return;
      }
      this.d.book.payFailed(b.id);
      this.say(where, `Payout for #${b.id} failed: ${result.error}. Owner: !pay ${b.id} to retry.`);
      return;
    }

    this.d.book.paid(b.id, result.transferHash);
    const landed =
      recipient.type === 'wallet'
        ? `to its own did:key wallet ${recipient.id}`
        : 'to their Connect wallet; they claim it by signing in at connect.quid.li with Bluesky';
    this.log(`paid #${b.id} ${claim.did} ${result.transferHash}`);
    this.say(where, `Paid #${b.id}: ${this.amount(b.amount)} → ${claim.nick} (${claim.did}) ${landed}. Receipt: ${this.d.explorerTx(result.transferHash)}`);
  }
}
