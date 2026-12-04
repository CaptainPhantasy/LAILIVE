import { gatewayUsageFields } from './ai-usage.js'

export const BOARD_TIMEZONE = 'America/Indianapolis'
export const BOARD_DEEPSEEK_MODEL = 'deepseek/deepseek-v4.1-flash-1017'
export const BOARD_OUTPUT_LIMIT = 3000

const businessClock = new Intl.DateTimeFormat('en-US', {
  timeZone: BOARD_TIMEZONE, weekday: 'short', hour: 'numeric', hourCycle: 'h23',
})

export function isBoardBusinessHours(time = Date.now()) {
  const parts = Object.fromEntries(businessClock.formatToParts(new Date(time)).map(p => [p.type, p.value]))
  return ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(parts.weekday) && Number(parts.hour) >= 8 && Number(parts.hour) < 17
}

export function boardPolicy(env = process.env, time = Date.now()) {
  const businessHours = isBoardBusinessHours(time)
  return {
    businessHours,
    repeatSessions: businessHours && env.BOARD_REPEAT_SESSIONS === 'true',
    timezone: BOARD_TIMEZONE,
    hours: 'Monday–Friday, 8am–5pm Eastern',
    model: env.BOARD_MODEL || BOARD_DEEPSEEK_MODEL,
    fallbackModels: [],
  }
}

export function boardGenerationOptions(policy) {
  const deepseekRoute = policy.model.startsWith('deepseek/')
  return {
    model: policy.model,
    maxOutputTokens: BOARD_OUTPUT_LIMIT,
    // Keep one provider for reusable prompt prefixes; never silently fall back
    // to the more expensive after-hours models during the DeepSeek window.
    providerOptions: { gateway: {
      caching: 'auto',
      ...(deepseekRoute ? { only: ['deepseek'] } : { models: policy.fallbackModels }),
    } },
    ...(deepseekRoute ? { reasoning: 'none' } : {}),
  }
}

// Only provider-reported charges count as measured cost. Missing usage must
// remain unknown, never zero. No decision text, email, IP, or name is logged.
// The fields are read by the helper Darla's email usage line shares.
export function boardUsageRecord(event = {}, policy, time = Date.now()) {
  const { generationId, inputTokens, outputTokens, cacheReadTokens, reasoningTokens, finishReason, costUsd, costBasis } = gatewayUsageFields(event)
  return {
    event: 'board_usage', at: new Date(time).toISOString(),
    requestedModel: policy.model,
    generationId,
    businessHours: policy.businessHours,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    reasoningTokens,
    finishReason,
    costUsd,
    costBasis,
    withinPennyTarget: costUsd === null ? null : costUsd <= 0.01,
  }
}
