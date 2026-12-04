// One usage line per AI call, shared by the Board ("board_usage") and Darla's
// owner email work ("owner_email_ai_usage"). Only numbers and identifiers the
// Gateway reports are kept: no prompt, no answer, no email text, no address.

// A missing or malformed number stays unknown (null), never zero.
export const usageNumber = value => (typeof value === 'number' || (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value))) && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null

// Model and provider names are short slugs; anything else is dropped so a
// malformed response cannot put free text in the log.
const slug = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(value) ? value : null

// `event` is a generateText result or an onFinish event: both carry usage,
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

// The model that actually answered, when the Gateway says so. With backup
// models set, the Gateway's routing record lists each model it tried; the one
// marked successful answered. Otherwise the response's own model id is used.
// Null means the result did not say, not that the requested model answered.
export function answeredModel(result = {}) {
  const routing = result.providerMetadata?.gateway?.routing || {}
  const attempts = Array.isArray(routing.modelAttempts) ? routing.modelAttempts : []
  const won = attempts.find(attempt => attempt?.success === true)
  return slug(won?.modelId) || slug(won?.canonicalSlug) || slug(result.response?.modelId) || null
}

export function aiUsageRecord({ event, feature, requestedModel }, result = {}, time = Date.now()) {
  const usage = result.totalUsage || result.usage || {}
  const model = answeredModel(result)
  const requested = slug(requestedModel)
  const { generationId, ...fields } = gatewayUsageFields(result)
  return {
    event, at: new Date(time).toISOString(),
    feature,
    requestedModel: requested,
    answeredModel: model,
    // True only when the Gateway named a different model than the one asked for.
    backupModelAnswered: model && requested ? model !== requested : null,
    provider: slug(result.providerMetadata?.gateway?.routing?.finalProvider),
    generationId,
    steps: Array.isArray(result.steps) ? result.steps.length : null,
    ...fields,
    cacheWriteTokens: usageNumber(usage.inputTokenDetails?.cacheWriteTokens),
  }
}
