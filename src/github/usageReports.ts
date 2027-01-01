import type { ApiErrorCode, BillingData, BillingUsageItem, QuotaSnapshot, UsageData } from '../core/models';
import { isManagedPlan, PLAN_LABELS } from '../core/models';

const COPILOT_INTERNAL_USER_URL = 'https://api.github.com/copilot_internal/user';
const REQUEST_TIMEOUT_MS = 15_000;

class ApiError extends Error {
  code: ApiErrorCode;
  constructor(code: ApiErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Fetch Copilot premium-request usage from the internal GitHub API.
 * Uses the same endpoint as the euxx/github-copilot-usage extension.
 */
export async function fetchUsage(token: string): Promise<UsageData> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetch(COPILOT_INTERNAL_USER_URL, {
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'User-Agent': 'copilot-usage-insights',
      },
    });
  } catch (e: unknown) {
    clearTimeout(timeout);
    const isTimeout = e instanceof Error && e.name === 'AbortError';
    throw new ApiError(
      isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
      isTimeout ? 'Request timed out' : 'Network error',
    );
  }
  clearTimeout(timeout);

  if (res.status === 401) {
    throw new ApiError('AUTH', 'Not signed in (401)');
  }
  if (res.status === 403) {
    throw new ApiError('FORBIDDEN', 'Forbidden (403)');
  }
  if (res.status === 429) {
    throw new ApiError('RATE_LIMIT', 'Rate limited');
  }
  if (!res.ok) {
    throw new ApiError(
      res.status >= 500 ? 'SERVER_ERROR' : 'API_ERROR',
      `API error: ${res.status}`,
    );
  }

  let data: Record<string, unknown>;
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    throw new ApiError('API_ERROR', 'Invalid JSON from GitHub API');
  }

  const plan = resolvePlanLabel(data);
  const managedPlan = isManagedPlan(plan);

  const quotaSnapshots = data.quota_snapshots as Record<string, unknown> | undefined;
  const pi = quotaSnapshots?.premium_interactions as Record<string, unknown> | undefined;

  // Parse individual quota snapshots
  const chatQuota = parseQuotaSnapshot('chat', quotaSnapshots?.chat as Record<string, unknown> | undefined);
  const completionsQuota = parseQuotaSnapshot('completions', quotaSnapshots?.completions as Record<string, unknown> | undefined);
  const premiumQuota = parseQuotaSnapshot('premium_interactions', pi);

  // Parse account-level fields
  const chatEnabled = data.chat_enabled === true;
  const mcpEnabled = data.is_mcp_enabled === true;
  const assignedDate = typeof data.assigned_date === 'string' ? parseDateOrFallbackNull(data.assigned_date) : null;
  const accessType = (data.access_type_sku as string) ?? 'unknown';
  const tokenBasedBilling = typeof data.token_based_billing === 'boolean' ? data.token_based_billing : undefined;
  const creditsAllowance = tokenBasedBilling ? parseCreditsAllowance(pi) : undefined;
  const creditsUsed = tokenBasedBilling ? parseCreditsUsed(pi) : undefined;
  const entitlement = toNumber(pi?.entitlement) ?? 0;
  const overageUsed = toNumber(pi?.overage_count) ?? 0;
  const resetDate = parseResetDate(data);

  if (!pi || (pi.percent_remaining == null)) {
    const unlimited = !!pi?.unlimited;
    return {
      used: 0,
      remaining: 0,
      quota: entitlement,
      usedPct: 0,
      unlimited,
      noData: !unlimited,
      overageEnabled: !!pi?.overage_permitted,
      overageUsed,
      plan,
      isManagedPlan: managedPlan,
      resetDate,
      chatQuota,
      completionsQuota,
      premiumQuota,
      chatEnabled,
      mcpEnabled,
      assignedDate,
      accessType,
      creditsAllowance,
      tokenBasedBilling,
      creditsUsed,
    };
  }

  const percentRemaining = Number(pi.percent_remaining);
  const hasPercentRemaining = Number.isFinite(percentRemaining);
  const hasExactRemaining = premiumQuota !== null;

  if (!hasPercentRemaining && !hasExactRemaining) {
    throw new ApiError('API_ERROR', 'Invalid quota data from GitHub API');
  }

  const remaining = hasExactRemaining
    ? Math.max(0, premiumQuota.remaining)
    : (entitlement > 0
        ? Math.max(0, Math.round((entitlement * percentRemaining) / 100))
        : 0);
  const used = entitlement > 0 ? Math.max(0, entitlement - remaining) : 0;
  const usedPct = entitlement > 0
    ? Math.min(100, Math.max(0, Math.round(((used / entitlement) * 100) * 10) / 10))
    : 0;

  return {
    used,
    remaining,
    quota: entitlement,
    usedPct,
    unlimited: !!pi.unlimited,
    noData: false,
    overageEnabled: !!pi.overage_permitted,
    overageUsed,
    plan,
    isManagedPlan: managedPlan,
    resetDate,
    chatQuota,
    completionsQuota,
    premiumQuota,
    chatEnabled,
    mcpEnabled,
    assignedDate,
    accessType,
    creditsAllowance,
    tokenBasedBilling,
    creditsUsed,
  };
}

/** The plan name is ambiguous for Free and Student accounts, so check the SKU first. */
function resolvePlanLabel(data: Record<string, unknown>): string {
  if (data.access_type_sku === 'free_limited_copilot') { return 'Free'; }
  if (data.access_type_sku === 'free_educational_quota') { return 'Student'; }
  const raw = data.copilot_plan as string | undefined;
  return PLAN_LABELS[raw ?? ''] ?? raw ?? 'Unknown';
}

/**
 * Under AI Credits billing, `premium_interactions` counts credits, not requests.
 * Business and Enterprise seats can draw from a shared pool: those report
 * `unlimited: true` with no personal allowance, which is returned here as 0.
 */
function parseCreditsAllowance(pi: Record<string, unknown> | undefined): number | undefined {
  if (!pi) { return undefined; }
  if (pi.unlimited === true) { return 0; }
  const entitlement = toNumber(pi.entitlement);
  return entitlement !== null && entitlement > 0 ? entitlement : undefined;
}

function parseCreditsUsed(pi: Record<string, unknown> | undefined): number | undefined {
  if (!pi) { return undefined; }
  const reported = toNumber(pi.credits_used);
  const entitlement = toNumber(pi.entitlement) ?? 0;

  if (pi.unlimited === true || entitlement <= 0) {
    return reported !== null && reported >= 0 ? reported : undefined;
  }

  const percentRemaining = toNumber(pi.percent_remaining);
  const remaining = toNumber(pi.quota_remaining)
    ?? toNumber(pi.remaining)
    ?? (percentRemaining !== null ? (entitlement * percentRemaining) / 100 : null);
  if (remaining === null) {
    return reported !== null && reported >= 0 ? reported : undefined;
  }

  // `credits_used` can stay at 0 on accounts with a personal allowance, so derive the total too.
  const derived = Math.max(0, entitlement - Math.max(0, remaining)) + Math.max(0, toNumber(pi.overage_count) ?? 0);
  return Math.max(derived, reported ?? 0);
}

function parseResetDate(data: Record<string, unknown>): Date {
  const raw = data.quota_reset_date_utc ?? data.quota_reset_date ?? data.limited_user_reset_date;
  return typeof raw === 'string' && raw ? parseDateOrFallback(raw) : getNextMonthReset();
}

/** GitHub sends some counts as strings. Returns null for anything that is not a finite number. */
function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') { return null; }
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function parseQuotaSnapshot(id: string, raw: Record<string, unknown> | undefined): QuotaSnapshot | null {
  if (!raw) { return null; }
  const percentRemaining = Number(raw.percent_remaining);
  const entitlement = toNumber(raw.entitlement) ?? 0;
  const rawRemaining = toNumber(raw.remaining) ?? toNumber(raw.quota_remaining);
  const remaining = rawRemaining !== null
    ? rawRemaining
    : (Number.isFinite(percentRemaining) && entitlement > 0
        ? Math.max(0, Math.round((entitlement * percentRemaining) / 100))
        : 0);

  return {
    id,
    unlimited: !!raw.unlimited,
    percentRemaining: Number.isFinite(percentRemaining) ? percentRemaining : 0,
    remaining,
    entitlement,
    overageCount: toNumber(raw.overage_count) ?? 0,
    overagePermitted: !!raw.overage_permitted,
  };
}

function parseDateOrFallbackNull(raw: string): Date | null {
  const d = new Date(raw);
  return isNaN(d.getTime()) ? null : d;
}

function getNextMonthReset(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

function parseDateOrFallback(raw: string): Date {
  const d = new Date(raw);
  return isNaN(d.getTime()) ? getNextMonthReset() : d;
}

const BILLING_BASE_URL = 'https://api.github.com/users';
const LOGIN_PATTERN = /^[a-zA-Z0-9-]+$/;

/**
 * Fetch per-model billing usage for the current billing period.
 */
export async function fetchBillingUsage(token: string, login: string): Promise<BillingData> {
  if (!LOGIN_PATTERN.test(login)) {
    throw new ApiError('API_ERROR', 'Invalid login for billing endpoint');
  }

  const now = new Date();
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;
  const url = `${BILLING_BASE_URL}/${login}/settings/billing/premium_request/usage?year=${year}&month=${month}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetch(url, {
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'User-Agent': 'copilot-usage-insights',
      },
    });
  } catch (e: unknown) {
    clearTimeout(timeout);
    const isTimeout = e instanceof Error && e.name === 'AbortError';
    throw new ApiError(
      isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
      isTimeout ? 'Billing request timed out' : 'Billing network error',
    );
  }
  clearTimeout(timeout);

  if (res.status === 401) { throw new ApiError('AUTH', 'Billing: Not signed in (401)'); }
  if (res.status === 403) { throw new ApiError('FORBIDDEN', 'Billing: Forbidden (403) — user scope may be required'); }
  if (res.status === 429) { throw new ApiError('RATE_LIMIT', 'Billing: Rate limited'); }
  if (!res.ok) {
    throw new ApiError(
      res.status >= 500 ? 'SERVER_ERROR' : 'API_ERROR',
      `Billing API error: ${res.status}`,
    );
  }

  let data: Record<string, unknown>;
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    throw new ApiError('API_ERROR', 'Invalid JSON from billing API');
  }

  const timePeriod = data.timePeriod as Record<string, unknown> | undefined;
  const user = (data.user as string) ?? login;
  const rawItems = data.usageItems as Array<Record<string, unknown>> | undefined;

  const items: BillingUsageItem[] = (rawItems ?? [])
    .map(item => ({
      model: (item.model as string) ?? 'Unknown',
      pricePerUnit: Number(item.pricePerUnit) || 0,
      grossQuantity: Number(item.grossQuantity) || 0,
      grossAmount: Number(item.grossAmount) || 0,
      discountQuantity: Number(item.discountQuantity) || 0,
      discountAmount: Number(item.discountAmount) || 0,
      netQuantity: Number(item.netQuantity) || 0,
      netAmount: Number(item.netAmount) || 0,
    }))
    .filter(item => item.grossQuantity > 0);

  const totalGross = items.reduce((sum, i) => sum + i.grossAmount, 0);
  const totalNet = items.reduce((sum, i) => sum + i.netAmount, 0);

  return {
    year: Number(timePeriod?.year) || year,
    month: Number(timePeriod?.month) || month,
    user,
    items,
    totalGross,
    totalNet,
  };
}