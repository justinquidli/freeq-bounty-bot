// PR merged: submit a pull request to the task's repo. The task pays the
// author of the first one merged into the default branch before the time
// limit. The maintainer's merge is the acceptance test; no model is involved.
//
// The payee is the PR's author on GitHub, whoever submitted the link, so
// submitting someone else's PR can only pay them. Connect pays a GitHub
// account by its numeric id (stable across renames) and creates a wallet for
// them if they don't have one yet; they claim it by signing in with GitHub.

import type { Entry, Submission, Task } from '../book.ts';
import { readCredit, readPayTo } from '../credit.ts';
import type { Pick } from '../judge.ts';
import type { Admit, Condition } from './types.ts';

interface PullRequest {
  number: number;
  html_url: string;
  state: 'open' | 'closed';
  body: string | null;
  created_at: string;
  merged_at: string | null;
  merged_by: { login: string } | null;
  user: { login: string; id: number };
  base: { ref: string; repo: { full_name: string; default_branch: string } };
}

const PR_URL = /github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/i;

export class GitHub {
  constructor(
    private readonly token?: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async pull(repo: string, number: number): Promise<{ ok: true; pr: PullRequest } | { ok: false; error: string; missing?: boolean }> {
    const headers: Record<string, string> = { accept: 'application/vnd.github+json', 'user-agent': 'freeq-paid-tasks' };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    let res: Response;
    try {
      res = await this.fetchImpl(`https://api.github.com/repos/${repo}/pulls/${number}`, { headers, signal: AbortSignal.timeout(15_000) });
    } catch (error) {
      return { ok: false, error: `GitHub unreachable (${(error as Error).message})` };
    }
    if (res.status === 404) return { ok: false, error: 'no such pull request', missing: true };
    if (!res.ok) return { ok: false, error: `GitHub answered HTTP ${res.status}` };
    return { ok: true, pr: (await res.json()) as PullRequest };
  }

  /** Comments on a PR. Needs a token that can comment on the repo (a classic token with public_repo, for public repos). */
  async comment(repo: string, number: number, body: string): Promise<{ ok: true } | { ok: false; error: string }> {
    if (!this.token) return { ok: false, error: 'no GITHUB_TOKEN' };
    try {
      const res = await this.fetchImpl(`https://api.github.com/repos/${repo}/issues/${number}/comments`, {
        method: 'POST',
        headers: { accept: 'application/vnd.github+json', 'user-agent': 'freeq-paid-tasks', authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ body }),
        signal: AbortSignal.timeout(15_000),
      });
      return res.ok ? { ok: true } : { ok: false, error: `GitHub answered HTTP ${res.status}` };
    } catch (error) {
      return { ok: false, error: `GitHub unreachable (${(error as Error).message})` };
    }
  }
}

export class PrMergedCondition implements Condition {
  readonly kind = 'pr-merged';
  /** GitHub allows 60 unauthenticated requests an hour; set GITHUB_TOKEN to poll more often. */
  readonly pollMs: number;

  constructor(
    private readonly github: GitHub,
    opts: { pollMs?: number } = {},
  ) {
    this.pollMs = opts.pollMs ?? 120_000;
  }

  private repo(task: Task): string {
    if (task.condition?.kind !== 'pr-merged') throw new Error(`#${task.id} is not a pr-merged task`);
    return task.condition.repo;
  }

  decidedBy(): string {
    return 'The merge check';
  }

  howItWorks(task: Task): string {
    return `Submit a link to your pull request on ${this.repo(task)}. The first one merged into the default branch before time is up is paid, to its author on GitHub.`;
  }

  async admit(task: Task, entry: Entry): Promise<Admit> {
    const repo = this.repo(task);
    const m = PR_URL.exec(entry.proof);
    if (!m || `${m[1]}/${m[2]}`.toLowerCase() !== repo.toLowerCase()) {
      return { ok: false, reason: `submit a pull request link on ${repo}, like https://github.com/${repo}/pull/123` };
    }
    const number = Number(m[3]);
    const r = await this.github.pull(repo, number);
    if (!r.ok) return { ok: false, reason: r.missing ? `${repo} has no pull request #${number}` : `couldn't check that pull request (${r.error}); try again shortly` };
    const { pr } = r;
    if (Date.parse(pr.created_at) < Date.parse(task.createdAt)) return { ok: false, reason: `that pull request was opened before #${task.id} was posted` };
    if (pr.state === 'closed' && !pr.merged_at) return { ok: false, reason: 'that pull request was closed without being merged' };
    const url = `https://github.com/${repo}/pull/${number}`;
    const taken = task.submissions.find((s) => s.proof.startsWith(url) && s.did !== entry.did);
    if (taken) return { ok: false, reason: `that pull request is already submission ${taken.n}` };
    return { ok: true, proof: `${url} by @${pr.user.login}`, payee: { type: 'github', id: String(pr.user.id) }, payeeLabel: `@${pr.user.login} on GitHub` };
  }

  /** The earliest merge among the submitted PRs, if any. Errors leave the task open; the next poll tries again. */
  async whileOpen(task: Task): Promise<Pick | null> {
    const r = await this.firstMerged(task);
    return r.kind === 'merged' ? r.pick : null;
  }

  winnerLabel(s: Submission): string {
    const author = / by (@\S+)$/.exec(s.proof)?.[1];
    return author ? `${author}'s PR (submitted by ${s.nick})` : `by ${s.nick}`;
  }

  async afterPaid(task: Task, paid: { amount: string; txUrl: string; payeeLabel: string }): Promise<void> {
    const winner = task.submissions.find((s) => s.n === task.pick?.winner);
    const m = winner && PR_URL.exec(winner.proof);
    if (!m) return;
    const credit = task.pick?.credit ? ` This PR ${task.pick.credit}.` : '';
    const r = await this.github.comment(
      this.repo(task),
      Number(m[3]),
      `Paid ${paid.amount} to ${paid.payeeLabel} for freeq task #${task.id} ("${task.text}"), through Quidli Connect.${credit} Receipt: ${paid.txUrl}`,
    );
    if (!r.ok) throw new Error(`couldn't comment on the PR: ${r.error}`);
  }

  async atClose(task: Task): Promise<Pick> {
    const r = await this.firstMerged(task);
    if (r.kind === 'merged') return r.pick;
    if (r.kind === 'error') return { winner: null, reason: `the merge check couldn't reach GitHub (${r.error})`, notes: {}, failed: true };
    return { winner: null, reason: 'none of the submitted pull requests was merged in time.', notes: {} };
  }

  private async firstMerged(task: Task): Promise<{ kind: 'merged'; pick: Pick } | { kind: 'none' } | { kind: 'error'; error: string }> {
    const repo = this.repo(task);
    let best: { n: number; at: number; pick: Pick } | null = null;
    let error: string | null = null;
    for (const s of task.submissions) {
      const m = PR_URL.exec(s.proof);
      if (!m) continue;
      const r = await this.github.pull(repo, Number(m[3]));
      if (!r.ok) {
        error = r.error;
        continue;
      }
      const { pr } = r;
      if (!pr.merged_at || pr.base.ref !== pr.base.repo.default_branch) continue;
      const at = Date.parse(pr.merged_at);
      if (at < Date.parse(task.createdAt) || at > Date.parse(task.closesAt)) continue;
      if (!best || at < best.at) {
        // Read at merge time, from the description as merged.
        const credit = readCredit(pr.body, repo, pr.number);
        const payTo = readPayTo(pr.body);
        const pick: Pick = {
          winner: s.n,
          reason: `${repo}#${pr.number} by @${pr.user.login} was merged into ${pr.base.ref}${pr.merged_by ? ` by @${pr.merged_by.login}` : ''} at ${pr.merged_at}.`,
          notes: {},
          ...(payTo ? { payee: { type: 'wallet', id: payTo.wallet }, payeeLabel: `agent ${payTo.did} (Pay to: in the PR)` } : {}),
          ...(credit ? { credit: credit.verified ? `written by agent ${credit.did} (signature verified)` : `credits agent ${credit.did}, but its signature doesn't verify` } : {}),
        };
        best = { n: s.n, at, pick };
      }
    }
    if (best) return { kind: 'merged', pick: best.pick };
    return error ? { kind: 'error', error } : { kind: 'none' };
  }
}
