export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * How an inbound wake is authenticated.
 *  - `run`:   ask Paperclip whether this runId exists for this agent and task.
 *             No credential is stored in the agent's adapter config at all.
 *  - `secret`: compare the bearer secret Paperclip sends (the adapter's
 *             `headers.Authorization`).
 *  - `both`:  require both.
 */
export type AuthMode = 'run' | 'secret' | 'both';

export interface Config {
  apiUrl: string;
  apiKey: string;
  authMode: AuthMode;
  sharedSecret: string;
  listenHost: string;
  listenPort: number;
  path: string;
  divergeBin: string;
  divergeAgent: string;
  divergeAgentType: string;
  statePath: string;
  /** Optional routing table; when absent every task goes to `divergeAgent`. */
  routesPath?: string;
  timeoutSeconds: number;
  logLevel: LogLevel;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim() === '') {
    throw new Error(`missing required environment variable ${name}`);
  }
  return value;
}

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return parsed;
}

const LEVELS: LogLevel[] = ['debug', 'info', 'warn', 'error'];

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const logLevel = (env.BRIDGE_LOG_LEVEL ?? 'info') as LogLevel;
  if (!LEVELS.includes(logLevel)) {
    throw new Error(`BRIDGE_LOG_LEVEL must be one of ${LEVELS.join(', ')}`);
  }

  const path = env.BRIDGE_PATH ?? '/paperclip/heartbeat';
  if (!path.startsWith('/')) {
    throw new Error('BRIDGE_PATH must start with /');
  }

  const divergeAgentType = env.DIVERGE_AGENT_TYPE ?? 'chat';
  if (divergeAgentType !== 'chat') {
    throw new Error('DIVERGE_AGENT_TYPE only supports "chat" today');
  }

  const authMode = (env.BRIDGE_AUTH_MODE ?? 'run') as AuthMode;
  if (!['run', 'secret', 'both'].includes(authMode)) {
    throw new Error('BRIDGE_AUTH_MODE must be one of run, secret, both');
  }

  return {
    apiUrl: required(env, 'PAPERCLIP_API_URL').replace(/\/+$/, ''),
    apiKey: required(env, 'PAPERCLIP_API_KEY'),
    authMode,
    sharedSecret: authMode === 'run' ? (env.BRIDGE_SHARED_SECRET ?? '') : required(env, 'BRIDGE_SHARED_SECRET'),
    listenHost: env.BRIDGE_LISTEN_HOST ?? '127.0.0.1',
    listenPort: integer(env, 'BRIDGE_LISTEN_PORT', 8787),
    path,
    divergeBin: env.DIVERGE_BIN ?? 'diverge',
    divergeAgent: required(env, 'DIVERGE_AGENT'),
    divergeAgentType,
    statePath: required(env, 'BRIDGE_STATE'),
    routesPath: env.BRIDGE_ROUTES && env.BRIDGE_ROUTES.trim() !== '' ? env.BRIDGE_ROUTES : undefined,
    timeoutSeconds: integer(env, 'BRIDGE_TIMEOUT_SECONDS', 180),
    logLevel,
  };
}
