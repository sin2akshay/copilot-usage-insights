import * as fs from 'node:fs';
import * as path from 'node:path';

import { ExtensionContext, workspace } from 'vscode';

import type { ModelPricing } from '../core/models';

type PricingOverride = Partial<Pick<ModelPricing, 'displayName' | 'inputPerM' | 'outputPerM' | 'cachedPerM' | 'cacheWritePerM'>>;

interface PricingJson {
  models: Record<string, Omit<ModelPricing, 'modelId'>>;
}

const FALLBACK_MODEL_ID = '_fallback';

/** Canonical key -> bundled model ID, so `claude-opus-5-6` and `Claude Opus 5.6` both match. */
let canonicalIds = new Map<string, string>();

let bundled: Record<string, ModelPricing> = {
  [FALLBACK_MODEL_ID]: {
    modelId: FALLBACK_MODEL_ID,
    displayName: 'Unknown model',
    inputPerM: 200,
    outputPerM: 1000,
    cachedPerM: 20,
  },
};

export function loadPricing(context: ExtensionContext): void {
  const outPath = path.join(context.extensionPath, 'out', 'billing', 'pricing.json');
  const srcPath = path.join(context.extensionPath, 'src', 'billing', 'pricing.json');
  const filePath = fs.existsSync(outPath) ? outPath : srcPath;
  const raw = fs.readFileSync(filePath, 'utf8');
  loadPricingFromJson(JSON.parse(raw) as PricingJson);
}

export function loadPricingFromJson(json: PricingJson): void {
  bundled = Object.fromEntries(
    Object.entries(json.models).map(([modelId, value]) => [modelId, { modelId, ...value }]),
  );
  if (!bundled[FALLBACK_MODEL_ID]) {
    bundled[FALLBACK_MODEL_ID] = {
      modelId: FALLBACK_MODEL_ID,
      displayName: 'Unknown model',
      inputPerM: 200,
      outputPerM: 1000,
      cachedPerM: 20,
    };
  }
  canonicalIds = new Map(
    Object.keys(bundled).filter(id => id !== FALLBACK_MODEL_ID).map(id => [canonicalKey(id), id]),
  );
}

function canonicalKey(modelId: string): string {
  return modelId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-(preview|latest)$/, '')
    .replace(/-20\d{2}-?\d{2}-?\d{2}$/, '')
    .replace(/^-|-$/g, '');
}

/** Find the bundled model for an ID or display name. Returns undefined for unknown models. */
export function findBundledModel(modelId: string): ModelPricing | undefined {
  return bundled[modelId] ?? bundled[canonicalIds.get(canonicalKey(modelId)) ?? ''];
}

export function getPricing(modelId: string): ModelPricing {
  const overrides = workspace
    .getConfiguration('copilotUsageInsights')
    .get<Record<string, PricingOverride>>('pricing.overrides', {});

  const base = findBundledModel(modelId) ?? bundled[FALLBACK_MODEL_ID];
  const override = overrides[modelId] ?? overrides[base.modelId] ?? {};
  // A user override replaces the whole rate card, including the long-context tier.
  const longContext = Object.keys(override).length > 0 ? undefined : base.longContext;
  return { ...base, ...override, longContext, modelId };
}