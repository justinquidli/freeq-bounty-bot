// The conditions this bot knows, and how `!task` picks one.
//
//   !task 0.01 5m write a haiku                 → contest (the default)
//   !task 0.5 7d pr:owner/repo fix issue #12    → pr-merged on owner/repo
//
// To add a condition: write a class implementing Condition (see types.ts),
// add its stored shape to TaskCondition, then a prefix here and a case in
// `conditionFor`.

import type { Task } from '../book.ts';
import type { ContestCondition } from './contest.ts';
import type { PrMergedCondition, PrReviewedCondition } from './pr-merged.ts';
import type { Condition, TaskCondition } from './types.ts';

export interface Conditions {
  contest: ContestCondition;
  prMerged: PrMergedCondition;
  prReviewed: PrReviewedCondition;
}

/** Reads an optional condition prefix off the front of the task text. */
export function parseCondition(text: string): { condition: TaskCondition; text: string } | { error: string } {
  const pr = /^(pr|review):(\S+)\s+/i.exec(text);
  if (pr) {
    const prefix = pr[1].toLowerCase();
    if (!/^[\w.-]+\/[\w.-]+$/.test(pr[2])) return { error: `${prefix}: takes a repo as owner/name, like ${prefix}:freeq-irc/freeq` };
    return { condition: { kind: prefix === 'review' ? 'pr-reviewed' : 'pr-merged', repo: pr[2] }, text: text.slice(pr[0].length) };
  }
  return { condition: { kind: 'contest' }, text };
}

/**
 * Reads the optional `people:` and condition prefixes, in either order, off the front of a task's text.
 * Each prefix is read at most once, so a later pass can't undo an earlier one.
 */
export function parseTaskPrefixes(text: string): { people: boolean; condition: TaskCondition; text: string } | { error: string } {
  let people = false;
  let condition: TaskCondition | null = null;
  for (;;) {
    const p = !people && /^people:\s*/i.exec(text);
    if (p) {
      people = true;
      text = text.slice(p[0].length);
      continue;
    }
    if (!condition && /^\w+:\S/.test(text)) {
      const parsed = parseCondition(text);
      if ('error' in parsed) return parsed;
      if (parsed.condition.kind !== 'contest') {
        condition = parsed.condition;
        text = parsed.text;
        continue;
      }
    }
    return { people, condition: condition ?? { kind: 'contest' }, text };
  }
}

/** The condition a task uses. Tasks saved before conditions existed are contests. */
export function conditionFor(task: Task, c: Conditions): Condition {
  if (task.condition?.kind === 'pr-merged') return c.prMerged;
  if (task.condition?.kind === 'pr-reviewed') return c.prReviewed;
  return c.contest;
}
