import * as vscode from 'vscode';

import type { BillingData, BillingView, CreditsAggregate, ExtensionConfig, TopSessionSummary, UsageData } from '../core/models';

const PREMIUM_REQUEST_UNIT_PRICE = 0.04;

export class StatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;

  constructor() {
    this.item = vscode.window.createStatusBarItem(
      'copilotUsageInsights.statusBar',
      vscode.StatusBarAlignment.Right,
      100.099999, // adjacent to the Copilot icon (priority 100.1)
    );
    this.item.name = 'Copilot Usage Insights';
    this.item.show();
  }

  dispose(): void {
    this.item.dispose();
  }

  showSignIn(): void {
    this.item.text = '$(copilot) Sign in';
    this.item.command = 'copilotUsageInsights.signIn';
    this.item.tooltip = 'Click to sign in or authorize GitHub access in VS Code';
    this.item.color = undefined;
    this.item.backgroundColor = undefined;
  }

  showLoading(): void {
    this.item.text = '$(sync~spin)';
    this.item.tooltip = 'Loading Copilot usage…';
    this.item.command = 'copilotUsageInsights.openDetails';
    this.item.color = undefined;
    this.item.backgroundColor = undefined;
  }

  showError(message: string): void {
    this.item.text = '$(error)';
    this.item.tooltip = `Copilot Usage: ${message}`;
    this.item.command = 'copilotUsageInsights.openDetails';
    this.item.color = new vscode.ThemeColor('editorError.foreground');
    this.item.backgroundColor = undefined;
  }

  showOffline(): void {
    this.item.text = '$(alert)';
    this.item.tooltip = 'Copilot Usage: Offline';
    this.item.command = 'copilotUsageInsights.openDetails';
    this.item.color = undefined;
    this.item.backgroundColor = undefined;
  }

  showData(
    data: UsageData,
    config: ExtensionConfig,
    lastUpdatedAt: Date | null,
    isOffline = false,
    isRateLimited = false,
    billing: BillingData | null = null,
    activeBillingView: BillingView = 'premium-requests',
    credits: CreditsAggregate | null = null,
    isCreditsPreview = false,
    planName?: string,
    topSessions?: TopSessionSummary[],
  ): void {
    if (activeBillingView === 'ai-credits') {
      this.showCreditsData(config, lastUpdatedAt, isOffline, isRateLimited, credits, isCreditsPreview, planName, topSessions);
      return;
    }

    const isStale = isOffline;
    const staleIcon = isStale ? ' $(warning)' : '';

    if (data.noData) {
      this.item.text = `\u2014${staleIcon}`;
      this.item.tooltip = this.buildTooltip(data, config, lastUpdatedAt, isRateLimited, isStale, billing);
      this.item.command = 'copilotUsageInsights.openDetails';
      this.item.color = undefined;
      this.item.backgroundColor = undefined;
      return;
    }

    if (data.unlimited) {
      this.item.text = `\u221e${staleIcon}`;
      this.item.tooltip = this.buildTooltip(data, config, lastUpdatedAt, isRateLimited, isStale, billing);
      this.item.command = 'copilotUsageInsights.openDetails';
      this.item.color = undefined;
      this.item.backgroundColor = undefined;
      return;
    }

    const pct = computeDisplayPct(data);
    let color: vscode.ThemeColor | undefined;
    if (config.thresholdEnabled) {
      if (pct >= config.thresholdCritical) {
        color = new vscode.ThemeColor('editorError.foreground');
      } else if (pct >= config.thresholdWarning) {
        color = new vscode.ThemeColor('editorWarning.foreground');
      }
    }

    let text = renderStatusBarText(data, pct, config, billing);
    // Cost suffix: append billed/net cost when showCostInStatusBar is enabled
    if (config.showCostInStatusBar && config.statusBarTextMode !== 'billedOnly') {
      const billedCost = getDisplayedBilledCost(data, billing);
      if (billedCost !== null) {
        text += ` \u00b7 $${billedCost.toFixed(2)}`;
      }
    }

    this.item.text = `${text}${staleIcon}`;
    this.item.tooltip = this.buildTooltip(data, config, lastUpdatedAt, isRateLimited, isStale, billing);
    this.item.command = 'copilotUsageInsights.openDetails';
    this.item.color = color;
    this.item.backgroundColor = undefined;
  }

  private showCreditsData(
    config: ExtensionConfig,
    lastUpdatedAt: Date | null,
    isOffline: boolean,
    isRateLimited: boolean,
    credits: CreditsAggregate | null,
    isCreditsPreview: boolean,
    planName?: string,
    topSessions?: TopSessionSummary[],
  ): void {
    const staleIcon = isOffline ? ' $(warning)' : '';
    const previewSuffix = isCreditsPreview ? ' (preview)' : '';
    this.item.text = `${renderCreditsStatusBarText(credits, config)}${previewSuffix}${staleIcon}`;
    this.item.tooltip = this.buildCreditsTooltip(credits, lastUpdatedAt, isRateLimited, isOffline, isCreditsPreview, planName, topSessions);
    this.item.command = 'copilotUsageInsights.openDetails';

    let color: vscode.ThemeColor | undefined;
    if (config.thresholdEnabled && credits && credits.creditsAllowance > 0) {
      const pct = Math.round((credits.creditsUsed / credits.creditsAllowance) * 100);
      if (pct >= config.thresholdCritical) {
        color = new vscode.ThemeColor('editorError.foreground');
      } else if (pct >= config.thresholdWarning) {
        color = new vscode.ThemeColor('editorWarning.foreground');
      }
    }
    this.item.color = color;
    this.item.backgroundColor = undefined;
  }

  private buildCreditsTooltip(
    credits: CreditsAggregate | null,
    lastUpdatedAt: Date | null,
    isRateLimited: boolean,
    isStale: boolean,
    isCreditsPreview: boolean,
    planName?: string,
    topSessions?: TopSessionSummary[],
  ): vscode.MarkdownString {
    const md = new vscode.MarkdownString('', true);
    md.isTrusted = { enabledCommands: ['copilotUsageInsights.refresh', 'copilotUsageInsights.openDetails'] };
    md.supportHtml = true;

    // Header
    md.appendMarkdown('$(copilot) · **AI Credits**');
    if (planName) { md.appendMarkdown(` · ${escapeMarkdown(planName)}`); }
    if (isCreditsPreview) { md.appendMarkdown(' · preview'); }
    md.appendMarkdown('\n\n');

    if (!credits) {
      md.appendMarkdown('Credits data is not available yet.\n\n');
    } else {
      const now = Date.now();
      const cycleStartMs = new Date(credits.cycleStart).getTime();
      const cycleEndMs = new Date(credits.cycleEnd).getTime();
      const daysElapsed = Math.max(1, Math.ceil((now - cycleStartMs) / 86_400_000));
      const daysLeft = Math.max(0, Math.ceil((cycleEndMs - now) / 86_400_000));
      const pct = credits.creditsAllowance > 0
        ? Math.round((credits.creditsUsed / credits.creditsAllowance) * 100)
        : 0;

      // Status chip
      if (credits.creditsAllowance > 0) {
        if (credits.creditsUsed > credits.creditsAllowance) {
          md.appendMarkdown('<span style="color:#f85149;">$(error) Over budget</span>\n\n');
        } else if (pct >= 80) {
          md.appendMarkdown('<span style="color:#d29922;">$(warning) Approaching limit</span>\n\n');
        } else {
          md.appendMarkdown('<span style="color:#3fb950;">$(check) On track</span>\n\n');
        }
      }

      // Cycle
      md.appendMarkdown(`**${formatCycle(credits.cycleStart, credits.cycleEnd)}**\n\n`);

      // Visual progress bar (12 segments)
      if (credits.creditsAllowance > 0) {
        const barWidth = 12;
        const barPct = Math.min(100, pct);
        const filled = barPct > 0 ? Math.max(1, Math.round((barPct / 100) * barWidth)) : 0;
        const empty = Math.max(0, barWidth - filled);
        const barColor = credits.creditsUsed > credits.creditsAllowance ? '#f85149' : pct >= 80 ? '#d29922' : '#3794ff';
        md.appendMarkdown(
          `<span style="color:${barColor};">${'▰'.repeat(filled)}</span>`
          + `<span style="color:#585858;">${'▱'.repeat(empty)}</span>`
          + '\n\n',
        );
      }

      // Headline value
      if (credits.creditsAllowance > 0) {
        md.appendMarkdown(`**${formatCredits(credits.creditsUsed)} / ${formatCredits(credits.creditsAllowance)} AIC** used (**${pct}%**)\n\n`);
      } else {
        md.appendMarkdown(`**${formatCredits(credits.creditsUsed)} AIC** used · no personal allowance reported\n\n`);
      }

      // Cost + source
      md.appendMarkdown(`$${credits.dollarsSpent.toFixed(2)} of credits`);
      md.appendMarkdown(credits.source === 'local-estimate' ? ' · local estimate' : ' · official from GitHub');
      md.appendMarkdown('\n\n');

      // Pace / projection line
      if (credits.creditsAllowance > 0) {
        const avgPerDay = credits.creditsUsed / daysElapsed;
        const projected = avgPerDay * (daysElapsed + daysLeft);
        let paceLine = `$(dashboard) ~**${formatCredits(avgPerDay)} AIC/day** · ${daysLeft}d left · projected **${formatCredits(projected)} AIC**`;
        if (projected > credits.creditsAllowance) {
          const overageCredits = projected - credits.creditsAllowance;
          const overageDollars = (overageCredits * 0.01).toFixed(2);
          paceLine += ` · <span style="color:#f85149;">**+$${overageDollars}** over</span>`;
        }
        md.appendMarkdown(paceLine + '\n\n');
      }

      // By model (top 3)
      const topModels = credits.byModel.slice(0, 3);
      if (topModels.length > 0) {
        md.appendMarkdown('By model:\n');
        for (const model of topModels) {
          const modelPct = credits.creditsUsed > 0
            ? Math.round((model.credits / credits.creditsUsed) * 100)
            : 0;
          md.appendMarkdown(`- ${escapeMarkdown(model.displayName)}: ${formatCredits(model.credits)} AIC (${modelPct}%)\n`);
        }
        md.appendMarkdown('\n');
      }

      // Top sessions (conditional)
      if (topSessions && topSessions.length > 0) {
        md.appendMarkdown('Top sessions:\n');
        for (const s of topSessions.slice(0, 3)) {
          const relTime = formatRelativeTime(s.lastTurnAt);
          md.appendMarkdown(`- ${relTime} · ${escapeMarkdown(s.workspaceShort)} · ${formatCredits(s.estimatedCredits)} AIC\n`);
        }
        md.appendMarkdown('\n');
      }

      // Cache efficiency hint (conditional)
      const totalTokens = credits.byModel.reduce((sum, m) => sum + (m.inputTokens ?? 0) + (m.outputTokens ?? 0) + (m.cachedTokens ?? 0), 0);
      const cachedTokens = credits.byModel.reduce((sum, m) => sum + (m.cachedTokens ?? 0), 0);
      if (totalTokens >= 10_000 && cachedTokens / totalTokens >= 0.30) {
        const cachePct = Math.round((cachedTokens / totalTokens) * 100);
        md.appendMarkdown(`$(check) **${cachePct}%** of tokens were cached\n\n`);
      }
    }

    md.appendMarkdown('---\n\n');
    if (lastUpdatedAt) {
      md.appendMarkdown(`$(clock) ${formatTimestamp(lastUpdatedAt)}`);
    }
    md.appendMarkdown(
      ` &nbsp; [$(refresh) Refresh](command:copilotUsageInsights.refresh "Refresh usage data")`
      + ` &nbsp; [$(open-preview) Dashboard](command:copilotUsageInsights.openDetails "Open detail panel")`,
    );

    if (isRateLimited) {
      md.appendMarkdown('\n\n$(alert) Rate limited · data may be stale');
    }
    if (isStale) {
      md.appendMarkdown('\n\n$(alert) Offline · data may be stale');
    }

    return md;
  }

  private buildTooltip(
    data: UsageData,
    config: ExtensionConfig,
    lastUpdatedAt: Date | null,
    isRateLimited: boolean,
    isStale: boolean,
    billing: BillingData | null = null,
  ): vscode.MarkdownString {
    const md = new vscode.MarkdownString('', true);
    md.isTrusted = { enabledCommands: ['copilotUsageInsights.refresh', 'copilotUsageInsights.openDetails'] };
    md.supportHtml = true;

    md.appendMarkdown(`$(copilot) · **Copilot Usage** · ${escapeMarkdown(data.plan)}\n\n`);

    const chatStr = data.chatQuota
      ? (data.chatQuota.unlimited ? 'Unlimited' : `${formatQuantity(data.chatQuota.remaining)} left`)
      : '—';
    const compStr = data.completionsQuota
      ? (data.completionsQuota.unlimited ? 'Unlimited' : `${formatQuantity(data.completionsQuota.remaining)} left`)
      : '—';

    if (!data.unlimited && !data.noData) {
      const pct = computeDisplayPct(data);
      const remaining = data.remaining;
      const now = new Date();
      const daysLeft = Math.max(0, Math.ceil((data.resetDate.getTime() - now.getTime()) / 86_400_000));
      const resetStr = data.resetDate.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      const pace = daysLeft > 0 ? Math.floor(remaining / daysLeft) : 0;
      const pctLabel = formatPercent(pct);

      const barWidth = 12;
      const barPct = Math.min(100, pct);
      const filled = barPct > 0 ? Math.max(1, Math.round((barPct / 100) * barWidth)) : 0;
      const empty = Math.max(0, barWidth - filled);
      const barColor = pct >= config.thresholdCritical ? '#f85149' : pct >= config.thresholdWarning ? '#d29922' : '#3794ff';
      md.appendMarkdown(
        `<span style="color:${barColor};">${'▰'.repeat(filled)}</span>`
        + `<span style="color:#585858;">${'▱'.repeat(empty)}</span>`
        + `\n\n`,
      );

      md.appendMarkdown(
        `$(star-empty) **${formatQuantity(data.used)} / ${formatQuantity(data.quota)}** used (**${pctLabel}%**) · **${formatQuantity(remaining)}** remaining\n\n`,
      );
      md.appendMarkdown(`$(comment-discussion) Chat: **${chatStr}** · $(code) Completions: **${compStr}**\n\n`);

      if (!data.isManagedPlan && data.overageEnabled && data.overageUsed > 0) {
        md.appendMarkdown(`$(warning) **${formatQuantity(data.overageUsed)}** over included quota\n\n`);
      }

      if (daysLeft > 0) {
        md.appendMarkdown(`$(dashboard) ~**${formatQuantity(pace)}/day** budget · resets **${resetStr}** (${daysLeft}d left)\n\n`);
      } else {
        md.appendMarkdown(`$(calendar) Resets **${resetStr}**\n\n`);
      }

      const billedCost = getDisplayedBilledCost(data, billing);
      if (data.isManagedPlan && billedCost !== null) {
        md.appendMarkdown(`$(tag) Estimated billed overage **+$${billedCost.toFixed(2)}**\n\n`);
      } else if (config.showBillingDetails && billing) {
        md.appendMarkdown(`$(tag) Value **$${billing.totalGross.toFixed(2)}** · billed **+$${billing.totalNet.toFixed(2)}**\n\n`);
      }
    } else if (data.unlimited) {
      md.appendMarkdown('$(star-empty) Premium requests: **Unlimited**\n\n');
      md.appendMarkdown(`$(comment-discussion) Chat: **${chatStr}** · $(code) Completions: **${compStr}**\n\n`);
    } else {
      md.appendMarkdown('$(star-empty) Premium requests: —\n\n');
      md.appendMarkdown(`$(comment-discussion) Chat: **${chatStr}** · $(code) Completions: **${compStr}**\n\n`);
    }

    md.appendMarkdown('---\n\n');
    if (lastUpdatedAt) {
      md.appendMarkdown(`$(clock) ${formatTimestamp(lastUpdatedAt)}`);
    }
    md.appendMarkdown(
      ` &nbsp; [$(refresh) Refresh](command:copilotUsageInsights.refresh "Refresh usage data")`
      + ` &nbsp; [$(open-preview) Dashboard](command:copilotUsageInsights.openDetails "Open detail panel")`,
    );

    if (isRateLimited) {
      md.appendMarkdown('\n\n$(alert) Rate limited · data may be stale');
    }
    if (isStale) {
      md.appendMarkdown('\n\n$(alert) Offline · data may be stale');
    }

    return md;
  }
}

export function computeDisplayPct(data: UsageData): number {
  if (data.isManagedPlan) {
    return data.usedPct;
  }
  if (data.overageEnabled && data.overageUsed > 0 && data.quota > 0) {
    return Math.round(100 + (data.overageUsed / data.quota) * 100);
  }
  return data.usedPct;
}

export function renderStatusBarText(data: UsageData, pct: number, config: ExtensionConfig, billing: BillingData | null = null): string {
  const w = config.segmentedBarWidth;
  const remaining = data.remaining;
  const billedCost = getDisplayedBilledCost(data, billing);

  // Text part
  let textPart = '';
  switch (config.statusBarTextMode) {
    case 'count':        textPart = `${data.used}/${data.quota}`; break;
    case 'percent':      textPart = `${pct}%`; break;
    case 'countPercent': textPart = `${data.used}/${data.quota} (${pct}%)`; break;
    case 'remaining':    textPart = `${remaining} left`; break;
    case 'billedOnly':   textPart = `+$${(billedCost ?? 0).toFixed(2)}`; break;
    case 'none': default: textPart = ''; break;
  }

  // Graphic part
  let graphicPart = '';
  switch (config.statusBarGraphicMode) {
    case 'segmented':   graphicPart = progressMeter(pct, w, { filled: '■', empty: '□', prefix: '[', suffix: ']' }); break;
    case 'blocks':      graphicPart = progressMeter(pct, w, { filled: '█', empty: '░' }); break;
    case 'thinBlocks':  graphicPart = progressMeter(pct, w, { filled: '▰', empty: '▱' }); break;
    case 'dots':        graphicPart = progressMeter(pct, w, { filled: '•', empty: '·' }); break;
    case 'circles':     graphicPart = progressMeter(pct, w, { filled: '●', empty: '○' }); break;
    case 'braille':     graphicPart = progressMeter(pct, w, { filled: '⣿', empty: '⣀' }); break;
    case 'rectangles':  graphicPart = progressMeter(pct, w, { filled: '▮', empty: '▯' }); break;
    case 'none': default: graphicPart = ''; break;
  }

  // Both none — safety fallback (should be prevented by config validation)
  if (!textPart && !graphicPart) { return `${pct}%`; }

  if (!textPart) { return graphicPart; }
  if (!graphicPart) { return textPart; }

  return config.statusBarTextPosition === 'right'
    ? `${graphicPart} ${textPart}`
    : `${textPart} ${graphicPart}`;
}

export function renderCreditsStatusBarText(credits: CreditsAggregate | null, config: ExtensionConfig): string {
  if (!credits) { return 'Ⓒ —'; }

  switch (config.statusBarCreditsFormat) {
    case 'percent':
      if (credits.creditsAllowance <= 0) {
        return credits.creditsUsed > 0 ? `Ⓒ ${formatCredits(credits.creditsUsed)} AIC` : 'Ⓒ —%';
      }
      return `Ⓒ ${Math.round((credits.creditsUsed / credits.creditsAllowance) * 100)}%`;
    case 'dollars':
      return `Ⓒ $${credits.dollarsSpent.toFixed(2)}`;
    case 'credits':
      return `Ⓒ ${formatCredits(credits.creditsUsed)} AIC`;
    case 'used-over-allowance':
    default:
      if (credits.creditsAllowance <= 0) { return `Ⓒ ${formatCredits(credits.creditsUsed)} AIC`; }
      return `Ⓒ ${formatCredits(credits.creditsUsed)} / ${formatCredits(credits.creditsAllowance)}`;
  }
}

function progressMeter(
  percent: number,
  width: number,
  options: { filled: string; empty: string; prefix?: string; suffix?: string },
): string {
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = clamped > 0 ? Math.max(1, Math.round((clamped / 100) * width)) : 0;
  const body = `${options.filled.repeat(filled)}${options.empty.repeat(Math.max(0, width - filled))}`;
  return `${options.prefix ?? ''}${body}${options.suffix ?? ''}`;
}

function getDisplayedBilledCost(data: UsageData, billing: BillingData | null): number | null {
  if (data.isManagedPlan) {
    return data.overageEnabled ? data.overageUsed * PREMIUM_REQUEST_UNIT_PRICE : 0;
  }

  if (!billing) {
    return null;
  }

  return billing.totalNet;
}

function formatTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  if (sameDay) { return time; }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`;
}

function formatPercent(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function formatQuantity(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function formatCredits(value: number): string {
  if (Number.isInteger(value)) { return String(value); }
  return value.toFixed(value < 10 ? 2 : 1).replace(/\.0+$/, '').replace(/(\.\d)0$/, '$1');
}

function formatCycle(startIso: string, endIso: string): string {
  const start = new Date(startIso);
  const end = new Date(new Date(endIso).getTime() - 86_400_000);
  const sameYear = start.getFullYear() === end.getFullYear();
  const startText = start.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const endText = end.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: sameYear ? undefined : 'numeric' });
  return `${startText} - ${endText}`;
}

function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()#!|]/g, '\\$&');
}

function formatRelativeTime(timestampMs: number): string {
  const diffMs = Date.now() - timestampMs;
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 60) { return `${diffMin}m ago`; }
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) { return `${diffHr}h ago`; }
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}