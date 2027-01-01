import { resolve } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { LEAD, boardText, byName, finish, message, note, plan, report, review, revise } from './board.js'
import { waitWithSignal } from './abort.js'
import { assertCliAvailable, isCliRoute, normalizeMemberRoute } from './cli-mock.js'
import { repositoryOf, resolveSeamRepo, rewritesSince, verifySeamCommit } from './seam.js'
import { LIMITS } from './config.js'
import { sectionText } from './prompt.js'
import { prepareWorkersWithPresets, presetSummary, readPresets } from './presets.js'

const string = (description, required = false) => ({ type: 'string', description, ...(required && { required }) })
/**
 * 协调者会话的工作目录。workingDirectory 服务给的是权威值；取不到时退回宿主进程 cwd，
 * 因为「判断这一轮有没有版本控制」错判成有仓库，比多要一句说明更糟。
 */
function workingDirectoryOf(scope, root) {
  try {
    const service = scope.get?.('workingDirectory')
    if (service && typeof service.get === 'function' && root?.session) return service.get(root.session)
  } catch { /* 服务缺失或该会话没有目录：退回进程 cwd */ }
  return process.cwd()
}

const dshRoute = { type: 'object',
  description: 'Optional DSH provider/model for this member. It must be one of the routes DSH authorizes for child agents (DSH Settings → 允许 Agent 为子智能体选择模型); call list_subagent_models to list them. Omit to use the configured child default or inherit the coordinator.',
  additionalProperties: false, properties: {
  provider: string('DSH provider id.', true), model: string('Exact model id.', true),
  reasoningEffort: string('Optional effort supported by the selected model.'),
} }
const route = { type: 'object',
  description: 'Optional route for this worker: either a DSH provider/model route (provider + model, optional reasoningEffort; must be one of the routes DSH authorizes for child agents), or a CLI executor route { "executor": "codex" | "agy" | "grok" }. codex and grok launch real local CLIs using local accounts. Omit cliModel and cliReasoningEffort to keep their local defaults. Only agy is simulated. If you assign a proposed CLI candidate by the same name and role, omit route to keep its settings. An explicit route replaces the full selection. A CLI route cannot be combined with provider/model/reasoningEffort and does not support isolated worktrees. Omit to use the configured child default or inherit the coordinator.',
  additionalProperties: false, properties: {
  executor: { type: 'string', enum: ['dsh', 'codex', 'agy', 'grok'], description: 'CLI executor for this member. "dsh" is accepted as the explicit legacy DSH marker and stripped. Do not pass provider/model/reasoningEffort with them. codex/grok run locally. Only agy is simulated.' },
  cliModel: string('Optional local Codex or Grok CLI model id.'),
  cliReasoningEffort: string('Optional CLI effort supported by this model. Grok: low, medium, high, xhigh. Codex: see the local model catalog.'),
  provider: string('DSH provider id (DSH routes only).'), model: string('Exact model id (DSH routes only).'),
  reasoningEffort: string('Optional effort supported by the selected model (DSH routes only).'),
} }
const output = { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] }
// narrator（解读助理）只能看板：读工具给它，一切写工具都不可见；guard 再拦一层。
const lead = ['coordinator'], allRoles = ['coordinator', 'worker', 'verifier', 'auditor'],
  boardRoles = ['coordinator', 'worker', 'verifier', 'auditor', 'narrator']
// 空板协调者可以先只读了解任务，再拆解与派工。仅这四个宿主只读工具（名字对齐
// dsh-tool-fs / dsh-tool-fs-search：read、read_image、glob、grep）进入白名单；
// 写文件、改代码、shell、联网、测试与实现类工具仍然一律拒绝。
const coordinatorReadTools = new Set(['read', 'glob', 'grep', 'read_image'])
// 非 Git 仓库轮次的理由：swarm_assign 校验通过后作为 @system notice 落板，
// swarm_finish 没有重复给出 no_repo_reason 时沿用这条已记录的理由。
const NO_REPO_NOTICE = 'No-repository round: '
const noRepoNotice = reason => note('system', [], 'notice', NO_REPO_NOTICE + reason)
function recordedNoRepoReason(board) {
  const posts = Array.isArray(board?.posts) ? board.posts : []
  for (let index = posts.length - 1; index >= 0; index -= 1) {
    const post = posts[index]
    if (post?.from === 'system' && post?.kind === 'notice' && typeof post.text === 'string'
      && post.text.startsWith(NO_REPO_NOTICE)) {
      return post.text.slice(NO_REPO_NOTICE.length).trim()
    }
  }
  return ''
}


export function registerSwarmTools(ctx, rt, { mode, auto } = {}) {
  // DSH assembles the first tool set and system prompt before recording user/message.
  const firstStep = new Set(['swarm_board', 'swarm_assign', 'swarm_open', 'swarm_presets'])
  const definitions = new Map()
  // A root lead (not a subagent and not a child opened separately) owns the Session switch.
  const isRootLead = agent => {
    if (!agent?.session || agent.session.header?.origin === 'subagent') return false
    if (typeof ctx.subagents?.rootOf !== 'function') return true
    try { if (ctx.subagents.rootOf(agent) !== agent) return false } catch { return false }
    return true
  }
  const available = (agent, name, roles) => {
    if (!agent?.session || rt.closed || ctx.agents.get(agent.id) !== agent) return false
    const found = rt.locate(agent)
    if (found?.board.phase === 'active') return found.member.state !== 'killed' && roles.includes(found.member.role)
    // swarm_mode is the escape hatch: the root lead always sees it, even with mode off,
    // so the coordinator can turn the switch back on instead of clicking the UI.
    if (name === 'swarm_mode') return isRootLead(agent)
    return firstStep.has(name) && agent.session.header.origin !== 'subagent'
      && (mode?.enabled(agent.session) === true || Boolean(auto?.headlessRequest))
  }
  const canProactivelyOpen = agent => isRootLead(agent) && (!mode || mode.enabled(agent.session) === true)
  const targetFor = (agent, roles, options = {}) => {
    const found = rt.locate(agent)
    if (found?.board.phase === 'active') {
      if (found.member.state === 'killed' || !roles.includes(found.member.role))
        throw new Error('This action is unavailable to this swarm member.')
      return found
    }
    if ((options.canOpen || options.noBoard) && canProactivelyOpen(agent)) {
      // No active board: the coordinator may open one directly (or query presets), without a trigger word.
      return { root: agent, board: null, member: null, needsOpen: true }
    }
    throw new Error('This action is unavailable to this swarm member.')
  }
  function register(name, description, roles, parameters, execute, options = {}) {
    const tool = defineTool({ name, description, parameters, output,
      async execute(args, exec) {
        exec.signal.throwIfAborted()
        if (options.direct) return execute(args, { root: exec.agent }, exec.signal)
        const pending = auto?.waitForStart(exec.agent)
        if (pending) {
          const opened = await waitWithSignal(exec.signal, () => pending)
          if (!opened?.board || !rt.current(exec.agent, opened.board.id)) throw new Error('The requested Whale Pod round changed. Read the board again.')
        }
        exec.signal.throwIfAborted()
        return execute(args, targetFor(exec.agent, roles, options), exec.signal)
      },
    })
    const visible = agent => available(agent, name, roles)
    definitions.set(name, { tool, visible })
    if (typeof ctx.tools.include !== 'function') ctx.tools.register(tool, { when: ({ agent }) => visible(agent) })
  }

  register('swarm_assign', 'Publish a batch of named, disjoint assignments and start their workers in parallel. An independent verifier is assigned per group of up to four workers.',
    lead, {
      title: string('Short public title of the Whale Pod.'),
      workers: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
        name: string('Unique lowercase handle, e.g. docs or fix-1.', true),
        role: { type: 'string', enum: ['worker', 'auditor'], description: 'Optional. "auditor" marks an independent acceptance worker (release check, audit): it reports like a worker but needs no verifier sign-off to finish, and no verifier is auto-assigned for it. Defaults to "worker".' },
        displayName: string('Optional human label shown in the UI, e.g. 文档发布. Does not affect @mentions.'),
        brief: string('Self-contained task, allowed scope, exclusions and acceptance criteria.', true),
        group: string('Optional shared handle, e.g. fixes.'), cwd: string('Optional existing checkout directory.'),
        isolated: { type: 'boolean', description: 'Have this worker create or enter a dedicated Git worktree with the native enter_worktree tool before working.' },
        owns: { type: 'array', items: { type: 'string' },
          description: 'Files or directories this worker owns, e.g. ["src/board.js","test/board.test.js"]. Ownership must not overlap any other live member: the batch is rejected, so parallel workers never edit the same file. A path covers everything under it.' },
        acceptance: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
          command: string('Exact command the verifier can run, including the absolute repo path (git -C <repo> … when relevant) and, if the result depends on it, the commit it is expected at.', true),
          expect: string('The output or exit condition that proves it, e.g. "gap: 17" or "exit 0".', true),
        } }, description: 'Executable acceptance checks. The verifier runs exactly these and compares output instead of inventing its own checks. Name the repo path explicitly: a bare "git diff" fails when the session cwd is not a repository. Prefer one or two that prove the behaviour; do not restate version strings or hashes.' },
        preset: string('Optional role preset id from presets.json (see swarm_presets). Injects the preset duties/boundaries/deliverables into the brief and fills its default model when route is omitted.'),
        route,
      } } },
      verifier_route: { ...route, description: 'Optional DSH or CLI route for the independent verifier. Omit to keep verifierRoute or the child default.' },
      verifier_display_name: string('Optional human label for the auto-assigned verifier, e.g. 体验验收. Defaults to "验收 · <first worker label>". Does not affect @mentions.'),
      verify: { type: 'string', enum: ['auto', 'self', 'separate'],
        description: 'Who verifies. auto (default) and separate assign one independent verifier per group of up to four workers; self lets the coordinator review reports directly without spawning a verifier.' },
      no_repo_reason: string('Required when the session working directory is not a git repository: why this round needs no version control. Recorded on the board as a system notice, and reused by swarm_finish when its no_repo_reason is omitted.'),
    }, async (args, { root, board }, signal) => {
      // Preset support: fill the default model and inject duties/boundaries before validation.
      const presetData = readPresets({ config: rt.policy?.() ?? {} })
      const preparedWorkers = prepareWorkersWithPresets(args.workers, presetData).workers
      // Normalize explicit routes first: CLI routes keep their executor and optional overrides and an
      // explicit-DSH marker is stripped before the batch is validated or planned.
      const candidates = board?.posts.find(post => post.from === LEAD && post.cliCandidates)?.cliCandidates ?? []
      const plannedWorkers = preparedWorkers.map(worker => {
        const candidate = candidates.find(item => item.name === worker.name && item.role === (worker.role ?? 'worker'))
        const chosen = worker.route === undefined ? candidate?.route : worker.route
        return chosen === undefined ? worker : { ...worker, route: normalizeMemberRoute(chosen) }
      })
      const explicitVerifierRoute = args.verifier_route !== undefined ? normalizeMemberRoute(args.verifier_route) : undefined
      // CLI members and isolated worktrees are mutually exclusive; reject the whole batch
      // before the worktree-tool check or any board write / activation.
      if (plannedWorkers.some(worker => worker.isolated && isCliRoute(worker.route))) {
        throw new Error('CLI members do not support isolated worktrees. Use a shared workspace with owns, or use the dsh executor.')
      }
      // PTC root 的直接目录只有程序入口，get() 看不到真实工具；getRegistration() 绕过
      // root 选择，能在 PTC 下确认 enter_worktree 确实可用（get() 作为原生 root 的兜底）。
      const worktreeTool = ctx.tools.getRegistration?.('enter_worktree', root)
        ?? ctx.tools.get('enter_worktree', root)
      if (plannedWorkers.some(w => w.isolated) && !worktreeTool) {
        throw new Error('Enable DSH’s worktree bundle or assign an existing isolated checkout with cwd.')
      }
      // 派活时就检查，而不是等到收队：一整夜的项目开发可以在没有版本控制的目录里跑完，
      // 事后没有 diff、回滚或提交可查（真实发生过）。这里不猜「像不像写代码」，
      // 而是要求拿不到仓库时显式交代——派活前正是协调者唯一知道「这轮会不会落文件」的时刻。
      const workdir = workingDirectoryOf(ctx, root)
      const repoReason = String(args.no_repo_reason ?? '').trim()
      if (!repositoryOf(workdir) && repoReason.length < 8) {
        throw new Error(workdir + ' is not a git repository. Everything this pod relies on — per-worker commits, '
          + 'the merged-line smoke, ownership conflict checks — is built on one, and a round that writes files without it '
          + 'leaves nothing to review or roll back. Run git init and make the first commit before assigning, '
          + 'or pass no_repo_reason (at least 8 characters) saying why this round needs none.')
      }
      // worker 的 cwd 可以指到协调者目录之外：那等于在没有版本控制的地方干活，
      // 而协调者那一侧的检查会显得一切正常。派活时就把它挡掉。
      for (const worker of plannedWorkers) {
        if (worker.cwd && isCliRoute(worker.route)) worker.cwd = resolve(workdir, worker.cwd)
      }
      const strays = plannedWorkers.filter(worker => worker.cwd && !repositoryOf(worker.cwd))
      if (strays.length) {
        throw new Error('These workers would work outside any git repository: '
          + strays.map(worker => worker.name + ' -> ' + worker.cwd).join(', ')
          + '. Their output would be unversioned; give them a cwd inside a repository, or initialize one there first.')
      }
      // 角色默认路由：配置的 verifierRoute / auditorRoute 在未显式指定时生效。显式
      // verifier_route 或 worker.route 永远优先；它们和显式路由一样是显式来源，必须
      // 先过同一道授权 + catalog/call-config 预检，再写入计划。
      const policy = rt.policy?.() ?? {}
      const configuredVerifierRoute = policy.verifierRoute ? normalizeMemberRoute(policy.verifierRoute) : undefined
      const configuredAuditorRoute = policy.auditorRoute ? normalizeMemberRoute(policy.auditorRoute) : undefined
      const separate = String(args.verify ?? 'auto') !== 'self'
      const createsVerifier = separate && plannedWorkers.some(worker => worker.role !== 'auditor')
      const verifierRoute = explicitVerifierRoute || configuredVerifierRoute
      const routes = [
        explicitVerifierRoute,
        ...plannedWorkers.map(w => w.route),
        ...(createsVerifier && !explicitVerifierRoute && configuredVerifierRoute ? [configuredVerifierRoute] : []),
        ...(configuredAuditorRoute && plannedWorkers.some(w => w.role === 'auditor' && !w.route) ? [configuredAuditorRoute] : []),
      ].filter(Boolean)
      const unique = new Map(routes.map(r => [isCliRoute(r)
        ? JSON.stringify(['cli', r.executor, r.cliModel, r.cliReasoningEffort])
        : JSON.stringify([r.provider, r.model, r.reasoningEffort]), r]))
      // Local executors bypass the DSH model catalog.
      await Promise.all([...unique.values()].map(r => isCliRoute(r)
        ? Promise.resolve().then(() => {
          assertCliAvailable(r.executor)
          rt.assertCliReady(r.executor)
        })
        : rt.validateRoute(root, r, signal)))
      const needsDefault = (createsVerifier && !verifierRoute)
        || plannedWorkers.some(worker => !worker.route && !(worker.role === 'auditor' && configuredAuditorRoute))
      const defaultSelection = needsDefault ? await rt.resolveDefaultRoute(root, signal) : { origin: 'inherited' }
      signal.throwIfAborted()
      let current = board ? rt.current(root, board.id) : null
      if (board && !current) throw new Error('The Whale Pod changed while preparing the assignments.')
      let opened = false
      if (!current) {
        // Coordinator opened this round directly (no trigger word): objective prefers the
        // latest user message, then the supplied title, then the first brief.
        const fromUser = rt.latestUserMessage?.(root) ?? ''
        const objective = String(fromUser || args.title || plannedWorkers[0]?.brief || 'Whale Pod').trim().slice(0, LIMITS.objective)
        current = rt.open(root, objective)
        opened = true
      }
      // Default-route preflight is another await: close the explicit-route authorization window.
      for (const route of unique.values()) {
        if (isCliRoute(route)) {
          assertCliAvailable(route.executor)
          rt.assertCliReady(route.executor)
        }
        else rt.assertRouteAuthorized(root, route)
      }
      const plannedArgs = { ...args, workers: plannedWorkers,
        ...(explicitVerifierRoute !== undefined ? { verifier_route: explicitVerifierRoute } : {}) }
      const delta = plan(current, plannedArgs, defaultSelection.route, defaultSelection.origin,
        { verifierRoute: configuredVerifierRoute, auditorRoute: configuredAuditorRoute })
      // 校验通过的 no_repo_reason 真正落板：追加在 plan() 的 posts 末尾，不改变
      // brief 的编号与结构（plan() 已算好每条 brief 的帖号），收队时可复用。
      if (repoReason) delta.posts = [...(delta.posts ?? []), noRepoNotice(repoReason)]
      if (opened) delta.update = [...(delta.update ?? []), { id: root.id, cursor: current.posts.at(-1)?.no ?? 0 }]
      // plan() stays pure; reject the complete batch before the first board write or activation.
      rt.validateAssignments(current, delta)
      await rt.publish(root, current.id, delta)
      return (opened ? 'Opened Whale Pod and assigned ' : 'Assigned ') + delta.add.map(m => '@' + m.name).join(', ') + '. End the turn while waiting for mentions.'
        + (plannedWorkers.some(w => w.isolated && !w.cwd)
          ? ' Isolated worktrees are based on the session cwd. If the session cwd is not a Git repository, reassign with cwd=<checkout path>.' : '')
    }, { canOpen: true })

  register('swarm_open', 'Open a Whale Pod round directly as coordinator, without a trigger word. Use when Whale Pod mode is enabled and no round is active.',
    lead, {
      title: string('Short public title of the Whale Pod.'),
      objective: string('Optional objective; defaults to the latest user message, then the title.'),
    }, async (args, { root, board }) => {
      if (board) return 'A Whale Pod round is already active. Use swarm_board to read it.'
      const fromUser = rt.latestUserMessage?.(root) ?? ''
      const objective = String(args.objective ?? '').trim() || String(fromUser || args.title || 'Whale Pod').trim()
      const opened = rt.open(root, objective.slice(0, LIMITS.objective))
      if (String(args.title ?? '').trim()) rt.change(root, opened.id, { title: args.title.trim() })
      return 'Opened Whale Pod "' + (args.title?.trim() || opened.title) + '". Staff it with swarm_assign or read swarm_board.'
    }, { canOpen: true })

  register('swarm_presets', 'List available role presets (id, default model, duties/boundaries counts, task types) from the configured presets file.',
    lead, {}, () => presetSummary(readPresets({ config: rt.policy?.() ?? {} })), { noBoard: true })

  register('swarm_mode',
    'Read or set the Whale Pod mode switch for this session. Call with no arguments (or status:true) to see whether Whale Pod mode is ON or OFF. Pass {enabled:true} or {enabled:false} to turn it on or off. When the user explicitly says a Whale Pod trigger word (鲸群出动 / 出动鲸群 / 派sub / 派个sub) but Whale Pod mode is OFF, the coordinator can call swarm_mode {enabled:true} to turn it on, then immediately staff the round with swarm_assign or swarm_open — no UI click or CUA needed. Only the root lead can use it.',
    lead, {
      enabled: { type: 'boolean', description: 'Optional. true turns Whale Pod mode on for this session; false turns it off. Omit to query the current state.' },
      status: { type: 'boolean', description: 'Optional. true (or omitting enabled) returns the current Whale Pod mode state.' },
    }, async (args, { root }) => {
      if (!isRootLead(root)) throw new Error('This action is unavailable to this swarm member.')
      if (!mode) throw new Error('Whale Pod mode is unavailable in this profile.')
      if (args.enabled === undefined) {
        return mode.enabled(root.session) === true
          ? 'Whale Pod mode is ON for this session.'
          : 'Whale Pod mode is OFF for this session. Call swarm_mode {enabled:true} to turn it on, then staff the round with swarm_assign or swarm_open.'
      }
      if (typeof args.enabled !== 'boolean') throw new TypeError('enabled must be a boolean.')
      mode.save(root.session, args.enabled)
      try { await ctx.sessions?.flush?.(root.session) } catch { /* the appended record stays durable on its own */ }
      const now = mode.enabled(root.session) === true
      return now
        ? 'Whale Pod mode is now ON for this session. Staff the round with swarm_assign or swarm_open.'
        : 'Whale Pod mode is now OFF for this session. Trigger words will no longer auto-open a board.'
    }, { direct: true })

  register('swarm_board', 'Read the public roster, review status and ordered posts. Use after to continue a page.',
    boardRoles, { after: { type: 'integer', description: 'Read posts after this number, starting at 0.' },
      member: string('Optional member filter, without @.') },
    (args, { root, board, member }) => {
      const round = member?.role === 'coordinator' ? rt.roundNote(root) : ''
      return (round ? 'Round note: ' + round + '\n\n' : '') + boardText(board, args)
    })

  register('swarm_post', 'Post publicly. @name, @group and @all wake recipients. Set to explicitly when the message quotes a literal @handle.',
    allRoles, { text: string('Public message.', true), to: { type: 'array', items: { type: 'string' },
      description: 'Explicit handles. An empty array publishes without waking anyone.' } },
    async (args, { root, board, member }) => {
      const n = board.posts.length + 1
      await rt.publish(root, board.id, message(board, member.name, args.text, args.to))
      return 'Posted #' + n
    })

  register('swarm_report', 'Submit work completed for the exact numbered assignment you received. After a revision, complete the replacement brief before reporting. Fill changes/checks/notRun so the board records what you actually ran and with what outcome.',
    ['worker', 'auditor'], { brief: { type: 'integer', description: 'Required for new assignments and every revision. Use the post number of the assignment you completed.' },
      evidence: string('Result and reproducible verification evidence.', true),
      changes: string('Optional summary of what changed: the commits you made, the files touched, or the shape of the diff.'),
      checks: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
        command: string('The exact command you actually ran, including the repo path it ran in.', true),
        result: { type: 'string', enum: ['pass', 'fail', 'not_run'], description: 'What that command actually produced. Use not_run when you intended to run it but could not, and say why in notRun.' },
        output: string('Optional short excerpt of the output, or the value you compared against the expectation.'),
        evidenceRef: string('Optional where the full evidence lives: a file path, a post number or a link. Quote the line that matters instead of the whole log.'),
      } }, description: 'Structured self-checks: the commands you actually ran, their real outcome, and where the evidence is. At least one entry; leave the whole field out only when nothing was run, and then say why in notRun.' },
      notRun: string('Optional: what you did not run and why (environment, scope, time). Silence here reads as "all done" when it is not.') },
    async (args, { root, board, member }) => {
      const n = board.posts.length + 1
      await rt.publish(root, board.id, report(board, member, args.evidence, args.brief,
        { changes: args.changes, checks: args.checks, notRun: args.notRun }))
      return `Report #${n} submitted to @${member.reviewer}. End this turn to wait for feedback.`
    })

  register('swarm_review', 'Record your independent check of one exact report. changes wakes the author; pass updates the coordinator. Every verdict carries a verification array: one entry per claim you checked.',
      ['verifier', 'coordinator'], { worker: string('Worker handle without @.', true), report: { type: 'integer', required: true,
      description: 'Current numbered report checked.' }, verdict: { type: 'string', enum: ['changes', 'pass'], required: true },
      evidence: string('What you inspected or ran, actual outcome, and specific defects if any. A verdict with no substance ("ok", "done") cannot be told apart from a rubber stamp.', true),
      verification: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
        claim: string('One claim from the report that this verdict actually depends on.', true),
        method: { type: 'string', enum: ['rerun', 'inspect'], description: 'rerun: you executed the command or check again; inspect: you read the artifact and reasoned about it.' },
        command: string('Optional: the exact command when method is rerun, including the repo path and the commit it ran at.'),
        observed: string('What you actually saw — the output, the line, the behaviour. Not what the report promised.', true),
        outcome: { type: 'string', enum: ['confirmed', 'refuted', 'unverified'], description: 'confirmed: you saw it hold; refuted: you saw it fail; unverified: you could not check it. A pass verdict needs at least one confirmed entry.' },
      } }, description: 'Required. One entry per claim you checked: claim, method, command, observed, outcome. This is what makes a pass auditable; an empty or missing array is rejected.' },
      residualRisk: string('Required. The one risk you did NOT cover — what a reader should still doubt after your pass. Naming it is what keeps a pass honest.', true) },
      async (args, { root, board, member }) => {
      await rt.publish(root, board.id, review(board, member, args))
      return 'Recorded ' + args.verdict + ' for #' + args.report
    })

  register('swarm_manage', 'Replace a worker’s brief (revise invalidates prior approval), retire a member, or change a waiting member’s authorized DSH model.',
    lead, { action: { type: 'string', enum: ['revise', 'remove', 'model'], required: true }, member: string('Member handle without @.', true),
      brief: string('Complete replacement brief for revise.'),
      owns: { type: 'array', items: { type: 'string' },
        description: 'For revise: replace this worker’s file ownership. Rejected when it collides with another live member. Omit to keep the current ownership.' },
      acceptance: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
        command: string('Exact command the verifier can run, including the absolute repo path.', true),
        expect: string('The output or exit condition that proves it.', true),
      } }, description: 'For revise: replace the executable acceptance checks. The verifier is told the previous commands are void. Omit to keep the current checks.' },
      void_reports: { type: 'boolean',
        description: 'For remove: retire even though this worker still has an unreviewed report. The report is voided explicitly and recorded on the board — review it first when you can.' },
      route: dshRoute },
    async (args, { root, board }, signal) => {
      if (args.action === 'revise') {
        await rt.publish(root, board.id, revise(board, LEAD, byName(board, args.member), args.brief, undefined,
          { owns: args.owns, acceptance: args.acceptance }))
      }
      else if (args.action === 'remove') await rt.remove(root, board, args.member, { voidReports: args.void_reports === true })
      else await switchModel(rt, root, board, args.member, args.route, signal, false)
      return 'Updated @' + args.member
    })

  register('swarm_finish', 'Close the Whale Pod after independent verification of each current worker report. Then present the result to the user.',
    lead, {
      summary: string('Verified outcome and any remaining limitations.', true),
      seam_commit: string('For multi-worker rounds: the merge commit the cross-module smoke ran on (7-40 hex).'),
      seam_command: string('For multi-worker rounds: the exact smoke command that was run.'),
      seam_output: string('For multi-worker rounds: its actual output.'),
      seam_self_verified: { type: 'boolean',
        description: 'Set when no separate verifier existed and you ran the smoke yourself, so it is recorded as self-verified rather than an independent pass.' },
      seam_skip_reason: string('Only when no cross-module seam applies at all: why. Recorded on the board.'),
      seam_repo: string('Absolute path of the repository the merge commit lives in. Needed when the round happened outside the session cwd; the commit is checked against it.'),
      no_repo_reason: string('Required when the session working directory is not a git repository: why this round needs no version control. Recorded on the board. If omitted, the reason recorded by swarm_assign is reused.'),
      rewrite_reason: string('Required when this round reset or amended commits: why that was deliberate. Recorded on the board.'),
    }, (args, { root, board }) => {
      // 没有仓库时，「worker 必须提交」「合并线冒烟」「owns 冲突检测」全都无处落地——
      // 一整夜的项目开发可以就这么裸奔过去（真实发生过）。这里不猜「像不像项目开发」，
      // 而是要求显式交代：工作目录不是 git 仓库时，收队必须说明为什么不需要版本控制，
      // 理由进板史。研究类回合只需一句话；真在写代码的回合就必须仓促撒谎，而那会被记下来。
      const cwd = workingDirectoryOf(ctx, root)
      const repo = repositoryOf(cwd)
      // 派活时已经交代过的无仓库理由同样有效：收队没有重复提供时，沿用板上的 @system notice。
      const noRepoReason = String(args.no_repo_reason ?? '').trim()
        || (!repo ? recordedNoRepoReason(board) : '')
      if (!repo && !noRepoReason) {
        throw new Error(`This round worked in ${cwd}, which is not a git repository. Nothing this round changed is versioned: `
          + 'no diff to review, no rollback, and the commit discipline the pod relies on cannot apply. '
          + 'Run git init (and make the first commit) before finishing if this round created or changed files; '
          + 'if it genuinely needed no version control, say so with no_repo_reason now, or supply it to swarm_assign '
          + 'so that statement is recorded on the board and reused here.')
      }
      if (!repo && noRepoReason.length < 8) {
        throw new Error('Explain why this round needed no repository, in at least 8 characters.')
      }
      // 协调者的目录是仓库，不代表干活的地方也是：worker 的 cwd 可以指到仓库外。
      // 那种情况下「有版本控制」只是协调者那一侧的表象，实际产物依然无处落地。
      const strayCwds = board.members
        .filter(member => ['worker', 'auditor'].includes(member.role) && member.state !== 'killed' && member.cwd)
        .filter(member => !repositoryOf(member.cwd))
        .map(member => '@' + member.name + ' -> ' + member.cwd)
      if (strayCwds.length) {
        throw new Error('These workers were working outside any git repository: ' + strayCwds.join(', ')
          + '. Their output is unversioned even though the session directory may be a repository; '
          + 'give them a cwd inside it, or initialize a repository there and make the first commit.')
      }
      // reflog 里出现 reset / amend，就是「有人改写了别人脚下的历史」的形状——
      // 真实事故里，一个 worker 的提交被抹掉而作者并不知道。只读检查，不装 hook。
      const roundStart = board.posts?.[0]?.at
      const rewrites = repo ? rewritesSince(repo, roundStart) : []
      const rewriteReason = String(args.rewrite_reason ?? '').trim()
      if (rewrites.length && rewriteReason.length < 8) {
        throw new Error('This round rewrote history in ' + repo + ': '
          + rewrites.map(item => item.sha + ' ' + item.action).join('; ')
          + '. In a shared tree that can erase a commit whose author does not know it is gone. '
          + 'Say why with rewrite_reason (at least 8 characters) if those rewrites were deliberate, '
          + 'or restore the erased commits before finishing.')
      }
      const seam = verifySeamCommit({
        commit: args.seam_commit, command: args.seam_command, output: args.seam_output,
        selfVerified: args.seam_self_verified === true, skipReason: args.seam_skip_reason,
        repo: args.seam_repo, ...(noRepoReason ? { noRepoReason } : {}),
        ...(rewriteReason ? { rewriteReason } : {}),
      }, resolveSeamRepo(board.members, args.seam_repo, repo))
      rt.close(root, board, finish(board, args.summary, seam))
      return 'Whale Pod complete. Deliver the verified summary to the user.'
    })

  // Alpha routes lookups through an included registry. Unscoped catalog reads see all
  // names, scoped reads see only this live agent's tools, including on the first turn.
  if (typeof ctx.tools.include === 'function') ctx.tools.include({
    get(name, agent) {
      const item = definitions.get(name)
      return item && (agent === undefined || item.visible(agent)) ? item.tool : undefined
    },
    getAll(agent) {
      return [...definitions.values()].filter(item => agent === undefined || item.visible(agent)).map(item => item.tool)
    },
  })
  ctx.systemPrompt.section({ name: 'agy-swarm:role', order: ctx.systemPrompt.getSectionOrder('TEAM_POLICY'),
    text: ({ agent }) => sectionText({ agent, found: rt.locate(agent), mode, available }) })

  // Team members have one public communication channel. Host user messaging stays available.
  const bypass = new Set(['send_message', 'session_send_message', 'subagent', 'subagent_fork', 'wait_agent', 'interrupt_agent'])
  // team_task_create/list/get/update 属于宿主的 agent-team 委派通道：鲸群轮次里统一走讨论板。
  const bypassed = name => bypass.has(name) || name.startsWith('team_task_')
  const beforeCheckout = new Set(['enter_worktree', 'swarm_board', 'swarm_post', 'run_code'])
  // 0.9.73 协调者守卫：鲸群轮次里协调者只派工/判断/协调/落地，不亲自动手。
  // 没有 retained worker/auditor 时只放行协调与元工具（allowlist，不穷举黑名单）；
  // 有 worker 后仍禁止直接改文件的 write/edit/apply_patch，shell 保留给落地/提交/发布。
  const coordinatorMetaTools = new Set(['ask_user_question', 'present', 'list_subagent_models', 'list_agents',
    'get_goal', 'update_goal', 'create_goal'])
  const directFileTools = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor'])
  const coordinatorToolAllowed = name => coordinatorMetaTools.has(name) || name.startsWith('swarm_') || name.startsWith('timeline_')
  // PTC preset 的根注册表只把程序入口直接暴露给模型，swarm_* / timeline_* 以及具体工作工具都只能
  // 作为程序绑定在 run_code 内调用。宿主对每个嵌套调用仍以真实工具名重跑 tools/pre-execute、审批与
  // ctx.tools.guard（见 @deepseek-ai/dsh-tool-registry-ptc 的 ptc.ts 与 README），所以空板协调者只需
  // 放行外层 run_code：内层真实工具仍重入守卫，swarm_assign 才能创建首个 worker。
  // 程序入口的判定不能写死成「目录恰好只有 run_code」：直接工具目录非空，且所有入口都是
  // run_code 或 *_run_code（例如 cua_run_code）时才放行外层 run_code；混合目录、空目录、
  // 重复/异常条目与 getAll 抛错都 fail closed，不把 run_code 的任意 JS 执行能力误开给普通协调者。
  const isProgramEntry = name => typeof name === 'string' && (name === 'run_code' || name.endsWith('_run_code'))
  const programEntryOnly = agent => {
    if (!agent) return false
    try {
      const entries = ctx.tools.getAll?.(agent)
      if (!Array.isArray(entries) || !entries.length) return false
      const names = entries.map(entry => entry?.name)
      if (!names.every(isProgramEntry)) return false
      return new Set(names).size === names.length
    } catch { return false }
  }
  ctx.tools.guard(exec => {
    const f = rt.locate(exec.agent)
    if (f?.board.phase !== 'active' || f.member.state === 'killed') return
    // 只读硬门：narrator 除 swarm_board 外的一切工具调用（含原生读写/终端/委派）都拒绝。
    // 工具可见性是第一道门，这里是第二道：即使宿主把工具递了进来也不放行。
    if (f.member.role === 'narrator' && exec.name !== 'swarm_board') {
      return 'You are the read-only Whale Pod narrator: swarm_board is the only tool available to you. Explain the board in this conversation instead of calling tools.'
    }
    if (f.member.isolated && !f.member.checkout && !beforeCheckout.has(exec.name))
      return 'Create or enter your assigned worktree with enter_worktree first. Isolated worktrees are based on the session cwd; if the current session cwd is not a Git repository, report this to @coordinator and request reassignment with cwd=<checkout path>.'
    if (bypassed(exec.name))
      return 'Use the Whale Pod board for delegation and messages. End the turn when waiting for a mention.'
    if (f.member.role === 'coordinator') {
      const retained = (Array.isArray(f.board.members) ? f.board.members : [])
        .some(member => ['worker', 'auditor'].includes(member.role) && member.state !== 'killed')
      const programEntry = exec.name === 'run_code' && programEntryOnly(exec.agent)
      if (!retained && !coordinatorToolAllowed(exec.name) && !coordinatorReadTools.has(exec.name) && !programEntry) {
        return 'There are no retained workers on this board yet. Whale Pod mode requires every request — even a simple question or a small task — to be handled by a worker. You may use only read, glob, grep and read_image to understand the task before assigning; call swarm_assign now to staff worker(s) for this request. Do not answer it yourself, and do not write code, edit files, run commands, run tests or use the network yourself: scoping reads are for writing an accurate brief, not for doing the work.'
      }
      if (directFileTools.has(exec.name)) {
        return 'As the Whale Pod coordinator you do not modify files yourself. Hand the work to a worker with swarm_assign and leave write/edit/apply_patch/str_replace_editor to workers; use the shell only for landing verified work through the commit, merge, release or install protocol.'
      }
    }
  })
}

export async function switchModel(rt, root, board, name, route, signal, human) {
  const target = byName(board, name)
  if (isCliRoute(target.route)) {
    throw new Error('CLI members cannot switch models. Their model is chosen by the local CLI configuration.')
  }
  if (route?.executor !== undefined && route.executor !== null && route.executor !== '' && route.executor !== 'dsh') {
    throw new Error('Switching a member to a CLI executor is not supported. Assign a new worker with the CLI route instead.')
  }
  if (!route?.provider || !route.model) throw new Error('Supply the DSH provider and model ids.')
  // An explicit DSH executor marker is the legacy route: never persist executor='dsh' on members.
  if (route.executor === 'dsh') {
    route = { provider: route.provider, model: route.model,
      ...(route.reasoningEffort && { reasoningEffort: route.reasoningEffort }) }
  }
  const lifetime = AbortSignal.any([signal, rt.lifetime.signal])
  let failure = null
  try {
    await rt.scheduler.select(root, board.id, target.id, async cancelled => {
      const selection = AbortSignal.any([lifetime, cancelled])
      await rt.validateRoute(root, route, selection)
      selection.throwIfAborted()
      await selectMemberRoute(rt, root, board, target, route, selection, human)
    })
  } catch (error) {
    failure = error
  }
  // A rejected or cancelled model change must still release the durable outbox. A capacity or
  // closing hold leaves those posts pending with no active job, so without this pass they wait
  // for an unrelated end edge or a manual recovery. Releasing is safe when nothing is pending.
  if (!rt.closed) {
    try { await rt.deliver(root, board.id) } catch (error) { rt.ctx.logger.warn('Swarm: ' + (error?.message ?? error)) }
  }
  if (failure) throw failure
}

async function selectMemberRoute(rt, root, board, target, route, signal, human) {
  const current = rt.current(root, board.id)
  if (!current) throw new Error('Whale Pod is no longer active.')
  const m = byName(current, target.name)
  if (m.id !== target.id || !['worker', 'verifier', 'auditor'].includes(m.role) || !['waiting', 'paused'].includes(m.state))
    throw new Error('Select a waiting or paused worker or verifier.')
  const live = rt.ctx.agents.get(m.id)
  if (live?.status === 'running') throw new Error('Member is running.')
  // Close the validation-to-selection window with the latest synchronous policy snapshot.
  rt.assertRouteAuthorized(root, route)
  let pendingRoute = false
  if (m.started && typeof rt.ctx.subagents.selectModel === 'function') {
    await rt.ctx.subagents.selectModel(m.id, route, { kind: 'ancestor', agent: root }, signal)
    signal.throwIfAborted()
  } else if (live) live.model.select(route)
  else pendingRoute = m.started
  // RC cold children apply their pending selection during agent/created, before their first step.
  const latest = rt.current(root, board.id)?.members.find(item => item.id === m.id)
  if (!latest || latest.state === 'killed') throw new Error('The member or round changed while switching model.')
  // A lifecycle edge can arrive during native selection. Never overwrite a running turn.
  // The public note wakes a paused member, and the next delivery rechecks live policy.
  rt.change(root, board.id, { update: [{ id: m.id, route, routeOrigin: 'explicit', pendingRoute }],
    posts: [note(human ? 'user' : LEAD, [m.name], 'post', `Use DSH model ${route.provider}/${route.model} for your pending work.`)] })
}
