// The runtime and both panels read the same persisted outbox. Pausing changes
// scheduling eligibility, not which records a member has yet to receive.
/**
 * A post that wakes the read-only narrator: a milestone (brief/report/review), a
 * retirement notice, or an explicit mention of its name. Shared by the batch
 * consumption below and by the runtime's paused-member wake rule, so the two
 * never disagree about what counts as a trigger.
 */
function narratorTrigger(post, name) {
  return ['brief', 'report', 'review'].includes(post.kind)
    || (post.kind === 'notice' && (post.fact?.type === 'retire' || /^Retired @/.test(post.text)))
    || (Array.isArray(post.to) && post.to.includes(name))
}

function pendingForMember(board, member) {
  if (!member || member.state === 'killed' || member.role === 'monitor') return []
  const posts = board?.posts ?? []
  const cursor = member.cursor ?? 0
  if (!posts.length || posts.at(-1).no <= cursor) return []

  // Seek by post number so sparse snapshots work too.
  let first = 0
  let end = posts.length
  while (first < end) {
    const middle = Math.floor((first + end) / 2)
    if (posts[middle].no <= cursor) first = middle + 1
    else end = middle
  }
  // 解读助理按「触发帖」批量消费：cursor 之后直到最后一个触发帖的全部帖子（含中间普通帖），
  // 一轮 turn 讲完一整段；没有触发帖时即使有普通 post/monitor 也不唤醒（不为闲聊付一次推理）。
  // 触发帖：brief / report / review、退休通知，或显式 @assistant 的帖子。
  if (member.role === 'narrator') {
    let last = -1
    for (let index = first; index < posts.length; index++) {
      if (narratorTrigger(posts[index], member.name)) last = index
    }
    if (last < 0) return []
    return posts.slice(first, last + 1)
  }
  const pending = []
  for (let index = first; index < posts.length; index++) {
    const post = posts[index]
    if (post.kind !== 'goal' && post.to?.includes(member.name)) pending.push(post)
  }
  // A new verifier starts only on a real report or an explicit mention.
  if (member.role === 'verifier' && !member.started && pending.every(post => post.kind === 'brief')) return []
  return pending
}

function canResume(board, member, pending) {
  if (board.phase !== 'active' || !['worker', 'verifier', 'auditor', 'narrator'].includes(member.role)) return false
  // A CLI delivery is one-shot. A new public instruction starts a new run.
  if (member.route?.executor && member.route.executor !== 'dsh') return false
  if (member.state === 'paused') return true
  return member.state === 'waiting' && pending.length > 0
}

// Optimistic precondition for a retry. These are the facts visible when the
// user clicked. A newer assignment, decision or delivery needs a fresh intent.
function recoveryTicket(member, pending) {
  return {
    cursor: member.cursor ?? 0,
    briefNo: member.briefNo ?? 0,
    reportNo: member.report ?? 0,
    verdict: member.verdict ?? 'pending',
    through: pending.at(-1)?.no ?? 0,
  }
}

export { canResume, narratorTrigger, pendingForMember, recoveryTicket }
