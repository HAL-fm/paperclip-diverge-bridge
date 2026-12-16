import { spawn } from 'node:child_process';
import type { Config } from './config.ts';
import type { Logger } from './log.ts';

export interface DivergeResult {
  ok: boolean;
  text: string;
  error: string | null;
  items: number;
  durationMs: number;
  timedOut: boolean;
}

interface LogItem {
  item?: {
    agent?: {
      type?: string;
      text?: string;
      error?: unknown;
    };
  };
  error?: unknown;
}

function describeError(value: unknown): string {
  if (value === null || value === undefined) return 'unknown error';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    // Diverge answers errors as {"error":{"kind":"daemon","error":"..."}}: the
    // human-readable reason is the nested string, not the kind.
    if (typeof record.error === 'string') return record.error;
    if (typeof record.message === 'string') return record.message;
    if (typeof record.kind === 'string') return record.kind;
    return JSON.stringify(value).slice(0, 300);
  }
  return String(value);
}

/**
 * Drives one Diverge agent run through the documented CLI surface:
 *   diverge run agents message '{"agent":{...},"type":"chat","watch":true,...}'
 *
 * `watch: true` prints the part of the agent's log that belongs to this
 * request, so the reply is collected from real log items rather than guessed.
 */
export function runDivergeAgent(
  cfg: Config,
  agentName: string,
  prompt: string,
  timeoutMs: number,
  log: Logger,
): Promise<DivergeResult> {
  const started = Date.now();
  const body = {
    agent: { name: agentName },
    type: 'chat',
    watch: true,
    content: [{ type: 'text', text: prompt }],
  };

  return new Promise<DivergeResult>((resolve) => {
    const child = spawn(cfg.divergeBin, ['run', 'agents', 'message', JSON.stringify(body)], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });

    let stdoutBuffer = '';
    let stderrBuffer = '';
    let items = 0;
    const texts: string[] = [];
    let failure: string | null = null;
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    const handleLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      let parsed: LogItem;
      try {
        parsed = JSON.parse(trimmed) as LogItem;
      } catch {
        return;
      }
      if (parsed.error !== undefined) {
        failure = describeError(parsed.error);
        return;
      }
      const agent = parsed.item?.agent;
      if (!agent) return;
      items += 1;
      if (agent.type === 'assistant_text_content' && typeof agent.text === 'string') {
        texts.push(agent.text);
      } else if (agent.type === 'error') {
        failure = describeError(agent.error);
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutBuffer += chunk;
      let index = stdoutBuffer.indexOf('\n');
      while (index >= 0) {
        handleLine(stdoutBuffer.slice(0, index));
        stdoutBuffer = stdoutBuffer.slice(index + 1);
        index = stdoutBuffer.indexOf('\n');
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrBuffer += chunk;
      if (stderrBuffer.length > 4000) stderrBuffer = stderrBuffer.slice(-4000);
    });

    const settle = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (stdoutBuffer.trim()) handleLine(stdoutBuffer);
      const text = texts.join('').trim();
      let error: string | null = failure;
      if (timedOut) {
        error = `Diverge run exceeded ${Math.round(timeoutMs / 1000)}s and was killed`;
      } else if (!error && exitCode !== 0 && !text) {
        const stderrTail = stderrBuffer.trim().split('\n').slice(-3).join(' | ').slice(0, 300);
        error = stderrTail || `diverge exited with code ${exitCode}`;
      } else if (!error && !text) {
        error = 'Diverge returned no assistant text';
      }
      const result: DivergeResult = {
        ok: error === null && text.length > 0,
        text,
        error,
        items,
        durationMs: Date.now() - started,
        timedOut,
      };
      log('info', 'diverge.run.finished', {
        ok: result.ok,
        items: result.items,
        textChars: result.text.length,
        durationMs: result.durationMs,
        timedOut: result.timedOut,
      });
      resolve(result);
    };

    child.on('error', (err: Error) => {
      failure = `could not start ${cfg.divergeBin}: ${err.message}`;
      settle(null);
    });
    child.on('close', (code: number | null) => settle(code));
  });
}
