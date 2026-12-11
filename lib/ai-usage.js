import { PLATFORM_VERSION } from './version.js'
// One usage line per AI call, shared by the Board ("board_usage") and Darla's
// owner email work ("owner_email_ai_usage"). Only numbers and identifiers the
// Gateway reports are kept: no prompt, no answer, no email text, no address.

// A missing or malformed number stays unknown (null), never zero.
export const usageNumber = value => (typeof value === 'number' || (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value))) && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null

// Model and provider names are short slugs; anything else is dropped so a
// malformed response cannot put free text in the log.
const slug = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(value) ? value : null

// `event` is a generateText result or an onEnd event: both carry usage,
// finishReason and providerMetadata. Only provider-reported charges count as
// measured cost; a call of several steps is the sum of its steps, and unknown
// if any step did not report one.
export function gatewayUsageFields(event = {}) {
  const usage = event.totalUsage || event.usage || {}
  const gateway = event.providerMetadata?.gateway || {}
  const steps = Array.isArray(event.steps) && event.steps.length > 1 ? event.steps : [event]
  const costs = steps.map(step => usageNumber(step?.providerMetadata?.gateway?.cost))
  const costUsd = costs.some(cost => cost === null) ? null : costs.length === 1 ? costs[0] : Number(costs.reduce((sum, cost) => sum + cost, 0).toFixed(8))
  return {
    generationId: typeof gateway.generationId === 'string' ? gateway.generationId.slice(0, 150) : null,
    inputTokens: usageNumber(usage.inputTokens),
    outputTokens: usageNumber(usage.outputTokens),
    cacheReadTokens: usageNumber(usage.inputTokenDetails?.cacheReadTokens),
    reasoningTokens: usageNumber(usage.outputTokenDetails?.reasoningTokens),
    finishReason: typeof event.finishReason === 'string' ? event.finishReason.slice(0, 40) : null,
    costUsd,
    costBasis: costUsd === null ? 'unavailable' : 'gateway-reported',
  }
}

// The Gateway's routing record lists each model it tried; the one marked
// successful answered. Each is named by `canonicalSlug`, the Gateway's own
// creator/model name, which is what a requested model is written as. A
// provider's id for the same model ("claude-sonnet-4-6") is a different string.
const winningAttempt = result => {
  const attempts = result?.providerMetadata?.gateway?.routing?.modelAttempts
  const index = Array.isArray(attempts) ? attempts.findIndex(attempt => attempt?.success === true) : -1
  return index < 0 ? null : { attempt: attempts[index], failedBefore: attempts.slice(0, index).some(attempt => attempt?.success === false) }
}

// The model that actually answered, only when the Gateway says so. The
// response's own model id is not used: the SDK fills it in with the model
// that was asked for when the Gateway sends none, so it proves nothing.
// Null means the Gateway did not say, not that the requested model answered.
export function answeredModel(result = {}) {
  const won = winningAttempt(result)?.attempt
  return slug(won?.canonicalSlug) || slug(won?.modelId) || null
}

// Whether a backup model answered: false when the winner's canonical name is
// the one asked for, true when it differs and the Gateway lists a failed model
// before it. Anything else (no routing record, a winner named only by a
// provider id, a different name with no failure before it) stays unknown.
export function backupModelAnswered(result = {}, requestedModel) {
  const won = winningAttempt(result)
  const canonical = slug(won?.attempt?.canonicalSlug)
  const requested = slug(requestedModel)
  if (!canonical || !requested) return null
  if (canonical === requested) return false
  return won.failedBefore ? true : null
}

export function aiUsageRecord({ event, feature, requestedModel }, result = {}, time = Date.now()) {
  const usage = result.totalUsage || result.usage || {}
  const model = answeredModel(result)
  const requested = slug(requestedModel)
  const { generationId, ...fields } = gatewayUsageFields(result)
  return {
    event, at: new Date(time).toISOString(), version: PLATFORM_VERSION,
    feature,
    requestedModel: requested,
    answeredModel: model,
    backupModelAnswered: backupModelAnswered(result, requested),
    provider: slug(result.providerMetadata?.gateway?.routing?.finalProvider),
    generationId,
    steps: Array.isArray(result.steps) ? result.steps.length : null,
    ...fields,
    cacheWriteTokens: usageNumber(usage.inputTokenDetails?.cacheWriteTokens),
  }
}
