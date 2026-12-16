import { readFileSync } from 'node:fs';
import type { Logger } from './log.ts';
import type { Issue } from './paperclip.ts';

/**
 * Which Diverge agent runs a task. Resolved per task, in this order:
 *   1. the task's own `kvLabels.diverge_agent` (an explicit human choice wins)
 *   2. the first matching rule in routes.json
 *   3. a local model, asked to pick among the declared agents (autorouting)
 *   4. the table's default agent
 */

export interface RouteRule {
  match: {
    /** every pair must equal the task's kvLabels */
    kv?: Record<string, string>;
    /** the task must carry this label name */
    label?: string;
    /** case-insensitive regex over the title */
    titleRegex?: string;
    /** case-insensitive regex over title + description */
    textRegex?: string;
  };
  agent: string;
}

export interface RouteTable {
  default: string;
  agents: Record<string, { description: string }>;
  rules: RouteRule[];
  llm?: { enabled: boolean; url: string; model: string; timeoutMs?: number };
}

export type RouteSource = 'task-kv-label' | 'rule' | 'llm' | 'default';

export interface Decision {
  agent: string;
  source: RouteSource;
  reason: string;
}

const EMPTY: RouteTable = { default: '', agents: {}, rules: [] };

export function loadRoutes(path: string | undefined, fallbackAgent: string): RouteTable {
  if (!path) return { ...EMPTY, default: fallbackAgent };
  let parsed: RouteTable;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as RouteTable;
  } catch (err) {
    throw new Error(`could not read routes file ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (typeof parsed.default !== 'string' || parsed.default === '') parsed.default = fallbackAgent;
  if (!Array.isArray(parsed.rules)) parsed.rules = [];
  if (typeof parsed.agents !== 'object' || parsed.agents === null) parsed.agents = {};
  return parsed;
}

function labelNames(issue: Issue): string[] {
  return issue.labels
    .map((l) => (typeof l === 'string' ? l : String((l as { name?: string }).name ?? '')))
    .filter((l) => l !== '');
}

function matches(rule: RouteRule, issue: Issue): boolean {
  const kv = issue.kvLabels ?? {};
  if (rule.match.kv) {
    for (const [k, v] of Object.entries(rule.match.kv)) {
      if (kv[k] !== v) return false;
    }
  }
  if (rule.match.label && !labelNames(issue).includes(rule.match.label)) return false;
  if (rule.match.titleRegex && !new RegExp(rule.match.titleRegex, 'i').test(issue.title)) return false;
  if (rule.match.textRegex) {
    const haystack = `${issue.title}\n${issue.description ?? ''}`;
    if (!new RegExp(rule.match.textRegex, 'i').test(haystack)) return false;
  }
  return true;
}

async function askLocalModel(
  table: RouteTable,
  issue: Issue,
  timeoutMs: number,
): Promise<string | null> {
  const llm = table.llm;
  if (!llm || !llm.enabled) return null;
  const candidates = Object.entries(table.agents)
    .map(([name, meta]) => `- ${name}: ${meta.description}`)
    .join('\n');
  if (candidates === '') return null;

  const prompt = [
    'Pick which worker agent should do this task. Answer with JSON only.',
    '',
    'Agents:',
    candidates,
    '',
    `Task title: ${issue.title}`,
    `Task description: ${issue.description ?? '(none)'}`,
    '',
    'Available agent names: ' + Object.keys(table.agents).join(', '),
    'Answer as {"agent":"<name>"} using one of the names above.',
  ].join('\n');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${llm.url.replace(/\/+$/, '')}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: llm.model,
        prompt,
        stream: false,
        format: 'json',
        options: { temperature: 0 },
      }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { response?: string };
    if (typeof body.response !== 'string') return null;
    const parsed = JSON.parse(body.response) as { agent?: unknown };
    const pick = typeof parsed.agent === 'string' ? parsed.agent.trim() : '';
    return pick !== '' && pick in table.agents ? pick : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function chooseAgent(table: RouteTable, issue: Issue, log: Logger): Promise<Decision> {
  const explicit = (issue.kvLabels ?? {}).diverge_agent;
  if (typeof explicit === 'string' && explicit.trim() !== '') {
    return { agent: explicit.trim(), source: 'task-kv-label', reason: 'task carries diverge_agent' };
  }

  for (const rule of table.rules) {
    if (matches(rule, issue)) {
      return { agent: rule.agent, source: 'rule', reason: JSON.stringify(rule.match) };
    }
  }

  const picked = await askLocalModel(table, issue, table.llm?.timeoutMs ?? 20_000);
  if (picked) {
    log('info', 'route.llm', { issueId: issue.id, agent: picked });
    return { agent: picked, source: 'llm', reason: `chose ${picked} among ${Object.keys(table.agents).join(', ')}` };
  }

  return { agent: table.default, source: 'default', reason: 'no explicit choice, rule or model answer' };
}
