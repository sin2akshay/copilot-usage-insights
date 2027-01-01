import * as crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

import { tokensToCredits } from '../billing/costCalculator';
import type { ChatSession, SessionModelUsage } from '../core/models';

/**
 * Reader for the session log written by the Copilot agent in VS Code and by Copilot CLI:
 * `<copilot home>/session-state/<session id>/events.jsonl`.
 *
 * - `session.usage_record` is saved for every model call.
 * - `session.shutdown` holds totals for the whole session so far, including calls from before a
 *   resume. It replaces everything counted up to that point.
 *
 * Only the fields named below are read. Prompts, responses and tool data are never kept.
 */

type Json = Record<string, unknown>;

const EVENT_TYPES = [
  'session.start', 'session.resume', 'session.context_changed', 'session.usage_record', 'session.shutdown',
  'user.message', 'assistant.turn_start', 'assistant.message', 'tool.execution_start', 'subagent.started',
] as const;

const NANO_PER_CREDIT = 1_000_000_000;

export async function parseCopilotSessionFile(filePath: string): Promise<ChatSession | null> {
  const lines = createInterface({ input: createReadStream(filePath, 'utf8'), crlfDelay: Infinity });
  return parseCopilotSession(lines, filePath);
}

export async function parseCopilotSession(
  lines: AsyncIterable<string> | Iterable<string>,
  filePath: string,
): Promise<ChatSession | null> {
  let usage: Record<string, SessionModelUsage> = {};
  const seenCalls = new Set<string>();
  const models = new Set<string>();
  const toolCallSummary: Record<string, number> = {};
  let workspaceName = '';
  let startedAt = Number.POSITIVE_INFINITY;
  let lastTurnAt = 0;
  let turnCount = 0;
  let subAgentCount = 0;
  let sawEvent = false;

  for await (const line of lines) {
    // Most lines are message bodies. Skip them without parsing.
    if (!EVENT_TYPES.some(type => line.includes(`"${type}"`))) { continue; }

    let event: Json;
    try {
      event = JSON.parse(line) as Json;
    } catch {
      continue; // The last line can be cut off while Copilot is still writing.
    }
    const data = asObject(event.data);
    // Replay checkpoints repeat earlier history.
    if (!data || event.checkpoint === true) { continue; }

    const timestamp = typeof event.timestamp === 'string' ? Date.parse(event.timestamp) : NaN;
    if (Number.isFinite(timestamp)) { startedAt = Math.min(startedAt, timestamp); }
    const markActive = () => { if (Number.isFinite(timestamp)) { lastTurnAt = Math.max(lastTurnAt, timestamp); } };
    sawEvent = true;

    switch (event.type) {
      case 'session.start':
      case 'session.resume':
        workspaceName = folderName(asObject(data.context)) ?? workspaceName;
        break;
      case 'session.context_changed':
        workspaceName = folderName(data) ?? workspaceName;
        break;
      case 'user.message':
        markActive();
        break;
      case 'assistant.turn_start':
        if (!event.agentId) { turnCount++; }
        markActive();
        break;
      case 'assistant.message':
        if (typeof data.model === 'string' && data.model) { models.add(data.model); }
        markActive();
        break;
      case 'tool.execution_start':
        if (typeof data.toolName === 'string' && data.toolName) {
          toolCallSummary[data.toolName] = (toolCallSummary[data.toolName] ?? 0) + 1;
        }
        markActive();
        break;
      case 'subagent.started':
        subAgentCount++;
        break;
      case 'session.usage_record': {
        const record = asObject(data.usage);
        if (!record) { break; }
        const accounting = asObject(record.accounting);
        if (accounting?.sequence !== undefined) {
          const key = `${String(accounting.sourceSessionId)}:${String(accounting.sequence)}`;
          if (seenCalls.has(key)) { break; }
          seenCalls.add(key);
        }
        const modelId = typeof record.model === 'string' && record.model ? record.model : 'unknown';
        addUsage(usage, modelId, toUsage(modelId, record, asObject(record.copilotUsage)?.totalNanoAiu, record.aiCreditsStatus, 1));
        markActive();
        break;
      }
      case 'session.shutdown': {
        const totals = readTotals(data);
        if (totals) { usage = totals; }
        break;
      }
    }
  }

  if (!sawEvent || lastTurnAt === 0) { return null; }

  const rows = Object.values(usage);
  const sum = (pick: (row: SessionModelUsage) => number) => rows.reduce((total, row) => total + pick(row), 0);
  const estimatedCredits = sum(row => row.credits);

  return {
    id: crypto.createHash('sha256').update(filePath).digest('hex').slice(0, 12),
    filePath,
    workspaceName: workspaceName || 'No workspace',
    editor: 'copilot-agent',
    mode: 'agent',
    startedAt: Number.isFinite(startedAt) ? startedAt : lastTurnAt,
    lastTurnAt,
    turnCount,
    models: rows.length > 0 ? Object.keys(usage) : [...models],
    tokens: { input: sum(row => row.inputTokens), output: sum(row => row.outputTokens), cached: sum(row => row.cachedTokens) },
    modelUsage: usage,
    estimatedCredits,
    estimatedDollars: estimatedCredits * 0.01,
    toolCallSummary,
    subAgentCount,
  };
}

function readTotals(data: Json): Record<string, SessionModelUsage> | null {
  const metrics = asObject(data.modelMetrics) ?? asObject(asObject(data.accountingSnapshot)?.modelMetrics);
  if (!metrics || Object.keys(metrics).length === 0) { return null; }

  const totals: Record<string, SessionModelUsage> = {};
  for (const [modelId, raw] of Object.entries(metrics)) {
    const metric = asObject(raw);
    const tokens = asObject(metric?.usage);
    if (!metric || !tokens) { continue; }
    const count = count0(asObject(metric.requests)?.count);
    addUsage(totals, modelId, toUsage(modelId, tokens, metric.totalNanoAiu, metric.aiCreditsStatus, count));
  }
  return totals;
}

function toUsage(modelId: string, tokens: Json, nanoAiu: unknown, status: unknown, requestCount: number): SessionModelUsage {
  const cacheRead = count0(tokens.cacheReadTokens);
  const cacheWrite = count0(tokens.cacheWriteTokens);
  const outputTokens = count0(tokens.outputTokens);
  // `inputTokens` is the whole prompt, including the cached part.
  const inputTokens = Math.max(0, count0(tokens.inputTokens) - cacheRead - cacheWrite);

  let credits: number;
  if (typeof nanoAiu === 'number' && Number.isFinite(nanoAiu) && nanoAiu >= 0) {
    credits = nanoAiu / NANO_PER_CREDIT;
  } else if (status === 'unavailable') {
    credits = 0; // No charge was reported, for example when you use your own model key.
  } else {
    credits = tokensToCredits(modelId, inputTokens, outputTokens, cacheRead, cacheWrite).credits;
  }

  return { inputTokens, outputTokens, cachedTokens: cacheRead + cacheWrite, credits, dollars: credits * 0.01, requestCount };
}

function addUsage(target: Record<string, SessionModelUsage>, modelId: string, next: SessionModelUsage): void {
  const row = target[modelId];
  if (!row) { target[modelId] = next; return; }
  row.inputTokens += next.inputTokens;
  row.outputTokens += next.outputTokens;
  row.cachedTokens += next.cachedTokens;
  row.credits += next.credits;
  row.dollars += next.dollars;
  row.requestCount += next.requestCount;
}

function folderName(context: Json | null): string | undefined {
  const folder = context?.gitRoot ?? context?.cwd;
  if (typeof folder !== 'string') { return undefined; }
  return folder.split(/[\\/]+/).filter(Boolean).at(-1);
}

function asObject(value: unknown): Json | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : null;
}

function count0(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}
