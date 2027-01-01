import { getPricing } from './pricing';

export function tokensToCredits(
  modelId: string,
  inputTokens: number,
  outputTokens: number,
  cachedTokens: number,
  cacheWriteTokens: number = 0,
): { credits: number; dollars: number } {
  const pricing = getPricing(modelId);
  const promptTokens = Math.max(0, inputTokens) + Math.max(0, cachedTokens) + Math.max(0, cacheWriteTokens);
  const rates = pricing.longContext && promptTokens > pricing.longContext.thresholdTokens
    ? pricing.longContext
    : pricing;
  const cacheWriteRate = rates.cacheWritePerM ?? rates.inputPerM;
  const credits =
    (Math.max(0, inputTokens) / 1_000_000) * rates.inputPerM +
    (Math.max(0, outputTokens) / 1_000_000) * rates.outputPerM +
    (Math.max(0, cachedTokens) / 1_000_000) * rates.cachedPerM +
    (Math.max(0, cacheWriteTokens) / 1_000_000) * cacheWriteRate;

  return {
    credits,
    dollars: credits * 0.01,
  };
}

export function estimateTokensFromChars(charCount: number): number {
  return Math.ceil(Math.max(0, charCount) / 4);
}