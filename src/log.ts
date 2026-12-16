import type { LogLevel } from './config.ts';

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export type Fields = Record<string, string | number | boolean | null | undefined>;
export type Logger = (level: LogLevel, event: string, fields?: Fields) => void;

/**
 * One JSON object per line on stdout, so journald keeps it structured and
 * `journalctl --user -u paperclip-diverge-bridge -o cat | jq` works.
 * Never pass a secret, an API key or an Authorization header in here.
 */
export function makeLogger(level: LogLevel): Logger {
  const floor = ORDER[level];
  return (lvl, event, fields = {}) => {
    if (ORDER[lvl] < floor) return;
    const line: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level: lvl,
      event,
    };
    for (const [k, v] of Object.entries(fields)) {
      if (v !== undefined) line[k] = v;
    }
    process.stdout.write(`${JSON.stringify(line)}\n`);
  };
}
