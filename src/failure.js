// Failure feedback helpers shared by runtime hooks. Kept dependency-free so the
// notice format can be unit-tested without a Host.

/** Explicit retry cap for Host-interrupted runs (no silent retry loop). */
export const FAILURE_RETRY_LIMIT = 3

export function hasCurrentReport(member) {
  if (!member) return false
  const report = Number(member.report) || 0
  const briefNo = Number(member.briefNo) || 0
  return report > 0 && report >= briefNo
}

/** Describe whatever partial artifacts the board knows about for this member. */
export function partialArtifacts(member) {
  const checkout = member?.checkout
  if (checkout?.path) {
    return `worktree ${checkout.path} (branch ${checkout.branch ?? 'unknown'}, base ${checkout.baseCommit ?? 'unknown'})`
  }
  if (member?.cwd) return `cwd ${member.cwd} (no worktree checkout recorded)`
  return 'none recorded (no worktree checkout or cwd on the board)'
}

export function errorText(error) {
  if (error === undefined || error === null || error === '') return ''
  if (typeof error === 'string') return error.replace(/\s+/g, ' ').trim().slice(0, 400)
  const code = error.code ? String(error.code) + ' ' : ''
  const message = error.message ? String(error.message) : JSON.stringify(error)
  return (code + message).replace(/\s+/g, ' ').trim().slice(0, 400)
}

/** Terminal failure notice: stage, error, attempts, and whether partial artifacts exist. */
export function failureNotice(member, { stage = 'run', error, stopReason, attempts, limit = FAILURE_RETRY_LIMIT } = {}) {
  const parts = []
  if (stopReason) parts.push(String(stopReason))
  const detail = errorText(error)
  if (detail) parts.push('error: ' + detail)
  const reason = parts.join(': ') || 'unknown error'
  const attemptText = attempts ? ` after ${attempts}/${limit} attempts` : ''
  return `@${member.name} failed${attemptText} at ${stage}: ${reason}; partial artifacts: ${partialArtifacts(member)}.`
}

/** Per-attempt notice for a Host-interrupted run (announced every time, not only once). */
export function interruptNotice(member, { stopReason, attempts, limit = FAILURE_RETRY_LIMIT, error } = {}) {
  const detail = errorText(error)
  const errorPart = detail ? `; error: ${detail}` : ''
  return `@${member.name} interrupted by the Host (${stopReason}); attempt ${attempts}/${limit}${errorPart}; partial artifacts: ${partialArtifacts(member)}.`
}

/** Notice when a worker/auditor ends its turn without a report for the current brief. */
export function missingReportNotice(member) {
  const brief = member?.briefNo ? `brief #${member.briefNo}` : 'its brief'
  const last = member?.report ? `#${member.report}` : 'none'
  return `@${member.name} finished a run without submitting a report for ${brief} (stage: report-missing; last report: ${last}; partial artifacts: ${partialArtifacts(member)}). Inspect the board, then re-prompt, revise, or retire this member.`
}
