import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchBillingUsage, fetchUsage } from '../github/usageReports';

// Stub global fetch
const fakeFetch = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>();
vi.stubGlobal('fetch', fakeFetch);

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as Response;
}

beforeEach(() => { fakeFetch.mockReset(); });
afterEach(() => { vi.restoreAllMocks(); });

describe('fetchUsage', () => {
  it('parses a normal Pro response', async () => {
    fakeFetch.mockResolvedValue(
      jsonResponse({
        copilot_plan: 'individual',
        quota_reset_date: '2026-02-01T00:00:00Z',
        quota_snapshots: {
          premium_interactions: {
            percent_remaining: 50,
            remaining: 150,
            entitlement: 300,
            unlimited: false,
            overage_permitted: true,
            overage_count: 0,
          },
        },
      }),
    );

    const data = await fetchUsage('tok');
    expect(data.plan).toBe('Pro');
    expect(data.used).toBe(150);
    expect(data.remaining).toBe(150);
    expect(data.quota).toBe(300);
    expect(data.usedPct).toBe(50);
    expect(data.unlimited).toBe(false);
    expect(data.noData).toBe(false);
    expect(data.overageEnabled).toBe(true);
    expect(data.overageUsed).toBe(0);
    expect(data.isManagedPlan).toBe(false);
  });

  it('prefers exact remaining counts over percent-derived rounding', async () => {
    fakeFetch.mockResolvedValue(
      jsonResponse({
        copilot_plan: 'individual',
        quota_snapshots: {
          premium_interactions: {
            percent_remaining: 25.2,
            remaining: 75,
            entitlement: 300,
            unlimited: false,
            overage_permitted: true,
            overage_count: 0,
          },
        },
      }),
    );

    const data = await fetchUsage('tok');
    expect(data.remaining).toBe(75);
    expect(data.used).toBe(225);
    expect(data.usedPct).toBe(75);
  });

  it('handles unlimited plans', async () => {
    fakeFetch.mockResolvedValue(
      jsonResponse({
        copilot_plan: 'business',
        quota_snapshots: {
          premium_interactions: {
            unlimited: true,
          },
        },
      }),
    );

    const data = await fetchUsage('tok');
    expect(data.unlimited).toBe(true);
    expect(data.noData).toBe(false);
    expect(data.plan).toBe('Business');
    expect(data.isManagedPlan).toBe(true);
  });

  it('returns noData when no premium_interactions', async () => {
    fakeFetch.mockResolvedValue(
      jsonResponse({
        copilot_plan: 'free',
        quota_snapshots: {},
      }),
    );

    const data = await fetchUsage('tok');
    expect(data.noData).toBe(true);
    expect(data.plan).toBe('Free');
    expect(data.isManagedPlan).toBe(false);
  });

  it('throws AUTH on 401', async () => {
    fakeFetch.mockResolvedValue(jsonResponse({}, 401));
    await expect(fetchUsage('tok')).rejects.toMatchObject({ code: 'AUTH' });
  });

  it('throws FORBIDDEN on 403', async () => {
    fakeFetch.mockResolvedValue(jsonResponse({}, 403));
    await expect(fetchUsage('tok')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('throws RATE_LIMIT on 429', async () => {
    fakeFetch.mockResolvedValue(jsonResponse({}, 429));
    await expect(fetchUsage('tok')).rejects.toMatchObject({ code: 'RATE_LIMIT' });
  });

  it('throws SERVER_ERROR on 500+', async () => {
    fakeFetch.mockResolvedValue(jsonResponse({}, 502));
    await expect(fetchUsage('tok')).rejects.toMatchObject({ code: 'SERVER_ERROR' });
  });

  it('throws NETWORK_ERROR on fetch failure', async () => {
    fakeFetch.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(fetchUsage('tok')).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  });

  it('maps copilot_plan labels correctly', async () => {
    for (const [raw, label] of [
      ['free', 'Free'],
      ['individual', 'Pro'],
      ['individual_pro', 'Pro+'],
      ['individual_max', 'Max'],
      ['individual_edu', 'Student'],
      ['business', 'Business'],
      ['enterprise', 'Enterprise'],
    ]) {
      fakeFetch.mockResolvedValue(
        jsonResponse({
          copilot_plan: raw,
          quota_snapshots: {
            premium_interactions: { percent_remaining: 100, entitlement: 100 },
          },
        }),
      );
      const data = await fetchUsage('tok');
      expect(data.plan).toBe(label);
      expect(data.isManagedPlan).toBe(label === 'Business' || label === 'Enterprise');
    }
  });
});

describe('fetchUsage under AI Credits billing', () => {
  const respond = (premium: Record<string, unknown>, extra: Record<string, unknown> = {}) => fakeFetch.mockResolvedValue(
    jsonResponse({ copilot_plan: 'individual', token_based_billing: true, quota_snapshots: { premium_interactions: premium }, ...extra }),
  );

  it('reads string entitlements and fractional remaining credits', async () => {
    respond({ entitlement: '1500', quota_remaining: 1234.5, percent_remaining: 82.3, unlimited: false });
    const data = await fetchUsage('tok');
    expect(data.tokenBasedBilling).toBe(true);
    expect(data.quota).toBe(1500);
    expect(data.creditsAllowance).toBe(1500);
    expect(data.creditsUsed).toBeCloseTo(265.5, 5);
  });

  it('adds additional usage and ignores a credits_used counter stuck at 0', async () => {
    respond({ entitlement: '1500', quota_remaining: 0, percent_remaining: 0, overage_count: 40, credits_used: 0, unlimited: false });
    expect((await fetchUsage('tok')).creditsUsed).toBe(1540);
  });

  it('uses credits_used for pooled organization seats', async () => {
    respond({ entitlement: '0', remaining: 0, percent_remaining: 100, credits_used: 3293, unlimited: true }, { copilot_plan: 'business' });
    const data = await fetchUsage('tok');
    expect(data.creditsUsed).toBe(3293);
    expect(data.creditsAllowance).toBe(0);
  });

  it('leaves credits undefined on legacy annual plans', async () => {
    respond({ entitlement: 300, remaining: 200, percent_remaining: 66.7 }, { token_based_billing: false });
    const data = await fetchUsage('tok');
    expect(data.tokenBasedBilling).toBe(false);
    expect(data.creditsUsed).toBeUndefined();
    expect(data.creditsAllowance).toBeUndefined();
  });

  it('detects Free and Student accounts from the SKU and prefers the UTC reset time', async () => {
    respond({ entitlement: '0' }, { access_type_sku: 'free_educational_quota', quota_reset_date: '2027-01-31', quota_reset_date_utc: '2027-02-01T00:00:00.000Z' });
    const data = await fetchUsage('tok');
    expect(data.plan).toBe('Student');
    expect(data.resetDate.toISOString()).toBe('2027-02-01T00:00:00.000Z');
  });
});

describe('fetchBillingUsage', () => {
  it('parses a normal billing response', async () => {
    fakeFetch.mockResolvedValue(
      jsonResponse({
        timePeriod: { year: 2026, month: 4 },
        user: 'testuser',
        usageItems: [
          { model: 'Claude Opus 4.6', pricePerUnit: 0.04, grossQuantity: 33, grossAmount: 1.32, discountQuantity: 33, discountAmount: 1.32, netQuantity: 0, netAmount: 0 },
          { model: 'GPT-5.4', pricePerUnit: 0.04, grossQuantity: 29, grossAmount: 1.16, discountQuantity: 29, discountAmount: 1.16, netQuantity: 0, netAmount: 0 },
        ],
      }),
    );

    const data = await fetchBillingUsage('tok', 'testuser');
    expect(data.year).toBe(2026);
    expect(data.month).toBe(4);
    expect(data.user).toBe('testuser');
    expect(data.items).toHaveLength(2);
    expect(data.items[0].model).toBe('Claude Opus 4.6');
    expect(data.items[0].grossQuantity).toBe(33);
    expect(data.totalGross).toBeCloseTo(2.48, 2);
    expect(data.totalNet).toBe(0);
  });

  it('handles empty usageItems', async () => {
    fakeFetch.mockResolvedValue(
      jsonResponse({
        timePeriod: { year: 2026, month: 4 },
        user: 'testuser',
        usageItems: [],
      }),
    );

    const data = await fetchBillingUsage('tok', 'testuser');
    expect(data.items).toHaveLength(0);
    expect(data.totalGross).toBe(0);
    expect(data.totalNet).toBe(0);
  });

  it('filters out models with zero requests', async () => {
    fakeFetch.mockResolvedValue(
      jsonResponse({
        timePeriod: { year: 2026, month: 4 },
        user: 'testuser',
        usageItems: [
          { model: 'Claude Haiku 4.5', pricePerUnit: 0.04, grossQuantity: 0, grossAmount: 0, discountQuantity: 0, discountAmount: 0, netQuantity: 0, netAmount: 0 },
          { model: 'GPT-5.4', pricePerUnit: 0.04, grossQuantity: 12, grossAmount: 0.48, discountQuantity: 12, discountAmount: 0.48, netQuantity: 0, netAmount: 0 },
        ],
      }),
    );

    const data = await fetchBillingUsage('tok', 'testuser');
    expect(data.items).toHaveLength(1);
    expect(data.items[0].model).toBe('GPT-5.4');
    expect(data.totalGross).toBeCloseTo(0.48, 2);
    expect(data.totalNet).toBe(0);
  });

  it('throws AUTH on 401', async () => {
    fakeFetch.mockResolvedValue(jsonResponse({}, 401));
    await expect(fetchBillingUsage('tok', 'testuser')).rejects.toMatchObject({ code: 'AUTH' });
  });

  it('throws FORBIDDEN on 403', async () => {
    fakeFetch.mockResolvedValue(jsonResponse({}, 403));
    await expect(fetchBillingUsage('tok', 'testuser')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('throws RATE_LIMIT on 429', async () => {
    fakeFetch.mockResolvedValue(jsonResponse({}, 429));
    await expect(fetchBillingUsage('tok', 'testuser')).rejects.toMatchObject({ code: 'RATE_LIMIT' });
  });

  it('throws SERVER_ERROR on 500+', async () => {
    fakeFetch.mockResolvedValue(jsonResponse({}, 502));
    await expect(fetchBillingUsage('tok', 'testuser')).rejects.toMatchObject({ code: 'SERVER_ERROR' });
  });

  it('throws NETWORK_ERROR on fetch failure', async () => {
    fakeFetch.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(fetchBillingUsage('tok', 'testuser')).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  });

  it('rejects invalid login (path traversal)', async () => {
    await expect(fetchBillingUsage('tok', '../evil')).rejects.toMatchObject({ code: 'API_ERROR' });
  });

  it('handles malformed response (missing usageItems)', async () => {
    fakeFetch.mockResolvedValue(
      jsonResponse({
        timePeriod: { year: 2026, month: 4 },
        user: 'testuser',
      }),
    );

    const data = await fetchBillingUsage('tok', 'testuser');
    expect(data.items).toHaveLength(0);
    expect(data.totalGross).toBe(0);
  });
});