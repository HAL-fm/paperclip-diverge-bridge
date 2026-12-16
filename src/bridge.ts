import type { Config } from './config.ts';
import type { Logger } from './log.ts';
import type { Issue, PaperclipClient } from './paperclip.ts';
import type { StateStore } from './state.ts';
import { runDivergeAgent } from './diverge.ts';
import { chooseAgent } from './router.ts';
import type { RouteTable } from './router.ts';

export interface Job {
  runId: string;
  agentId: string;
  issueId: string;
  wakeReason: string | null;
  commentId: string | null;
  /** the Diverge agent chosen for this task, filled in when the job starts */
  agent?: string;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err).slice(0, 300);
}

function buildPrompt(issue: Issue, job: Job): string {
  const lines = [
    `You are working on Paperclip task ${issue.identifier}.`,
    '',
    `Title: ${issue.title}`,
  ];
  if (issue.description) {
    lines.push('', 'Description:', issue.description);
  }
  lines.push('', `Wake reason: ${job.wakeReason ?? 'assignment'}`);
  if (job.commentId) {
    lines.push(`Triggering comment id: ${job.commentId}`);
  }
  lines.push(
    '',
    'Do the work described above and reply with the result. Be concise: your reply is posted',
    'verbatim as a comment on this Paperclip task and read by a person.',
  );
  return lines.join('\n');
}

function successComment(issue: Issue, job: Job, agent: string, text: string, durationMs: number): string {
  return [
    `**Diverge run finished** for ${issue.identifier}.`,
    '',
    text,
    '',
    `---`,
    `run \`${job.runId}\` · agent \`${agent}\` · ${(durationMs / 1000).toFixed(1)}s · reported by paperclip-diverge-bridge`,
  ].join('\n');
}

function failureComment(issue: Issue, job: Job, agent: string, detail: string): string {
  return [
    `**Diverge run did not finish** for ${issue.identifier}.`,
    '',
    '```',
    detail,
    '```',
    '',
    `The task is set to \`blocked\` for attention.`,
    '',
    `---`,
    `run \`${job.runId}\` · agent \`${agent}\` · reported by paperclip-diverge-bridge`,
  ].join('\n');
}

/**
 * Runs jobs one at a time. The Diverge CLI is a client of one daemon and each
 * message should land in order, so serialising is the honest default; the
 * queue keeps webhook handling fast regardless.
 */
export class Bridge {
  #cfg: Config;
  #log: Logger;
  #state: StateStore;
  #pc: PaperclipClient;
  #queue: Job[] = [];
  #draining = false;
  #active: string | null = null;
  #busyIssues = new Set<string>();
  #routes: RouteTable;

  constructor(cfg: Config, log: Logger, state: StateStore, pc: PaperclipClient, routes: RouteTable) {
    this.#cfg = cfg;
    this.#log = log;
    this.#state = state;
    this.#pc = pc;
    this.#routes = routes;
  }

  get depth(): number {
    return this.#queue.length;
  }

  get active(): string | null {
    return this.#active;
  }

  enqueue(job: Job): void {
    this.#queue.push(job);
    void this.#drain();
  }

  async #drain(): Promise<void> {
    if (this.#draining) return;
    this.#draining = true;
    try {
      for (let job = this.#queue.shift(); job !== undefined; job = this.#queue.shift()) {
        await this.#process(job);
      }
    } finally {
      this.#draining = false;
    }
  }

  async #process(job: Job): Promise<void> {
    // Several wakes for one issue (assignment plus a comment) arrive together.
    // Only the first may do work; the rest would each report the same result.
    if (this.#busyIssues.has(job.issueId)) {
      this.#state.mark(job.runId, 'skipped', 'another run for this issue is in flight');
      this.#log('info', 'run.skipped', {
        runId: job.runId,
        issueId: job.issueId,
        reason: 'issue_busy',
      });
      return;
    }
    this.#busyIssues.add(job.issueId);
    this.#active = job.runId;
    const started = Date.now();
    this.#state.mark(job.runId, 'running');
    this.#log('info', 'run.started', {
      runId: job.runId,
      issueId: job.issueId,
      divergeAgent: this.#cfg.divergeAgent,
    });

    try {
      let issue: Issue;
      try {
        issue = await this.#pc.getIssue(job.issueId);
      } catch (err) {
        await this.#fail(job, `could not read the issue: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }

      // A wake can arrive for work that is already reported. Doing the work
      // again would restart Diverge and re-post the same answer, so terminal
      // issues are refused here, before any run starts.
      const terminal = new Set(['blocked', 'in_review', 'done', 'cancelled']);
      if (terminal.has(issue.status) || !this.#state.claimIssue(job.issueId, job.runId)) {
        this.#state.mark(job.runId, 'skipped', `already claimed (${issue.status})`);
        this.#log('info', 'run.skipped', {
          runId: job.runId,
          issueId: job.issueId,
          reason: 'already_claimed',
        });
        return;
      }

      const checkout = await this.#pc.checkout(job.issueId, job.agentId, job.runId);
      if (checkout.status === 409) {
        this.#state.mark(job.runId, 'skipped', 'issue is checked out by another run');
        this.#log('warn', 'run.skipped', { runId: job.runId, issueId: job.issueId, reason: 'checkout_conflict' });
        return;
      }
      if (checkout.status !== 200 && checkout.status !== 201) {
        this.#log('warn', 'run.checkout.unexpected', {
          runId: job.runId,
          issueId: job.issueId,
          status: checkout.status,
        });
      }

      const decision = await chooseAgent(this.#routes, issue, this.#log);
      job.agent = decision.agent;
      this.#log('info', 'route.decided', {
        runId: job.runId,
        issueId: job.issueId,
        agent: decision.agent,
        source: decision.source,
        reason: decision.reason,
      });

      const result = await runDivergeAgent(
        this.#cfg,
        decision.agent,
        buildPrompt(issue, job),
        this.#cfg.timeoutSeconds * 1000,
        this.#log,
      );

      if (!result.ok) {
        await this.#fail(job, result.error ?? 'unknown Diverge failure', result.durationMs);
        return;
      }

      const report = await this.#report(
        job,
        'in_review',
        successComment(issue, job, decision.agent, result.text, result.durationMs),
      );
      const ok = report.statusOk && report.commentOk;

      this.#state.mark(job.runId, 'done', ok ? undefined : 'reported with errors');
      this.#log(ok ? 'info' : 'warn', 'run.done', {
        runId: job.runId,
        issueId: job.issueId,
        statusStatus: report.statusStatus,
        commentStatus: report.commentStatus,
        durationMs: Date.now() - started,
      });
    } catch (err) {
      await this.#fail(job, `bridge error: ${errorMessage(err)}`, Date.now() - started);
    } finally {
      this.#busyIssues.delete(job.issueId);
      this.#active = null;
    }
  }

  /**
   * Status first, comment second, on purpose: a comment on an assigned issue
   * wakes the assignee, and that wake must arrive when the issue is already in
   * a terminal status so its checkout is refused instead of starting another
   * run. Without that ordering a failure would loop forever.
   */
  async #report(
    job: Job,
    status: string,
    body: string,
    unblockDescriptor?: { owner: string; action: string },
  ): Promise<{ statusOk: boolean; statusStatus: number; commentOk: boolean; commentStatus: number }> {
    const patchOptions = {
      clearAssignee: true,
      ...(unblockDescriptor ? { unblockDescriptor } : {}),
    };
    // One atomic write (status + assignee) is what makes this terminate. A
    // separate release-then-status pair always lost the race: a wake re-claimed
    // the task between the two calls, and every comment on an assigned task
    // wakes the assignee, so an assigned task with a live status is a wake
    // loop that only this write can break.
    // The comment goes first on purpose. Posting it wakes the assignee (that is
    // Paperclip's rule, and it wakes on the adapter's own notes too), so the
    // terminal write has to be the LAST thing that happens: whatever the wake
    // does, the task is left unassigned and in a terminal status afterwards.
    const comment = await this.#pc.comment(job.issueId, body, job.runId);
    const postedId = (comment.body as Record<string, unknown> | null)?.id;
    if (typeof postedId === 'string') this.#state.rememberOwnComment(postedId, job.runId);

    let statusOk = false;
    let statusStatus = 0;
    // Quiesce the agent around the terminal write. Paperclip keeps the task's
    // run chain alive (assignment, adapter notes, scheduled retries), and each
    // wake re-claims the task the instant it is released. Pausing the agent
    // stops new runs, which is what finally lets the status stick; the resume
    // in `finally` makes sure the agent is never left paused.
    await this.#pc.call(
      'POST',
      `/api/agents/${encodeURIComponent(job.agentId)}/pause`,
      null,
      {},
    );
    try {
      for (let round = 0; round < 3 && !statusOk; round += 1) {
        await this.#pc.call(
          'POST',
          `/api/issues/${encodeURIComponent(job.issueId)}/admin/force-release`,
          null,
          {},
        );
        let patch = await this.#pc.setStatus(job.issueId, status, job.runId, patchOptions);
        for (let attempt = 0; attempt < 4 && (patch.status === 409 || patch.status >= 500); attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 300));
          patch = await this.#pc.setStatus(job.issueId, status, job.runId, patchOptions);
        }
        statusStatus = patch.status;
        if (patch.status < 300) {
          const current = await this.#pc.getIssue(job.issueId);
          statusOk = current.status === status;
        }
        if (!statusOk) await new Promise((resolve) => setTimeout(resolve, 800));
      }
    } finally {
      await this.#pc.call(
        'POST',
        `/api/agents/${encodeURIComponent(job.agentId)}/resume`,
        null,
        {},
      );
    }
    if (statusOk) this.#state.markIssueReported(job.issueId, status, job.runId);
    return {
      statusOk,
      statusStatus,
      commentOk: comment.status < 300,
      commentStatus: comment.status,
    };
  }

  async #fail(job: Job, detail: string, durationMs = 0): Promise<void> {
    this.#state.mark(job.runId, 'failed', detail);
    this.#log('error', 'run.failed', {
      runId: job.runId,
      issueId: job.issueId,
      detail,
      durationMs,
    });
    // Loop breaker: if one issue keeps failing, stop writing reports about it.
    const recentFailures = this.#state.recentFailureCount(job.issueId, 10 * 60_000);
    if (recentFailures > 3) {
      this.#log('error', 'run.failure_suppressed', {
        runId: job.runId,
        issueId: job.issueId,
        recentFailures,
      });
      return;
    }
    try {
      const issue = await this.#pc.getIssue(job.issueId);
      await this.#report(job, 'blocked', failureComment(issue, job, job.agent ?? this.#cfg.divergeAgent, detail), {
        owner: 'board',
        action: `Review the Diverge failure on ${issue.identifier}, then fix the bridge's Diverge target or reassign the task.`,
      });
    } catch (err) {
      this.#log('error', 'run.failure_report_failed', {
        runId: job.runId,
        issueId: job.issueId,
        detail: errorMessage(err),
      });
    }
  }

  /**
   * A restart leaves rows in accepted/running. Nothing is resumed automatically
   * (a killed Diverge run cannot be re-joined), so each is marked failed and its
   * issue is told, rather than being silently dropped.
   */
  async recover(): Promise<void> {
    for (const row of this.#state.unfinished()) {
      await this.#fail(
        {
          runId: row.run_id,
          agentId: row.agent_id,
          issueId: row.issue_id,
          wakeReason: null,
          commentId: null,
        },
        'the bridge restarted while this run was in flight; the Diverge run was not resumed',
      );
    }
  }
}
