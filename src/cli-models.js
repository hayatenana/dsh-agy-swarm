// These are per-invocation overrides. Never turn a missing value into a flag
// or use a DSH model id as a local CLI default.
export const CLI_EFFORTS = Object.freeze({
  codex: Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']),
  grok: Object.freeze(['low', 'medium', 'high', 'xhigh']),
})

export const isCliModelId = id => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/.test(id)

export function cliSelection(executor, value = {}) {
  const model = value.cliModel ?? ''
  const effort = value.cliReasoningEffort ?? ''
  if (typeof model !== 'string' || typeof effort !== 'string') {
    throw new Error('cliModel and cliReasoningEffort must be strings.')
  }
  const cliModel = model.trim(), cliReasoningEffort = effort.trim()
  if (!cliModel && !cliReasoningEffort) return {}
  if (executor !== 'codex' && executor !== 'grok') {
    throw new Error('cliModel and cliReasoningEffort require the codex or grok executor.')
  }
  if (cliModel && (!isCliModelId(cliModel) || (executor === 'grok' && cliModel === 'default'))) {
    throw new Error('Invalid cliModel. Use the exact CLI model id or leave it blank for the local default.')
  }
  if (cliReasoningEffort && !CLI_EFFORTS[executor].includes(cliReasoningEffort)) {
    throw new Error('Invalid cliReasoningEffort for ' + executor + '. Expected ' + CLI_EFFORTS[executor].join(', ') + '.')
  }
  return { ...(cliModel && { cliModel }), ...(cliReasoningEffort && { cliReasoningEffort }) }
}

export function cliRouteLabel(route) {
  return ['CLI: ' + route.executor, route.cliModel, route.cliReasoningEffort].filter(Boolean).join(' · ')
}
