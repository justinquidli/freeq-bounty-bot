// A condition decides who a task pays. Everything else is the engine's job:
// the channel and commands, the owner's budget and auto-pay limit, the
// reputation gate, resolving the payee to a wallet through Quidli Connect,
// paying once (idempotently), and the signed receipt.
//
// To write your own: implement Condition, register it in src/conditions/index.ts
// under a `prefix:` the owner types in `!task`, and you're done. A condition
// never touches money. It returns a Pick (a winner, or none, with a reason);
// the engine applies the owner's policy to that pick.

import type { Entry, Submission, Task } from '../book.ts';
import type { Pick } from '../judge.ts';
import type { ConnectRecipient } from '../payee.ts';

export type Admit =
  /** Store `proof` as the submission. `payee` pays someone other than the submitter (for example, a PR's author). */
  | { ok: true; proof: string; payee?: ConnectRecipient; payeeLabel?: string }
  | { ok: false; reason: string };

export interface Condition {
  /** Stored on the task, so a restart knows which condition it uses. */
  readonly kind: string;
  /** Who or what decides, as shown in the channel: "The judge (claude-haiku-5-5)", "The merge check". */
  decidedBy(): string;
  /** One or two sentences for the task announcement: what to submit, and how the winner is chosen. */
  howItWorks(task: Task): string;
  /** Checks a submission as it arrives. It can reject it, rewrite what's stored, or name a different payee. */
  admit(task: Task, entry: Entry): Promise<Admit>;
  /** Optional: checked every `pollMs` while the task is open. A Pick decides the task early; null keeps it open. */
  readonly pollMs?: number;
  whileOpen?(task: Task): Promise<Pick | null>;
  /** When the time limit is up. A failed Pick hands the choice to the owner. */
  atClose(task: Task): Promise<Pick>;
  /** Optional: how the channel names a winning submission. Defaults to "by <nick>". */
  winnerLabel?(submission: Submission): string;
  /** Optional: after a payout lands, tell the payee where they did the work (a PR comment, say). Errors are logged, never fatal. */
  afterPaid?(task: Task, paid: { amount: string; txUrl: string; payeeLabel: string }): Promise<void>;
}

/** What `!task` stores about the condition: its kind plus whatever it was configured with. */
export type TaskCondition = { kind: 'contest' } | { kind: 'pr-merged'; repo: string } | { kind: 'pr-reviewed'; repo: string };
