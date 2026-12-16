export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Config {
  apiUrl: string;
  apiKey: string;
  sharedSecret: string;
  listenHost: string;
  listenPort: number;
  path: string;
  divergeBin: string;
  divergeAgent: string;
  divergeAgentType: string;
  statePath: string;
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

  return {
    apiUrl: required(env, 'PAPERCLIP_API_URL').replace(/\/+$/, ''),
    apiKey: required(env, 'PAPERCLIP_API_KEY'),
    sharedSecret: required(env, 'BRIDGE_SHARED_SECRET'),
    listenHost: env.BRIDGE_LISTEN_HOST ?? '127.0.0.1',
    listenPort: integer(env, 'BRIDGE_LISTEN_PORT', 8787),
    path,
    divergeBin: env.DIVERGE_BIN ?? 'diverge',
    divergeAgent: required(env, 'DIVERGE_AGENT'),
    divergeAgentType,
    statePath: required(env, 'BRIDGE_STATE'),
    timeoutSeconds: integer(env, 'BRIDGE_TIMEOUT_SECONDS', 180),
    logLevel,
  };
}
