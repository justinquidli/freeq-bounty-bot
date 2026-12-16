// The contest: anyone submits text until the time limit; then a model reads
// every submission side by side and picks the best one, or none.

import type { Entry, Task } from '../book.ts';
import type { Judge, Pick } from '../judge.ts';
import type { Admit, Condition } from './types.ts';

export class ContestCondition implements Condition {
  readonly kind = 'contest';

  constructor(private readonly judge: Judge | null) {}

  decidedBy(): string {
    return this.judge ? `The judge (${this.judge.model})` : 'The owner';
  }

  howItWorks(): string {
    return 'When it closes, the judge reads every submission and pays the best one.';
  }

  async admit(_task: Task, entry: Entry): Promise<Admit> {
    return { ok: true, proof: entry.proof };
  }

  async atClose(task: Task): Promise<Pick> {
    if (!this.judge) return { winner: null, reason: 'no judge is configured, so the owner picks', notes: {}, failed: true };
    const pick = await this.judge.pick(task.text, task.submissions.map((s) => ({ n: s.n, text: s.proof })));
    return pick.failed ? { ...pick, reason: `the judge couldn't decide (${pick.reason})` } : pick;
  }
}
