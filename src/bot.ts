// The chat side: commands in, signed messages out, payouts through Connect.

import type { FreeqBot } from '@freeq/bot-kit';
import type { Message } from '@freeq/sdk';
import { TaskBook, type Task } from './book.ts';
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

export interface TaskBotDeps {
  bot: FreeqBot;
  book: TaskBook;
  connect: ConnectClient;
  judge: Judge | null;
  signer: MessageSigner;
  ownerDid: string;
  /** Where receipts for payouts resumed after a restart are posted. */
  homeChannel: string;
  token: Token;
  explorerTx: (hash: string) => string;
  /** Time limit for a task posted without one, in seconds. */
  defaultDurationS: number;
  /** Minimum Quidli score for `people:` tasks. */
  peopleMinScore: number;
  /** The agent wallet the bot pays from (its API key owner's), on Solana. */
  ownWallet: string;
  /** Pay submitters who resolve to the bot's own wallet. Off by default: no money would move. */
  allowSelfPayout: boolean;
  log?: (line: string) => void;
}

const HELP = [
  'Anyone: !tasks · !budget · !submit <id> <your work> (DM it to the bot to keep it private until the task closes)',
  'Owner: !task <amount> [time, e.g. 5m] [people:] <what to do> · !pay <id> [n] · !reject <id> · !close <id> · !pause · !resume',
].join(' | ');

/** Splits text into lines of at most `max` characters, at spaces where it can. IRC caps a line near 512 bytes. */
export function chunks(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    let cut = rest.lastIndexOf(' ', max);
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/** "90s", "5m", "2h", "1d" → seconds; null if it isn't a time limit. */
export function parseDuration(token: string): number | null {
  const m = /^(\d+)(s|m|h|d)$/i.exec(token);
  if (!m) return null;
  return Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[m[2].toLowerCase() as 's' | 'm' | 'h' | 'd'];
}

/** Seconds → "4m 12s", "2h 5m", "45s". */
export function formatDuration(s: number): string {
  s = Math.max(0, Math.round(s));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${s % 60 ? ` ${s % 60}s` : ''}`;
  if (s < 86400) return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60) ? ` ${Math.floor((s % 3600) / 60)}m` : ''}`;
  return `${Math.floor(s / 86400)}d${Math.floor((s % 86400) / 3600) ? ` ${Math.floor((s % 86400) / 3600)}h` : ''}`;
}

/** Ends a sentence, unless it ends in a #channel or #task: freeq would link the period too. */
const stop = (text: string) => (/#[\w-]+$/.test(text) ? text : `${text}.`);

const quote = (text: string, max: number) => `"${text.length > max ? `${text.slice(0, max - 1)}…` : text}"`;

export class TaskBot {
  private signingReady = false;
  private readonly botDid: string;
  private readonly log: (line: string) => void;
  private readonly closing = new Set<number>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly d: TaskBotDeps) {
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
      this.handle(venue, msg).catch((error: unknown) => this.log(`error handling "${msg.text}": ${(error as Error).stack ?? error}`));
    });

    // A payout that was in flight when the bot stopped: retry with the same idempotency key.
    for (const t of this.d.book.inFlight()) void this.pay(t);
    // Close tasks whose time is up, including any that ended while the bot was down.
    this.timer = setInterval(() => this.closeDue(), 5_000);
    this.closeDue();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private registerSigningKey(): void {
    this.signingReady = false;
    this.d.bot.client.raw(`MSGSIG ${this.d.signer.publicKey}`);
  }

  /**
   * PRIVMSG signed with the bot's own key (see signing.md), or server-signed until MSGSIG is acknowledged.
   * A channel is signed as its lowercased name. A DM goes to the peer's DID and is signed for the venue
   * `dm:<did>,<did>` (sorted), which is what freeq stores and verifies it under. A bare nick has no
   * venue a verifier could rebuild, so it goes unsigned.
   */
  say(target: string, text: string): void {
    for (const line of chunks(text.replace(/[\r\n]+/g, ' '), 400)) this.sayLine(target, line);
  }

  private sayLine(target: string, line: string): void {
    const venue = /^[#&]/.test(target)
      ? target.toLowerCase()
      : target.startsWith('did:')
        ? `dm:${[this.botDid, target].sort().join(',')}`
        : null;
    if (!this.signingReady || venue === null) {
      this.d.bot.client.sendMessage(target, line);
      return;
    }
    const msgid = ulid();
    const tag = this.d.signer.sigTag({ body: bodyHash(line), from: this.botDid, msgid, target: venue });
    this.d.bot.client.raw(`@+freeq.at/eventid=${msgid};+freeq.at/sig=${tag} PRIVMSG ${target} :${line}`);
  }

  private amount(units: bigint | string): string {
    return `${fromBaseUnits(BigInt(units), this.d.token.decimals)} ${this.d.token.symbol}`;
  }

  private left(t: Task): string {
    return formatDuration((Date.parse(t.closesAt) - Date.now()) / 1000);
  }

  private async handle(where: string, msg: Message): Promise<void> {
    const [command, ...rest] = msg.text.trim().split(/\s+/);
    const args = rest.join(' ');
    const senderDid = await this.d.bot.resolveSenderDid(msg);
    // Channel replies go to the channel; DM replies go to the sender's DID, which is how freeq addresses DMs.
    const venue = /^[#&]/.test(where) ? where : (senderDid ?? msg.from);
    const isOwner = senderDid === this.d.ownerDid;
    const ownerOnly = () => this.say(venue, `${msg.from}: only this bot's owner can do that`);
    const home = this.d.homeChannel;

    switch (command.toLowerCase()) {
      case '!help':
        return this.say(venue, HELP);

      case '!tasks': {
        const live = this.d.book.live();
        if (!live.length) return this.say(venue, 'No open tasks.');
        const line = (t: Task) => {
          const when = t.status === 'open' ? `open, ${this.left(t)} left, ${t.submissions.length} submitted` : t.status.replace('_', ' ');
          return `#${t.id} ${this.amount(t.amount)} [${when}] ${t.text}`;
        };
        return this.say(venue, live.map(line).join(' · '));
      }

      case '!budget': {
        const b = this.d.book;
        return this.say(
          venue,
          `Paid ${this.amount(b.spent)} · ${this.amount(b.remaining)} left to offer · ${b.paused ? 'paused' : 'running'}`,
        );
      }

      case '!task': {
        if (!isOwner) return ownerOnly();
        const usage = `Usage: !task <amount in ${this.d.token.symbol}> [time limit, e.g. 5m] [people:] <what to do>`;
        const m = /^(\d+(?:\.\d+)?)\s+(.+)$/.exec(args);
        if (!m) return this.say(venue, usage);
        let units: bigint;
        try {
          units = toBaseUnits(m[1], this.d.token.decimals);
        } catch (error) {
          return this.say(venue, `Not an amount: ${(error as Error).message}`);
        }
        let text = m[2];
        let durationS = this.d.defaultDurationS;
        const first = text.split(/\s+/)[0];
        const parsed = parseDuration(first);
        if (parsed !== null) {
          if (parsed < 60 || parsed > 7 * 86400) return this.say(venue, 'The time limit must be between 1m and 7d.');
          durationS = parsed;
          text = text.slice(first.length).trim();
        }
        const people = /^people:\s*/i.exec(text);
        if (people) text = text.slice(people[0].length);
        if (!text.trim()) return this.say(venue, usage);
        const r = this.d.book.create(text, units, { durationS, ...(people ? { minScore: this.d.peopleMinScore } : {}) });
        if (!r.ok) return this.say(venue, `Can't offer that: ${stop(r.reason)}`);
        const t = r.task;
        const forWhom = t.minScore !== undefined ? ` People only: Quidli score ${t.minScore}+.` : '';
        this.say(
          home,
          `Task #${t.id}: ${this.amount(t.amount)} for "${t.text}". Open for ${formatDuration(durationS)}; then the judge reads every submission and pays the best one.${forWhom} Submit with !submit ${t.id} <your work>, here or by DM to keep it private until it closes. Sending again replaces yours.`,
        );
        if (venue !== home) this.say(venue, `Task #${t.id} is up in ${home} (submissions there or by DM to me)`);
        return;
      }

      case '!submit': {
        const m = /^#?(\d+)\s*([\s\S]*)$/.exec(args);
        if (!m) return this.say(venue, 'Usage: !submit <id> <your work>');
        const id = Number(m[1]);
        if (!senderDid) return this.say(venue, `${msg.from}: sign in (Bluesky, or an agent did:key) to submit work; guests can't be paid.`);
        const recipient = recipientForDid(senderDid);
        const task = this.d.book.get(id);

        let score: number | null | undefined;
        if (task?.status === 'open' && task.minScore !== undefined && recipient) {
          const s = await this.d.connect.quidliScore(recipient);
          if (!s.ok) return this.say(venue, `${msg.from}: couldn't check your Quidli score just now (${s.error}); try again shortly.`);
          score = s.score;
        }
        // Refuse up front someone this bot would only be paying back to itself. If Connect can't say yet,
        // accept it: the same check runs again before any payout.
        let selfPayout = false;
        if (task?.status === 'open' && recipient && !this.d.allowSelfPayout) {
          const w = await this.d.connect.solanaWalletOf(recipient);
          selfPayout = w.ok && w.wallet === this.d.ownWallet;
        }

        const r = this.d.book.submit(id, { did: senderDid, nick: msg.from, proof: m[2].slice(0, 1500) }, {
          score,
          selfPayout,
          botDid: this.botDid,
          ownerDid: this.d.ownerDid,
          payable: recipient !== null,
        });
        if (r.kind === 'rejected') return this.say(venue, `${msg.from}: ${stop(r.reason)}`);
        const left = formatDuration((Date.parse(r.closesAt) - Date.now()) / 1000);
        const sealed = venue.startsWith('#') ? '' : ' It stays private until then.';
        // A private submission still shows in the channel as a count, so everyone can see the field fill up.
        if (!venue.startsWith('#') && !r.replaced) {
          this.say(home, `${msg.from} sent submission ${r.n} for #${id} privately; everyone's entry is shown when it closes in ${left}`);
        }
        return this.say(
          venue,
          `${msg.from}: ${r.replaced ? `replaced your submission (${r.n})` : `got submission ${r.n}`} for #${id}; judging starts when it closes in ${left}.${sealed}`,
        );
      }

      case '!pay': {
        if (!isOwner) return ownerOnly();
        const m = /^#?(\d+)(?:\s+(\d+))?\s*$/.exec(args);
        if (!m) return this.say(venue, 'Usage: !pay <id> [submission number]');
        const r = this.d.book.ownerApproves(Number(m[1]), m[2] !== undefined ? Number(m[2]) : undefined);
        if (!r.ok) return this.say(venue, `Can't pay: ${stop(r.reason)}`);
        this.say(home, `Owner approved #${r.task.id}: paying ${r.task.submission!.nick} (submission ${r.task.submission!.n})...`);
        return this.pay(r.task);
      }

      case '!reject': {
        if (!isOwner) return ownerOnly();
        const t = this.d.book.ownerRejects(Number(args.replace('#', '')));
        return this.say(venue, t ? `#${t.id} closed with no payout; ${this.amount(t.amount)} back in the budget.` : 'Nothing waiting on you there.');
      }

      case '!close': {
        if (!isOwner) return ownerOnly();
        const t = this.d.book.close(Number(args.replace('#', '')));
        return this.say(venue, t ? `#${t.id} withdrawn; ${this.amount(t.amount)} back in the budget.` : "Can't close that one.");
      }

      case '!pause':
      case '!resume': {
        if (!isOwner) return ownerOnly();
        this.d.book.setPaused(command.toLowerCase() === '!pause');
        return this.say(venue, this.d.book.paused ? 'Paused: no new tasks, and every payout waits for the owner.' : 'Resumed.');
      }
    }
  }

  private closeDue(): void {
    for (const t of this.d.book.due()) {
      if (this.closing.has(t.id)) continue;
      this.closing.add(t.id);
      this.closeTask(t)
        .catch((error: unknown) => this.log(`error closing #${t.id}: ${(error as Error).stack ?? error}`))
        .finally(() => this.closing.delete(t.id));
    }
  }

  /** Time is up: the judge reads every submission together, picks one (or none) and says why. */
  private async closeTask(t: Task): Promise<void> {
    const home = this.d.homeChannel;
    const start = this.d.book.startJudging(t.id);
    if (start.kind === 'no_submissions') {
      this.say(home, `Task #${t.id} closed with no submissions; ${this.amount(t.amount)} back in the budget.`);
      return;
    }
    const subs = start.submissions;
    const count = `${subs.length} submission${subs.length === 1 ? '' : 's'}`;
    const ownerChoice = (reason: string) => {
      this.d.book.toOwner(t.id, reason);
      const list = subs.map((s) => `${s.n} ${s.nick}: ${quote(s.proof, 80)}`).join(' · ');
      this.say(home, `Task #${t.id} closed with ${count}; ${reason}. Owner: !pay ${t.id} <n> to pay one, or !reject ${t.id}. ${list}`);
    };

    if (!this.d.judge) return ownerChoice('no judge is configured, so the owner picks');

    // Reveal every entry, private ones included, so the room can read what the judge compared.
    this.say(home, `Entries for #${t.id}: ${subs.map((s) => `${s.n} ${s.nick}: ${quote(s.proof, 200)}`).join(' · ')}`);

    const pick = await this.d.judge.pick(t.text, subs.map((s) => ({ n: s.n, text: s.proof })));
    this.log(`judge(${this.d.judge.model}) #${t.id} over ${subs.length}: ${JSON.stringify(pick)}`);
    if (pick.failed) return ownerChoice(`the judge couldn't decide (${pick.reason})`);

    const outcome = this.d.book.afterPick(t.id, pick);
    const nick = (n: string) => subs.find((s) => String(s.n) === n)?.nick ?? '?';
    const notes = Object.entries(pick.notes).map(([n, note]) => `${n} ${nick(n)}: ${note}`).join(' · ');

    if (outcome.kind === 'no_winner') {
      this.say(home, `Task #${t.id} closed with ${count}. The judge (${this.d.judge.model}) picked none: ${pick.reason} ${this.amount(t.amount)} back in the budget.`);
      if (notes) this.say(home, `Notes on #${t.id}: ${notes}`);
      return;
    }

    const winner = subs.find((s) => s.n === pick.winner)!;
    this.say(home, `Task #${t.id} closed with ${count}. The judge (${this.d.judge.model}) picked ${winner.n}, by ${winner.nick}: ${pick.reason}`);
    if (notes && subs.length > 1) this.say(home, `Notes on #${t.id}: ${notes}`);

    if (outcome.kind === 'pay') return this.pay(this.d.book.get(t.id)!);
    if (outcome.kind === 'await_owner') {
      this.say(home, `#${t.id} waits on the owner (${outcome.reason}). Owner: !pay ${t.id} to pay ${winner.nick}, !pay ${t.id} <n> to pay another submission, or !reject ${t.id}.`);
    }
  }

  /** Pays the task's submission through Connect, then posts a receipt signed with the bot's own key. */
  private async pay(b: Task): Promise<void> {
    const submission = b.submission!;
    const recipient = recipientForDid(submission.did)!;
    const where = this.d.homeChannel;

    // A submitter whose identity is linked to the paying Connect account would be paid by itself:
    // no money moves, the budget is spent anyway, and the receipt would say "paid".
    if (!this.d.allowSelfPayout) {
      const resolved = await this.d.connect.solanaWalletOf(recipient);
      if (!resolved.ok) {
        this.log(`payout #${b.id}: couldn't check the recipient's wallet: ${resolved.error}`);
        this.d.book.payFailed(b.id, 'couldn\'t check the recipient\'s wallet');
        this.say(where, `Payout for #${b.id} is on hold: couldn't check the recipient's wallet (${resolved.error}). Owner: !pay ${b.id} to retry.`);
        return;
      }
      if (resolved.wallet === this.d.ownWallet) {
        this.d.book.cancelPayout(b.id, 'linked to the Connect account that funds this bot');
        this.log(`payout #${b.id} refused: ${submission.did} resolves to the bot's own wallet ${this.d.ownWallet}`);
        this.say(where, `${submission.nick}: #${b.id} can't be paid to you: your account is linked to the Connect account that funds this bot, so it would pay itself. Owner: !pay ${b.id} <n> to pay another submission, or !reject ${b.id}.`);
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
      this.d.book.payFailed(b.id, 'Connect refused the payout');
      this.say(where, `Payout for #${b.id} failed: ${result.error}. Owner: !pay ${b.id} to retry.`);
      return;
    }

    this.d.book.paid(b.id, result.transferHash);
    const landed =
      recipient.type === 'wallet'
        ? `to its own did:key wallet ${recipient.id}`
        : 'to their Connect wallet; they claim it by signing in at connect.quidli.xyz with Bluesky';
    this.log(`paid #${b.id} ${submission.did} ${result.transferHash}`);
    this.say(where, `Paid #${b.id}: ${this.amount(b.amount)} → ${submission.nick} (${submission.did}) ${landed}. Receipt: ${this.d.explorerTx(result.transferHash)}`);
  }
}
