import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { loadConfig } from './config.ts';
import { makeLogger } from './log.ts';
import { StateStore } from './state.ts';
import { PaperclipClient } from './paperclip.ts';
import { Bridge } from './bridge.ts';
import type { Job } from './bridge.ts';
import { loadRoutes } from './router.ts';

const MAX_BODY_BYTES = 1_048_576;

function sameSecret(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function bearer(header: string | undefined): string {
  if (!header) return '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1] : '';
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

interface Heartbeat {
  runId?: unknown;
  agentId?: unknown;
  context?: { taskId?: unknown; wakeReason?: unknown; commentId?: unknown } | null;
}

const config = loadConfig();
const log = makeLogger(config.logLevel);
const state = new StateStore(config.statePath);
const paperclip = new PaperclipClient(config, log);
const routes = loadRoutes(config.routesPath, config.divergeAgent);
const bridge = new Bridge(config, log, state, paperclip, routes);

const server = createServer((req, res) => {
  void handle(req, res).catch((err: unknown) => {
    log('error', 'http.unhandled', { detail: err instanceof Error ? err.message : String(err) });
    if (!res.headersSent) json(res, 500, { error: 'internal error' });
  });
});

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = (req.url ?? '/').split('?')[0];

  if (req.method === 'GET' && url === '/healthz') {
    json(res, 200, {
      status: 'ok',
      authMode: config.authMode,
      divergeAgent: config.divergeAgent,
      routes: { default: routes.default, agents: Object.keys(routes.agents), rules: routes.rules.length, llm: routes.llm?.enabled === true },
      queueDepth: bridge.depth,
      activeRunId: bridge.active,
      runs: state.counts(),
    });
    return;
  }

  if (url !== config.path) {
    json(res, 404, { error: 'not found' });
    return;
  }

  // The adapter's Test Environment sends a HEAD probe; answer it without work.
  if (req.method === 'HEAD') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST, HEAD' });
    res.end();
    return;
  }

  // Authentication is decided below, after the body is parsed: `run` mode
  // verifies the run against Paperclip itself and needs runId/agentId/taskId.
  if (config.authMode !== 'run' && !sameSecret(bearer(req.headers.authorization), config.sharedSecret)) {
    log('warn', 'webhook.unauthorized', { remote: req.socket.remoteAddress ?? 'unknown', mode: config.authMode });
    json(res, 401, { error: 'unauthorized' });
    return;
  }

  let raw: string;
  try {
    raw = await readBody(req);
  } catch {
    json(res, 400, { error: 'body could not be read or was too large' });
    return;
  }

  let payload: Heartbeat;
  try {
    payload = JSON.parse(raw) as Heartbeat;
  } catch {
    json(res, 400, { error: 'body is not JSON' });
    return;
  }

  const runId = typeof payload.runId === 'string' ? payload.runId : '';
  const agentId = typeof payload.agentId === 'string' ? payload.agentId : '';
  const issueId = typeof payload.context?.taskId === 'string' ? payload.context.taskId : '';

  if (!runId || !agentId || !issueId) {
    json(res, 400, { error: 'runId, agentId and context.taskId are required' });
    return;
  }

  // Run verification: the run must exist in Paperclip for this agent and this
  // task. Anyone on the box can guess a port; guessing a live run id that
  // matches both ids is not feasible, so no shared secret is needed for this.
  if (config.authMode === 'run' || config.authMode === 'both') {
    const run = await paperclip.heartbeatRun(runId);
    if (!run || run.agentId !== agentId || run.issueId !== issueId) {
      log('warn', 'webhook.unverified_run', {
        runId,
        agentId,
        issueId,
        remote: req.socket.remoteAddress ?? 'unknown',
      });
      json(res, 401, { error: 'unknown run for this agent and task' });
      return;
    }
  }

  const commentId = typeof payload.context?.commentId === 'string' ? payload.context.commentId : null;

  // A comment on an assigned issue wakes that agent. When the comment is one
  // this bridge wrote, the wake is our own report coming back: accept it and
  // start nothing.
  if (commentId && state.isOwnComment(commentId)) {
    log('info', 'webhook.self_comment_ignored', { runId, issueId, commentId });
    json(res, 202, { status: 'ignored', reason: 'wake caused by a bridge-authored comment', runId });
    return;
  }

  const isNew = state.claim(runId, agentId, issueId, config.divergeAgent);
  const job: Job = {
    runId,
    agentId,
    issueId,
    wakeReason: typeof payload.context?.wakeReason === 'string' ? payload.context.wakeReason : null,
    commentId,
  };

  if (!isNew) {
    log('info', 'webhook.duplicate', { runId, issueId });
    json(res, 202, { status: 'duplicate', runId });
    return;
  }

  log('info', 'webhook.accepted', { runId, agentId, issueId, wakeReason: job.wakeReason });
  bridge.enqueue(job);
  json(res, 202, { status: 'accepted', runId });
}

await bridge.recover();

server.listen(config.listenPort, config.listenHost, () => {
  log('info', 'bridge.listening', {
    host: config.listenHost,
    port: config.listenPort,
    path: config.path,
    divergeAgent: config.divergeAgent,
    statePath: config.statePath,
  });
});

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log('info', 'bridge.shutdown', { signal, queueDepth: bridge.depth, activeRunId: bridge.active });
  server.close();
  const deadline = Date.now() + 10_000;
  while ((bridge.depth > 0 || bridge.active !== null) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  state.close();
  log('info', 'bridge.stopped', {});
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
