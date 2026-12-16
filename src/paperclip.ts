import type { Config } from './config.ts';
import type { Logger } from './log.ts';

export interface Issue {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  status: string;
  assigneeAgentId: string | null;
}

export interface CallResult {
  status: number;
  body: unknown;
}

/**
 * Minimal client for the Paperclip control plane. Every call the bridge makes
 * on behalf of a run carries the same X-Paperclip-Run-Id Paperclip sent us, so
 * the server can attribute the write to that run.
 */
export class PaperclipClient {
  #cfg: Config;
  #log: Logger;

  constructor(cfg: Config, log: Logger) {
    this.#cfg = cfg;
    this.#log = log;
  }

  async call(method: string, path: string, runId: string | null, body?: unknown): Promise<CallResult> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.#cfg.apiKey}`,
      Accept: 'application/json',
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (runId) headers['X-Paperclip-Run-Id'] = runId;

    const res = await fetch(`${this.#cfg.apiUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text.slice(0, 500);
      }
    }
    if (!res.ok) {
      this.#log('warn', 'paperclip.call.failed', { method, path, status: res.status });
    }
    return { status: res.status, body: parsed };
  }

  async getIssue(issueId: string): Promise<Issue> {
    const res = await this.call('GET', `/api/issues/${encodeURIComponent(issueId)}`, null);
    if (res.status !== 200) {
      throw new Error(`GET issue ${issueId} answered ${res.status}`);
    }
    const raw = res.body as Record<string, unknown>;
    return {
      id: String(raw.id ?? issueId),
      identifier: String(raw.identifier ?? issueId),
      title: String(raw.title ?? '(untitled)'),
      description: typeof raw.description === 'string' ? raw.description : null,
      status: String(raw.status ?? 'unknown'),
      assigneeAgentId: typeof raw.assigneeAgentId === 'string' ? raw.assigneeAgentId : null,
    };
  }

  async checkout(issueId: string, agentId: string, runId: string): Promise<CallResult> {
    return this.call('POST', `/api/issues/${encodeURIComponent(issueId)}/checkout`, runId, {
      agentId,
      expectedStatuses: ['backlog', 'todo', 'in_progress'],
    });
  }

  async comment(issueId: string, body: string, runId: string): Promise<CallResult> {
    return this.call('POST', `/api/issues/${encodeURIComponent(issueId)}/comments`, runId, { body });
  }

  async setStatus(
    issueId: string,
    status: string,
    runId: string,
    options: {
      comment?: string;
      unblockDescriptor?: { owner: string; action: string };
      clearAssignee?: boolean;
    } = {},
  ): Promise<CallResult> {
    const body: Record<string, unknown> = { status };
    if (options.comment) body.comment = options.comment;
    // `blocked` is a guarded status: the server refuses it without a reason.
    if (options.unblockDescriptor) body.unblockDescriptor = options.unblockDescriptor;
    // Clearing the assignee in the same write is what stops the wake chain:
    // a task with an assignee is woken by every comment, including this one.
    if (options.clearAssignee) body.assigneeAgentId = null;
    // NOTE: no X-Paperclip-Run-Id on this PATCH. Sending it makes Paperclip
    // answer HTTP 500 "Internal server error" for a board-authenticated status
    // change on a task whose run lock belongs to another run (reproduced on
    // 2026.1214.0: same body with the header -> 500, without -> 200). Comments
    // and reads keep the header so the write is still attributable.
    return this.call('PATCH', `/api/issues/${encodeURIComponent(issueId)}`, null, body);
  }
}
