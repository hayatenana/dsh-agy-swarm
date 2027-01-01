/**
 * Automatic swarm start for Sessions that enabled "swarm on every message".
 *
 * The trigger is DSH's `user/message` record: it is appended when the turn
 * claims queued input, so the text is exactly what the user submitted. Local
 * v2 gates auto start on trigger words (鲸群出动 / 出动鲸群 / 派sub / 派个sub),
 * which are stripped from the objective/title, and on the Session's Whale Pod
 * mode switch (ON required). Ordinary messages never open a board; `/swarm`
 * stays the manual path. The coordinator can still open a round proactively
 * with swarm_assign / swarm_open while mode is ON, or flip mode with
 * `swarm_mode`. Starting reuses `SwarmRuntime.startConfigured`, which keeps
 * `/swarm <task>`, Web start, rule matching, route validation and the
 * coordinator guidance on one path. Since 1.0.0 a matching rule only posts a
 * candidate roster; no worker is created or started until the coordinator
 * calls `swarm_assign`.
 */

import { LIMITS } from './config.js'

/**
 * A round is "live" while a child Session is actually running or the board saw
 * activity within this window. The coordinator's own state cannot be used: it
 * flips to `working` for every turn of the host conversation.
 */
export const LIVE_WINDOW_MS = 120_000

/**
 * Decide whether an existing board still owns the conversation.
 *
 * 0.7.2 及之前只判断 `phase === 'active'`：一轮没有收尾（协调者忘了 swarm_finish、
 * 会话被压缩、用户直接关掉）就会把后面每一条消息都挡掉——「鲸群模式开着却再也没建队」。
 * 现在只有真正还在跑的一轮才拦：有非协调者成员处于 working，或最近 LIVE_WINDOW_MS 内
 * 还有动态。停摆的一轮直接让位给新一轮。
 */
export function boardIsLive(board, now = Date.now(), quietMs = 0, pending = false) {
  if (!board || board.phase !== 'active') return false
  // 还有投递/激活在途（例如正在等并发名额）→ 这一轮没停摆。
  if (pending) return true
  const members = Array.isArray(board.members) ? board.members : []
  // 解读助理在转述不算「这轮还有动态」：只读角色不能让停摆的轮次挡住新一轮。
  if (members.some(member => member.role !== 'coordinator' && member.role !== 'narrator' && member.state === 'working')) return true
  const posts = Array.isArray(board.posts) ? board.posts : []
  const at = Date.parse(posts.at(-1)?.at ?? '')
  const window = Math.max(LIVE_WINDOW_MS, Number(quietMs) || 0)
  return Number.isFinite(at) && now - at < window
}

/** The manual command prefix; an auto start must never consume its own guidance. */
const MANUAL_PREFIX = '/swarm'

/**
 * 触发词：自动开局仅当用户消息包含其中之一。普通消息（即使 mode 开着）不再自动开板；
 * `/swarm <任务>` 手动命令路径保持不变。
 */
export const TRIGGER_WORDS = Object.freeze(['鲸群出动', '出动鲸群', '派sub', '派个sub'])
const TRIGGER_PATTERN = /鲸群出动|出动鲸群|派\s*个?\s*sub/gi

/** Return the matched trigger text ('' when none). Case-insensitive for the ASCII "sub". */
export function matchTrigger(text) {
  const value = String(text ?? '')
  TRIGGER_PATTERN.lastIndex = 0
  const hit = TRIGGER_PATTERN.exec(value)
  return hit ? hit[0] : ''
}

export function hasTrigger(text) {
  return matchTrigger(text) !== ''
}

/** Strip every trigger word plus leading separator punctuation, yielding the real objective. */
export function stripTriggerWords(text) {
  return String(text ?? '')
    .replace(TRIGGER_PATTERN, ' ')
    .replace(/^[\s,，、:：;；\-—–]+/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** * Model-visible text of one recorded user message.
 * @param data - `user/message` event payload.
 * @returns the trimmed text, or '' when the message is not a direct human prompt.
 */
export function objectiveOf(data) {
  if (data?.source?.kind !== 'user') return ''
  const content = Array.isArray(data.content) ? data.content : []
  const parts = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/**
 * Decide whether a recorded message should open a swarm, and open it once.
 *
 * A Session whose selection is on and has no live round starts a board from
 * every direct message text (questions and short confirmations included).
 * Concurrent messages for the same coordinator share one in-flight start; the
 * board itself is the durable "already started" guard, so a restart or a
 * second message never opens a duplicate.
 */
export class SwarmAutoStart {
  constructor({ rt, mode, config, headlessRequest }) {
    this.rt = rt
    this.mode = mode
    this.config = config
    this.headlessRequest = headlessRequest
    this.starts = new Map()
    this.failed = new WeakMap()
  }

  /**
   * Observe one committed `user/message` event.
   * @param agent - live Agent owning the Session that grew.
   * @param data - the event payload.
   * @returns fulfillment after the attempted start; never rejects.
   */
  maybeStart(agent, data) {
    if (!agent || this.rt.closed) return
    if (this.rt.ctx.agents.get(agent.id) !== agent) return
    if (agent.session?.header?.origin === 'subagent') return
    const text = objectiveOf(data)
    if (!text) return
    this.failed.delete(agent)
    // 上游 1.1.1：headless CLI 请求走同一入口，按服务端记录的文本精确匹配，绕过触发词/模式门控。
    const manual = text === this.headlessRequest?.text
    let objective
    if (manual) {
      objective = this.headlessRequest.objective
    } else {
      // `/swarm` 是手动命令路径，永远交给命令处理器，不自动开局。
      if (text.startsWith(MANUAL_PREFIX)) return
      // 自动开局仅当消息包含触发词；普通消息（即使 mode 开着）不再自动开板。
      if (!hasTrigger(text)) return
      // 鲸群 mode 总开关：关闭时触发词也不自动开板；协调者可先用 swarm_mode 打开再派工。
      if (this.mode?.enabled(agent.session) !== true) return
      const stripped = stripTriggerWords(text)
      // 只发触发词（剥完为空）时退回原消息，仍能开板。
      objective = stripped || text
    }
    // 停摆的上一轮不再拦截：否则永远不会建队。
    if (boardIsLive(this.rt.board(agent), Date.now(), this.rt.quietMs, this.rt.busy(agent))) return
    if (objective.length > LIMITS.objective) {
      this.rt.ctx.logger.warn('agy-swarm auto start: the message exceeds the ' + LIMITS.objective + '-character objective limit')
      return
    }
    try {
      if (this.rt.ctx.subagents.rootOf(agent) !== agent) return
    } catch {
      return
    }
    const existing = this.starts.get(agent)
    if (existing) return existing.observed
    const controller = new AbortController()
    const previousId = this.rt.board(agent)?.id
    // Register before returning from session/event. Writes must wait until the append is over.
    const promise = Promise.resolve().then(() => {
      controller.signal.throwIfAborted()
      // headless manual 请求或触发词开板：触发词路径预检后再确认一次 mode，避免期间被关掉。
      return this.rt.startConfigured(agent, objective, [], this.config(), controller.signal, 'prompt',
        () => manual || this.mode?.enabled(agent.session) === true)
    })
    const observed = promise.catch(error => {
      if (!controller.signal.aborted && !this.rt.closed) {
        this.failed.set(agent, { boardId: previousId, error })
        this.rt.ctx.logger.warn('agy-swarm auto start: ' + String(error?.message ?? error).slice(0, 400))
        // A failure that only reaches the log looks like a plugin with no team. Put it on the board
        // so the user and the agent can both see why, and what to do instead.
        try { this.rt.noteAutoFailure?.(agent, objective, error) } catch { /* the log line above stands */ }
      }
    }).finally(() => {
      if (this.starts.get(agent)?.controller === controller) this.starts.delete(agent)
    })
    this.starts.set(agent, { controller, promise, observed, previousId })
    return observed
  }

  waitForStart(agent) {
    const active = this.starts.get(agent)
    if (active) return active.promise
    const failed = this.failed.get(agent)
    if (failed && this.rt.board(agent)?.id === failed.boardId) return Promise.reject(failed.error)
  }

  cancel(agent) {
    const slot = this.starts.get(agent)
    if (slot) {
      this.starts.delete(agent)
      slot.controller.abort()
      this.failed.set(agent, { boardId: slot.previousId, error: slot.controller.signal.reason })
    }
  }

  dispose() {
    for (const agent of this.starts.keys()) this.cancel(agent)
  }

}
