import { describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  workspace: { getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }) },
}));

import { loadPricingFromJson } from '../billing/pricing';
import bundledPricing from '../billing/pricing.json';
import { parseCopilotSession } from '../logs/copilotSession';

loadPricingFromJson(bundledPricing as Parameters<typeof loadPricingFromJson>[0]);

// Same shape as a log written by Copilot CLI 1.0.129, with bodies shortened and a cost added.
const at = (second: number) => `2027-01-01T21:13:${String(second).padStart(2, '0')}.000Z`;
const event = (type: string, second: number, data: object, extra: object = {}) =>
  JSON.stringify({ type, data, id: `${type}-${second}`, timestamp: at(second), parentId: null, ...extra });
const call = (sequence: number, second: number, credits: number | null, usage: object = {}) => event('session.usage_record', second, {
  usage: {
    accounting: { sourceSessionId: 's1', sequence, usageId: `x${sequence}` },
    model: 'gpt-6.2-sol', inputTokens: 1000, outputTokens: 50, cacheReadTokens: 400, cacheWriteTokens: 0,
    ...(credits === null ? {} : { copilotUsage: { totalNanoAiu: credits * 1e9 } }),
    ...usage,
  },
});
const shutdown = (second: number, credits: number, calls: number) => event('session.shutdown', second, {
  modelMetrics: {
    'gpt-6.2-sol': {
      requests: { count: calls },
      usage: { inputTokens: 1000 * calls, outputTokens: 50 * calls, cacheReadTokens: 400 * calls, cacheWriteTokens: 0 },
      totalNanoAiu: credits * 1e9,
    },
  },
});
const opening = [
  event('session.start', 8, { sessionId: 's1', context: { cwd: '/home/me/repo/src', gitRoot: '/home/me/repo' } }),
  event('user.message', 9, { content: 'SECRET_PROMPT' }),
  event('assistant.turn_start', 10, { turnId: '0' }),
];

describe('parseCopilotSession', () => {
  it('counts an open chat from its per-call records', async () => {
    const session = await parseCopilotSession([
      ...opening,
      call(1, 11, 1.5),
      event('tool.execution_start', 12, { toolName: 'bash', arguments: { command: 'SECRET_COMMAND' } }),
      call(2, 13, 2),
      '{"type":"session.usage_record","data":{"usa',
    ], '/x/s1/events.jsonl');
    expect(session).toMatchObject({
      editor: 'copilot-agent', workspaceName: 'repo', turnCount: 1, estimatedCredits: 3.5, models: ['gpt-6.2-sol'],
      tokens: { input: 1200, output: 100, cached: 800 }, toolCallSummary: { bash: 1 }, lastTurnAt: Date.parse(at(13)),
    });
    expect(session?.modelUsage?.['gpt-6.2-sol'].requestCount).toBe(2);
    expect(JSON.stringify(session)).not.toContain('SECRET');
  });

  it('does not count calls twice after closing and resuming', async () => {
    const session = await parseCopilotSession([
      ...opening, call(1, 11, 1.5), call(2, 12, 2), shutdown(13, 3.5, 2),
      event('session.resume', 20, { context: { cwd: '/home/me/repo' } }), call(3, 21, 1), shutdown(22, 4.5, 3),
      event('session.resume', 30, {}), call(4, 31, 0.5),
    ], '/x/s1/events.jsonl');
    expect(session?.estimatedCredits).toBeCloseTo(5, 9);
    expect(session?.modelUsage?.['gpt-6.2-sol'].requestCount).toBe(4);
  });

  it('ignores repeated records and replay checkpoints', async () => {
    const session = await parseCopilotSession([
      ...opening, call(1, 11, 1.5), call(1, 11, 1.5),
      event('assistant.turn_start', 10, { turnId: '0' }, { checkpoint: true }),
    ], '/x/s1/events.jsonl');
    expect(session).toMatchObject({ estimatedCredits: 1.5, turnCount: 1 });
  });

  it('charges nothing for your own model key and estimates when no cost is recorded', async () => {
    const own = await parseCopilotSession([...opening, call(1, 11, null, { aiCreditsStatus: 'unavailable' })], '/x/a/events.jsonl');
    expect(own?.estimatedCredits).toBe(0);
    const older = await parseCopilotSession([...opening, call(1, 11, null)], '/x/b/events.jsonl');
    expect(older?.estimatedCredits).toBeCloseTo((600 * 200 + 400 * 10 + 50 * 1000) / 1e6, 9);
  });

  it('skips sessions with no activity', async () => {
    expect(await parseCopilotSession([opening[0]], '/x/c/events.jsonl')).toBeNull();
  });
});
