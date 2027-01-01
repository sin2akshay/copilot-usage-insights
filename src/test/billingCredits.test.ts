import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const vscodeConfig = vi.hoisted(() => ({
  values: new Map<string, unknown>(),
}));

vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: () => ({
      get: (key: string, fallback: unknown) => vscodeConfig.values.get(key) ?? fallback,
    }),
  },
}));

import { combineCredits, fetchCreditsAggregate, humanizeModelId, sessionsToCreditsAggregate } from '../billing/creditsData';
import { tokensToCredits } from '../billing/costCalculator';
import { creditsAllowanceForPlan, isPreviewMode, resolveView } from '../billing/modeResolver';
import { getPricing, loadPricingFromJson } from '../billing/pricing';
import bundledPricing from '../billing/pricing.json';
import type { ChatSession, PlanInfo } from '../core/models';

const fakeFetch = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>();

vi.stubGlobal('fetch', fakeFetch);
function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as Response;
}

const monthlyPlan: PlanInfo = { type: 'pro', billingCycle: 'monthly', creditsAllowance: 1000 };
const annualPlan: PlanInfo = { type: 'pro', billingCycle: 'annual', creditsAllowance: 1000 };

beforeEach(() => {
  fakeFetch.mockReset();
  vscodeConfig.values.clear();
  loadPricingFromJson({
    models: {
      'gpt-5': { displayName: 'GPT-5', inputPerM: 100, outputPerM: 500, cachedPerM: 10 },
      'claude-sonnet-4.6': { displayName: 'Claude Sonnet 4.6', inputPerM: 300, outputPerM: 1500, cachedPerM: 30, cacheWritePerM: 375 },
      _fallback: { displayName: 'Unknown model', inputPerM: 200, outputPerM: 1000, cachedPerM: 20 },
    },
  });
});

afterEach(() => { vi.restoreAllMocks(); });

describe('billing mode resolver', () => {
  it('keeps auto on premium requests before June 1', () => {
    expect(resolveView(monthlyPlan, 'auto', Date.parse('2026-05-13T12:00:00Z'))).toBe('premium-requests');
  });

  it('switches monthly auto users to AI Credits on June 1', () => {
    expect(resolveView(monthlyPlan, 'auto', Date.parse('2026-06-01T00:00:00Z'))).toBe('ai-credits');
  });

  it('keeps annual auto users on premium requests after June 1', () => {
    expect(resolveView(annualPlan, 'auto', Date.parse('2026-06-01T00:00:00Z'))).toBe('premium-requests');
  });

  it('uses AI Credits when the billing cycle is unknown', () => {
    expect(resolveView({ ...monthlyPlan, billingCycle: 'unknown' }, 'auto', Date.parse('2027-01-02T00:00:00Z'))).toBe('ai-credits');
  });

  it('follows the billing model GitHub reports over the billing cycle', () => {
    const now = Date.parse('2027-01-02T00:00:00Z');
    expect(resolveView({ ...annualPlan, tokenBasedBilling: true }, 'auto', now)).toBe('ai-credits');
    expect(resolveView({ ...monthlyPlan, tokenBasedBilling: false }, 'auto', now)).toBe('premium-requests');
    expect(resolveView({ ...monthlyPlan, tokenBasedBilling: true }, 'premium-requests', now)).toBe('premium-requests');
  });

  it('detects preview mode before June 1', () => {
    expect(isPreviewMode(Date.parse('2026-05-31T23:59:59Z'))).toBe(true);
    expect(isPreviewMode(Date.parse('2026-06-01T00:00:00Z'))).toBe(false);
  });

  it('returns configured plan allowances', () => {
    expect(creditsAllowanceForPlan('free')).toBe(0);
    expect(creditsAllowanceForPlan('pro')).toBe(1500);
    expect(creditsAllowanceForPlan('pro-plus')).toBe(7000);
    expect(creditsAllowanceForPlan('max')).toBe(20000);
    expect(creditsAllowanceForPlan('business')).toBe(1900);
  });
});

describe('pricing and cost calculation', () => {
  it('converts tokens to credits', () => {
    const cost = tokensToCredits('gpt-5', 1_000_000, 2_000_000, 500_000);
    expect(cost.credits).toBe(1105);
    expect(cost.dollars).toBeCloseTo(11.05, 5);
  });

  it('includes model-specific cache-write token rates', () => {
    const cost = tokensToCredits('claude-sonnet-4.6', 0, 0, 0, 1_000_000);
    expect(cost.credits).toBe(375);
    expect(cost.dollars).toBeCloseTo(3.75, 5);
  });

  it('merges user overrides with bundled pricing', () => {
    vscodeConfig.values.set('pricing.overrides', {
      'gpt-5': { outputPerM: 750 },
    });

    expect(getPricing('gpt-5')).toMatchObject({ inputPerM: 100, outputPerM: 750, cachedPerM: 10 });
  });

  it('uses fallback pricing for unknown models', () => {
    expect(getPricing('new-model')).toMatchObject({ modelId: 'new-model', displayName: 'Unknown model', inputPerM: 200 });
  });
});

describe('bundled pricing', () => {
  beforeEach(() => loadPricingFromJson(bundledPricing as Parameters<typeof loadPricingFromJson>[0]));

  it('matches model IDs written in different styles', () => {
    expect(getPricing('claude-opus-5-6').displayName).toBe('Claude Opus 5.6');
    expect(getPricing('GPT-6.2 Sol').displayName).toBe('GPT-6.2 Sol');
    expect(getPricing('gemini-4-neon-preview').displayName).toBe('Gemini 4 Neon');
  });

  it('applies long-context rates to the whole request above the threshold', () => {
    expect(tokensToCredits('gpt-6.2-sol', 272_000, 0, 0).credits).toBeCloseTo(54.4, 5);
    expect(tokensToCredits('gpt-6.2-sol', 200_000, 0, 100_000).credits).toBeCloseTo(82, 5);
  });

  it('keeps retired models so older sessions still have a price', () => {
    expect(getPricing('gpt-5.5')).toMatchObject({ inputPerM: 500, outputPerM: 3000 });
  });

  it('shows readable names for known, reported and unknown models', () => {
    expect(humanizeModelId('gpt-6.2-sol')).toBe('GPT-6.2 Sol');
    expect(humanizeModelId('Some New-Model 7')).toBe('Some New-Model 7');
    expect(humanizeModelId('some-new-model')).toBe('Some New Model');
  });
});

describe('combining credit sources', () => {
  const local = sessionsToCreditsAggregate([], 1500, Date.UTC(2027, 0, 2));
  const report = { ...local, source: 'github-api' as const, creditsUsed: 90, byModel: [{ modelId: 'x', displayName: 'X', credits: 90, dollars: 0.9 }] };

  it('uses the live quota total and keeps the report breakdown', () => {
    const result = combineCredits({ creditsUsed: 120.456 }, 1500, report, local);
    expect(result).toMatchObject({ source: 'github-quota', creditsUsed: 120.46, dollarsSpent: 1.2, creditsAllowance: 1500 });
    expect(result?.byModel).toHaveLength(1);
  });

  it('falls back to the report, then local logs, then nothing', () => {
    expect(combineCredits({}, 1500, report, local)?.source).toBe('github-api');
    expect(combineCredits({}, 1500, null, local)?.source).toBe('local-estimate');
    expect(combineCredits({}, 1500, null, null)).toBeNull();
  });
});

describe('credits aggregate API', () => {
  it('reads the documented AI credit report', async () => {
    fakeFetch.mockResolvedValue(jsonResponse({
      timePeriod: { year: 2027 },
      user: 'testuser',
      usageItems: [
        { product: 'Copilot AI Credits', sku: 'AI Credit', model: 'GPT-5', unitType: 'ai-credits', pricePerUnit: 0.01, grossQuantity: 100, grossAmount: 1, discountQuantity: 100, discountAmount: 1, netQuantity: 0, netAmount: 0 },
      ],
    }));

    const aggregate = await fetchCreditsAggregate('tok', 'testuser', 1500);
    expect(String(fakeFetch.mock.calls[0][0])).toMatch(/\/users\/testuser\/settings\/billing\/ai_credit\/usage\?year=\d{4}&month=\d{1,2}$/);
    expect(aggregate).toMatchObject({ creditsUsed: 100, dollarsSpent: 1 });
  });

  it('parses Copilot usage items into a credits aggregate', async () => {
    fakeFetch.mockResolvedValue(jsonResponse({
      usageItems: [
        { product: 'Copilot', model: 'gpt-5', unitType: 'credits', netQuantity: 120, netAmount: 1.2 },
        { product: 'Copilot', model: 'claude-3.7-sonnet', unitType: 'credits', netQuantity: 80, netAmount: 0.8 },
        { product: 'Actions', model: 'linux', unitType: 'minutes', netQuantity: 99, netAmount: 9.9 },
      ],
    }));

    const aggregate = await fetchCreditsAggregate('tok', 'testuser', 1000);
    expect(aggregate?.source).toBe('github-api');
    expect(aggregate?.creditsUsed).toBe(200);
    expect(aggregate?.dollarsSpent).toBe(2);
    expect(aggregate?.byModel.map(model => model.modelId)).toEqual(['gpt-5', 'claude-3.7-sonnet']);
  });

  it('uses gross AI Credits usage when net billing is discounted to zero', async () => {
    fakeFetch.mockResolvedValue(jsonResponse({
      usageItems: [
        { product: 'Copilot', model: 'gpt-5', unitType: 'credits', grossQuantity: 42, grossAmount: 0.42, netQuantity: 0, netAmount: 0 },
      ],
    }));

    const aggregate = await fetchCreditsAggregate('tok', 'testuser', 1000);
    expect(aggregate?.creditsUsed).toBe(42);
    expect(aggregate?.dollarsSpent).toBe(0.42);
    expect(aggregate?.byModel[0]?.requestCount).toBe(42);
  });

  it('returns null for users outside enhanced billing access', async () => {
    fakeFetch.mockResolvedValue(jsonResponse({}, 404));
    await expect(fetchCreditsAggregate('tok', 'testuser', 1000)).resolves.toBeNull();
  });

  it('builds local estimates from sessions in the current cycle', () => {
    const now = Date.UTC(2026, 4, 13, 12);
    const sessions: ChatSession[] = [
      makeSession({ id: 'a', lastTurnAt: Date.UTC(2026, 4, 13), model: 'gpt-5', credits: 12, dollars: 0.12 }),
      makeSession({ id: 'b', lastTurnAt: Date.UTC(2026, 3, 30), model: 'gpt-5', credits: 50, dollars: 0.5 }),
    ];

    const aggregate = sessionsToCreditsAggregate(sessions, 1000, now);
    expect(aggregate.source).toBe('local-estimate');
    expect(aggregate.creditsUsed).toBe(12);
    expect(aggregate.byModel).toHaveLength(1);
  });

  it('uses per-model session usage when available', () => {
    const now = Date.UTC(2026, 4, 13, 12);
    const session = makeSession({ id: 'multi', lastTurnAt: Date.UTC(2026, 4, 13), model: 'gpt-5', credits: 0, dollars: 0 });
    session.modelUsage = {
      'gpt-5': { inputTokens: 100, outputTokens: 50, cachedTokens: 10, credits: 5, dollars: 0.05, requestCount: 1 },
      'claude-3.7-sonnet': { inputTokens: 200, outputTokens: 100, cachedTokens: 0, credits: 9, dollars: 0.09, requestCount: 1 },
    };

    const aggregate = sessionsToCreditsAggregate([session], 1000, now);
    expect(aggregate.creditsUsed).toBe(14);
    expect(aggregate.byModel.map(model => model.modelId)).toEqual(['claude-3.7-sonnet', 'gpt-5']);
  });
});

function makeSession(input: { id: string; lastTurnAt: number; model: string; credits: number; dollars: number }): ChatSession {
  return {
    id: input.id,
    filePath: `/${input.id}.jsonl`,
    workspaceName: 'repo',
    editor: 'vscode',
    mode: 'agent',
    startedAt: input.lastTurnAt - 60_000,
    lastTurnAt: input.lastTurnAt,
    turnCount: 2,
    models: [input.model],
    tokens: { input: 100, output: 50, cached: 25 },
    estimatedCredits: input.credits,
    estimatedDollars: input.dollars,
    toolCallSummary: {},
    subAgentCount: 0,
  };
}