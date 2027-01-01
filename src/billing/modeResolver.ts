import { workspace } from 'vscode';

import type { BillingView, BillingViewSetting, PlanInfo, UsageData } from '../core/models';

const CONFIG_SECTION = 'copilotUsageInsights';
export const JUNE_1_2026_UTC = Date.parse('2026-06-01T00:00:00Z');

export function resolveView(plan: PlanInfo, setting?: BillingViewSetting, nowMs = Date.now()): BillingView {
  const configured = setting ?? workspace
    .getConfiguration(CONFIG_SECTION)
    .get<BillingViewSetting>('billingView', 'auto');

  if (configured === 'premium-requests') { return 'premium-requests'; }
  if (configured === 'ai-credits') { return 'ai-credits'; }

  if (nowMs < JUNE_1_2026_UTC) { return 'premium-requests'; }
  // GitHub says which model applies. Only legacy annual Pro and Pro+ plans still count premium requests.
  if (plan.tokenBasedBilling !== undefined) {
    return plan.tokenBasedBilling ? 'ai-credits' : 'premium-requests';
  }
  return plan.billingCycle === 'annual' ? 'premium-requests' : 'ai-credits';
}

export function isPreviewMode(nowMs = Date.now()): boolean {
  return nowMs < JUNE_1_2026_UTC;
}

export function planInfoFromUsage(data: UsageData | null): PlanInfo {
  if (!data) {
    return { type: 'unknown', billingCycle: 'unknown', creditsAllowance: 0 };
  }

  const type = planTypeFromLabel(data.plan);
  return {
    type,
    billingCycle: billingCycleFromAccessType(data.accessType),
    creditsAllowance: data.creditsAllowance ?? creditsAllowanceForPlan(type),
    tokenBasedBilling: data.tokenBasedBilling,
  };
}

/**
 * Published monthly allowances, used only when the API does not report one.
 * Individual plans include the flex allotment, which GitHub can change.
 * Free and Student amounts are not published, so they return 0 (unknown).
 * https://docs.github.com/en/copilot/concepts/billing-and-usage/individuals/billing
 */
export function creditsAllowanceForPlan(type: PlanInfo['type']): number {
  switch (type) {
    case 'pro': return 1500;
    case 'pro-plus': return 7000;
    case 'max': return 20000;
    case 'business': return 1900;
    case 'enterprise': return 3900;
    case 'free': case 'student': case 'unknown': default: return 0;
  }
}

function planTypeFromLabel(plan: string): PlanInfo['type'] {
  const normalized = plan.trim().toLowerCase();
  if (normalized === 'free') { return 'free'; }
  if (normalized === 'student') { return 'student'; }
  if (normalized === 'pro') { return 'pro'; }
  if (normalized === 'max') { return 'max'; }
  if (normalized === 'pro+' || normalized === 'pro plus' || normalized === 'individual_pro') { return 'pro-plus'; }
  if (normalized === 'business') { return 'business'; }
  if (normalized === 'enterprise') { return 'enterprise'; }
  return 'unknown';
}

function billingCycleFromAccessType(accessType: string): PlanInfo['billingCycle'] {
  const normalized = accessType.toLowerCase();
  if (normalized.includes('annual') || normalized.includes('yearly') || normalized.includes('year')) {
    return 'annual';
  }
  if (normalized.includes('monthly') || normalized.includes('month')) {
    return 'monthly';
  }
  return 'unknown';
}