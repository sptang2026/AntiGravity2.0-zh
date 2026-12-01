import { createContextReader, isValidConversationId } from './telemetry-context.mjs';
import { createQuotaFetcher } from './telemetry-quota.mjs';

export function createDesktopTelemetryCollector(options = {}) {
  const fetchQuota = createQuotaFetcher(options.quota);
  const readContext = createContextReader(options.context);

  return {
    async collect({ conversationId, activeModelName } = {}) {
      const id = isValidConversationId(conversationId) ? conversationId : null;
      const [quota, { isGenerating, ...context }] = await Promise.all([
        Promise.resolve().then(() => fetchQuota({ activeModelName })).catch(() => ({
          status: 'unavailable', stale: false, updatedAtMs: null, headlinePct: null, activePoolId: null, pools: [],
        })),
        Promise.resolve().then(() => readContext({ conversationId: id, activeModelName })).catch(() => ({
          status: 'unavailable', usedTokens: null, maxTokens: null, usagePct: null, modelName: '', tokens: null,
          cacheHitRatePct: null, lastActivityMs: null, justCompacted: false,
          compactAdvice: { level: 'none', shouldNotify: false }, isGenerating: false,
        })),
      ]);
      return { version: 1, updatedAtMs: Date.now(), conversationId: id, isGenerating, context, quota };
    },
  };
}
