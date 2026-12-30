import assert from 'node:assert/strict'
import test from 'node:test'
import { registerSwarmTools } from '../src/tools.js'

function toolHarness(channel) {
  const root = { id: 'root', session: { header: {} }, model: { current: () => undefined } }
  const worker = { id: 'worker', session: { header: { origin: 'subagent' } } }
  const narrator = { id: 'narrator', session: { header: { origin: 'subagent' } } }
  const agents = new Map([[root.id, root], [worker.id, worker], [narrator.id, narrator]])
  const entries = new Map()
  let active = false, enabled = false, include, section, pending, guard, worktreeTool = false,
    worktreeRegistration = false, workerFields = {}, directCatalog, directQueries = 0, directScope
  const published = []
  const board = { id: 'round', phase: 'active', title: 'Test', objective: 'Test', posts: [], members: [] }
  const located = agent => active ? { root, board, member: { role: agent === root ? 'coordinator' : 'worker', state: 'waiting', name: agent === narrator ? 'assistant' : agent.id,
    ...(agent === worker ? workerFields : {}), ...(agent === narrator ? { role: 'narrator' } : {}) } } : undefined
  const ctx = {
    agents, tools: {
      guard(callback) { guard = callback },
      get(name) { return name === 'enter_worktree' && worktreeTool ? {} : undefined },
      // PTC root 的 get() 只看直接根；getRegistration() 绕过 root 选择，能看到真实注册。
      getRegistration(name) { return name === 'enter_worktree' && worktreeRegistration ? {} : undefined },
      // 宿主 ToolsService.getAll(agent) 返回该 Agent 所在 root 直接暴露给模型的条目：原生 root 是
      // 具体工具，PTC root 只有程序入口 run_code。测试用它模拟两种 root 下的 guard 行为。
      getAll(agent) {
        directQueries += 1
        directScope = agent
        if (typeof directCatalog === 'function') return directCatalog(agent)
        if (directCatalog !== undefined) return directCatalog
        return [...entries.values()].map(entry => entry.tool)
      },
      register(tool, { when }) { entries.set(tool.name, { tool, when }) },
    },
    systemPrompt: { section(contribution) { section = contribution }, getSectionOrder() { return 10 } },
  }
  if (channel === 'alpha') ctx.tools.include = registry => { include = registry }
  const rt = { locate: located, roundNote: () => '', current: (_, id) => active && board.id === id ? board : undefined,
    async validateRoute() {}, async resolveDefaultRoute() { return { origin: 'inherited' } }, validateAssignments() {},
    async publish(_root, _id, delta) { published.push(delta) },
    published,
    require(agent, roles) {
      const found = located(agent)
      if (!found || !roles.includes(found.member.role)) throw Error('Role unavailable')
      return found
    } }
  registerSwarmTools(ctx, rt, { mode: { enabled: () => enabled }, auto: { waitForStart: agent => agent === root && pending } })
  return { root, worker, narrator, board, activate: () => { active = true }, enable: () => { enabled = true },
    staffWorker: (fields = {}) => { board.members.push({ id: 'w-live', name: 'live-worker', role: 'worker', state: 'waiting', ...fields }) },
    waiting: promise => { pending = promise }, prompt: agent => section.text({ agent }),
    setWorktreeTool: value => { worktreeTool = value }, isolateWorker: () => { workerFields = { isolated: true, checkout: null } },
    setWorktreeRegistration: value => { worktreeRegistration = value },
    published,
    setDirectTools: value => { directCatalog = value }, directQueries: () => directQueries, directScope: () => directScope,
    guard: (name, agent) => guard?.({ name, agent }),
    tool: (name, agent) => include ? include.get(name, agent) : entries.get(name)?.when({ agent }) && entries.get(name).tool,
    catalog: () => include ? include.getAll().map(t => t.name) : [...entries.keys()],
  }
}

for (const channel of ['rc', 'alpha']) {
  test(channel + ' offers bootstrap tools only in enabled root sessions and dispatches to the committed round', async () => {
    const f = toolHarness(channel)
    assert.equal(f.catalog().length, 10)
    assert.ok(!f.tool('swarm_board', f.root))
    f.enable()
    assert.ok(f.tool('swarm_assign', f.root))
    assert.ok(!f.tool('swarm_finish', f.root))
    assert.ok(!f.tool('swarm_assign', f.worker))
    assert.match(f.prompt(f.root), /You coordinate this Whale Pod/)
    assert.match(f.prompt(f.root), /read swarm_board first/)
    assert.match(f.prompt(f.root), /use swarm_assign/i)
    assert.match(f.prompt(f.root), /swarm_mode/)
    assert.match(f.prompt(f.root), /Do not repeat the user message/)
    let release
    f.waiting(new Promise(resolve => { release = resolve }))
    const request = f.tool('swarm_board', f.root).execute({}, { agent: f.root, signal: new AbortController().signal })
    f.activate()
    release({ board: f.board })
    assert.match(await request, /Test/)
    assert.ok(f.tool('swarm_report', f.worker))
    assert.ok(!f.tool('swarm_finish', f.worker))
    f.waiting(Promise.resolve({ board: { id: 'old' } }))
    await assert.rejects(f.tool('swarm_board', f.root).execute({}, { agent: f.root, signal: new AbortController().signal }), /round changed/)
  })
}

test('aborting one tool releases its own wait without cancelling shared automatic startup', async () => {
  const f = toolHarness('rc')
  f.enable()
  const pending = Promise.withResolvers()
  f.waiting(pending.promise)
  const first = new AbortController()
  const invoke = signal => f.tool('swarm_board', f.root).execute({}, { agent: f.root, signal })
  const cancelled = invoke(first.signal)
  const other = invoke(new AbortController().signal)
  first.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  f.activate()
  pending.resolve({ board: f.board })
  assert.match(await other, /Test/)
})

test('isolated assignment without cwd explains session cwd recovery when the worktree tool exists', async () => {
  const f = toolHarness('rc')
  f.enable()
  f.activate()
  f.setWorktreeTool(true)
  const result = await f.tool('swarm_assign', f.root).execute({
    workers: [{ name: 'isolated', brief: 'Test isolated assignment.', isolated: true }],
  }, { agent: f.root, signal: new AbortController().signal })
  assert.match(result, /Isolated worktrees are based on the session cwd/)
  assert.match(result, /reassign with cwd=<checkout path>/)
})

test('isolated assignment without the worktree tool keeps the existing error', async () => {
  const f = toolHarness('rc')
  f.enable()
  f.activate()
  await assert.rejects(f.tool('swarm_assign', f.root).execute({
    workers: [{ name: 'isolated', brief: 'Test isolated assignment.', isolated: true }],
  }, { agent: f.root, signal: new AbortController().signal }), {
    message: 'Enable DSH’s worktree bundle or assign an existing isolated checkout with cwd.',
  })
})

test('isolated checkout guard explains the session cwd cause and recovery', () => {
  const f = toolHarness('rc')
  f.activate()
  f.isolateWorker()
  const message = f.guard('swarm_report', f.worker)
  assert.match(message, /Isolated worktrees are based on the session cwd/)
  assert.match(message, /report this to @coordinator and request reassignment with cwd=<checkout path>/)
})

// 0.9.70 解读助理：只读双门。第一道门——工具可见性：只有 swarm_board 可见，一切写工具不可见。
for (const channel of ['rc', 'alpha']) {
  test(channel + ': narrator only sees swarm_board and every write tool is invisible', () => {
    const f = toolHarness(channel)
    f.activate()
    assert.ok(f.tool('swarm_board', f.narrator), 'narrator can read the board')
    for (const name of ['swarm_post', 'swarm_assign', 'swarm_report', 'swarm_review', 'swarm_manage', 'swarm_finish']) {
      assert.ok(!f.tool(name, f.narrator), name + ' must be invisible to the narrator')
    }
    assert.ok(f.tool('swarm_post', f.worker), 'a worker still sees swarm_post')
  })
}

test('guard rejects every narrator tool call except swarm_board, including native tools', () => {
  const f = toolHarness('rc')
  f.activate()
  assert.equal(f.guard('swarm_board', f.narrator), undefined, 'swarm_board 放行')
  for (const name of ['swarm_post', 'bash', 'read', 'write', 'send_message', 'subagent', 'wait_agent', 'run_code']) {
    const message = f.guard(name, f.narrator)
    assert.ok(typeof message === 'string' && /read-only Whale Pod narrator/.test(message),
      name + ' must be denied for the narrator with the read-only reason')
  }
  // 其他角色不受这道门影响
  assert.equal(f.guard('bash', f.worker), undefined)
  assert.match(f.guard('send_message', f.worker), /Whale Pod board for delegation/)
})

test('narrator system prompt spells out the read-only contract', () => {
  const f = toolHarness('rc')
  f.activate()
  const prompt = f.prompt(f.narrator)
  assert.match(prompt, /You are @assistant, the Whale Pod narrator/)
  assert.match(prompt, /swarm_board is the only tool you have/)
  assert.match(prompt, /引用帖子编号|Quote post numbers/)
  assert.match(prompt, /讨论板上未记录，无法判断/)
  assert.match(prompt, /never[\s\S]*infer[\s\S]*from a "pass" verdict/)
  assert.match(prompt, /do not call any tool other than swarm_board/)
})

// 1.0.3 产品口径（用户确认）：空板协调者可以先用 read/glob/grep/read_image 了解任务、写准 brief，
// 但读完后仍必须 swarm_assign 派工；写文件、改代码、shell、联网与实现仍一律拒绝。
// 这里用原生 root（直接工具目录包含具体工具）；PTC root 只暴露 run_code 的情况见下方回归。
test('coordinator guard: with no retained worker only coordination, meta and read-only scoping tools are allowed (native root)', () => {
  const f = toolHarness('rc')
  f.activate()
  for (const name of ['swarm_board', 'swarm_assign', 'swarm_post', 'timeline_tasks', 'ask_user_question',
    'present', 'list_subagent_models', 'list_agents', 'get_goal', 'update_goal', 'create_goal',
    'read', 'glob', 'grep', 'read_image']) {
    assert.equal(f.guard(name, f.root), undefined, name + ' must be allowed for the coordinator before staffing')
  }
  for (const name of ['web_search', 'web_fetch', 'bash', 'pwsh', 'niubash', 'write', 'edit',
    'apply_patch', 'str_replace_editor', 'cua_run_code', 'enter_worktree']) {
    const message = f.guard(name, f.root)
    assert.ok(typeof message === 'string' && /swarm_assign now to staff worker\(s\)/.test(message),
      name + ' must be denied for the unstaffed coordinator with swift-staffing guidance')
    assert.match(message, /Do not answer it yourself/)
    assert.match(message, /read, glob, grep and read_image/, name + ' denial explains the only empty-board exception')
  }
  // 原生 root 没有 PTC 程序入口：run_code 仍被拒绝；仅当直接目录全是程序入口时放行（见下方回归）。
  assert.match(f.guard('run_code', f.root), /swarm_assign now to staff worker\(s\)/)
  // 既有 bypass 保持原样并补上漏拦：send_message/session_send_message/subagent/team_task_* 都回到鲸群板。
  assert.match(f.guard('send_message', f.root), /Whale Pod board for delegation/)
  assert.match(f.guard('session_send_message', f.root), /Whale Pod board for delegation/)
  assert.match(f.guard('subagent', f.root), /Whale Pod board for delegation/)
  for (const name of ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update']) {
    assert.match(f.guard(name, f.root), /Whale Pod board for delegation/, name + ' must go through the board, not agent-team')
  }
})

test('coordinator guard: a killed worker does not count as retained staff', () => {
  const f = toolHarness('rc')
  f.activate()
  f.staffWorker({ state: 'killed' })
  // 空板只读放行只用于了解任务；执行/联网/写文件仍按空板规则拒绝。
  assert.equal(f.guard('read', f.root), undefined, 'empty-board scoping read is allowed even when only a killed worker exists')
  assert.match(f.guard('web_search', f.root), /swarm_assign now to staff worker\(s\)/)
  assert.match(f.guard('write', f.root), /swarm_assign now to staff worker\(s\)/)
})

test('coordinator guard: with a retained worker, reads and shell stay available for landing but direct file edits are denied', () => {
  const f = toolHarness('rc')
  f.activate()
  f.staffWorker()
  for (const name of ['read', 'pwsh', 'bash', 'niubash', 'swarm_board', 'swarm_assign', 'timeline_tasks', 'present']) {
    assert.equal(f.guard(name, f.root), undefined, name + ' stays available to the staffed coordinator for reading/landing')
  }
  for (const name of ['write', 'edit', 'apply_patch', 'str_replace_editor']) {
    const message = f.guard(name, f.root)
    assert.ok(typeof message === 'string' && /do not modify files yourself/.test(message),
      name + ' must be denied for the coordinator even after workers exist')
    assert.match(message, /swarm_assign/)
  }
  // worker 照常：这道守卫只针对 coordinator，不改变 worker/verifier/auditor 的现有行为。
  assert.equal(f.guard('read', f.worker), undefined)
  assert.equal(f.guard('write', f.worker), undefined)
  assert.equal(f.guard('bash', f.worker), undefined)
  // 解读助理只读硬门保持不变。
  assert.match(f.guard('read', f.narrator), /read-only Whale Pod narrator/)
  assert.match(f.guard('write', f.narrator), /read-only Whale Pod narrator/)
})

// 1.0.2 PTC 空板死锁：PTC preset 下模型唯一能直接调用的是 run_code，swarm_assign 等只是程序内
// 绑定。宿主对每个嵌套调用仍以真实工具名重跑 tools/pre-execute、审批与 ctx.tools.guard（见
// @deepseek-ai/dsh-tool-registry-ptc 的 ptc.ts 与 README），所以空板协调者必须能进 outer run_code，
// 由内层调用的真实工具名继续接受同一份守卫。1.0.3 起内层只读四项按真实工具名放行。
test('coordinator guard: PTC empty board allows outer run_code to reach swarm_assign, allows inner reads, and still denies inner work tools', async () => {
  const f = toolHarness('rc')
  f.enable()
  f.activate()
  f.setDirectTools([{ name: 'run_code' }])
  // 外层 run_code 放行，且 guard 真的询问了宿主该 Agent 的直接工具目录。
  assert.equal(f.guard('run_code', f.root), undefined, 'PTC outer run_code must pass the empty-board guard')
  assert.ok(f.directQueries() > 0, 'guard must consult ctx.tools.getAll(agent) before allowing run_code')
  assert.equal(f.directScope(), f.root, 'the catalog query must be scoped to the calling coordinator agent')
  // 模拟 run_code 程序内通过 tools.swarm_assign 等发起的嵌套调用：各自以真实工具名进入 guard。
  for (const name of ['swarm_assign', 'swarm_board', 'swarm_post', 'timeline_tasks', 'ask_user_question', 'present',
    'read', 'glob', 'grep', 'read_image']) {
    assert.equal(f.guard(name, f.root), undefined, 'inner ' + name + ' must stay allowed for the coordinator')
  }
  // 内层写/执行/联网工具仍被空板白名单拒绝，不因 outer run_code 放行而松开。
  for (const name of ['web_search', 'web_fetch', 'bash', 'pwsh', 'niubash', 'write', 'edit',
    'apply_patch', 'str_replace_editor', 'cua_run_code', 'enter_worktree']) {
    const message = f.guard(name, f.root)
    assert.ok(typeof message === 'string' && /swarm_assign now to staff worker\(s\)/.test(message),
      name + ' must remain denied inside a PTC program before staffing')
    assert.match(message, /Do not answer it yourself/)
  }
  // 内层 swarm_assign 真正执行可以创建首位 worker（不是只断言 guard 常量）。
  assert.equal(f.guard('swarm_assign', f.root), undefined)
  const assigned = await f.tool('swarm_assign', f.root).execute({
    workers: [{ name: 'onboard', brief: 'Read the repository and report the onboarding facts.' }],
    verify: 'self',
    no_repo_reason: 'unit test harness does not create files',
  }, { agent: f.root, signal: new AbortController().signal })
  assert.match(assigned, /Assigned @onboard/)
  // (c) 一旦有 worker，旧契约不变：read/shell 可落地，write/edit/apply_patch 仍拒；worker/narrator 不变。
  f.staffWorker()
  for (const name of ['read', 'pwsh', 'bash', 'niubash', 'swarm_board', 'swarm_assign', 'timeline_tasks', 'present', 'run_code']) {
    assert.equal(f.guard(name, f.root), undefined, name + ' stays available to the staffed coordinator')
  }
  for (const name of ['write', 'edit', 'apply_patch', 'str_replace_editor']) {
    const message = f.guard(name, f.root)
    assert.ok(typeof message === 'string' && /do not modify files yourself/.test(message),
      name + ' must still be denied for the coordinator after workers exist')
    assert.match(message, /swarm_assign/)
  }
  assert.equal(f.guard('read', f.worker), undefined)
  assert.equal(f.guard('write', f.worker), undefined)
  assert.match(f.guard('read', f.narrator), /read-only Whale Pod narrator/)
})

test('coordinator guard: program catalogs with several program entries allow outer run_code, mixed or abnormal catalogs stay denied', () => {
  const f = toolHarness('rc')
  f.activate()
  // 原生 root：目录是本轮注册的具体工具（含 swarm_*），不是 PTC 程序入口。
  assert.match(f.guard('run_code', f.root), /swarm_assign now to staff worker\(s\)/)
  // PTC 下并存的程序入口（例如 cua_run_code）不能再让守卫把空板协调者锁死。
  for (const catalog of [
    [{ name: 'run_code' }, { name: 'cua_run_code' }],
    [{ name: 'cua_run_code' }, { name: 'run_code' }],
    [{ name: 'run_code' }],
  ]) {
    f.setDirectTools(catalog)
    assert.equal(f.guard('run_code', f.root), undefined,
      'all-program-entry catalog must allow outer run_code: ' + catalog.map(item => item.name).join(','))
    // 内层真实工具仍按名字重入 guard：程序入口放行不代表 read 以外的具体工具也放行。
    assert.match(f.guard('cua_run_code', f.root), /swarm_assign now to staff worker\(s\)/,
      'inside a program, cua_run_code is still an inner work tool and stays denied')
    assert.match(f.guard('write', f.root), /swarm_assign now to staff worker\(s\)/)
  }
  // 混合目录（除程序入口外还有其他直接工具）不满足“所有入口都是程序入口”。
  for (const catalog of [
    [{ name: 'run_code' }, { name: 'swarm_assign' }],
    [{ name: 'run_code' }, { name: 'read' }],
    [{ name: 'run_code' }, { name: 'run_code' }],
    [],
    [{ name: 'other_program_tool' }],
    [{ name: 'run_code' }, {}],
    null,
  ]) {
    f.setDirectTools(catalog)
    const message = f.guard('run_code', f.root)
    assert.ok(typeof message === 'string' && /swarm_assign now to staff worker\(s\)/.test(message),
      'run_code must stay denied for abnormal/mixed catalog ' + (Array.isArray(catalog) ? catalog.map(item => item?.name).join(',') : String(catalog)))
  }
  // 宿主目录查询失败时 fail closed，绝不因探测异常而放行。
  f.setDirectTools(() => { throw new Error('tool registry unavailable') })
  assert.match(f.guard('run_code', f.root), /swarm_assign now to staff worker\(s\)/)
  // 被杀掉的 worker 不算 retained：PTC 外层仍可尝试派工，但内层写/执行工具继续被拒。
  const p = toolHarness('rc')
  p.activate()
  p.setDirectTools([{ name: 'run_code' }])
  p.staffWorker({ state: 'killed' })
  assert.equal(p.guard('run_code', p.root), undefined, 'PTC outer run_code remains the bootstrap path when only a killed worker exists')
  assert.match(p.guard('write', p.root), /swarm_assign now to staff worker\(s\)/)
  assert.equal(p.guard('read', p.root), undefined, 'empty-board scoping read remains allowed when only a killed worker exists')
})

// P1-2：PTC 直接根只有程序入口，ctx.tools.get('enter_worktree', root) 找不到真实注册；
// 必须优先用 getRegistration()，否则 isolated:true 在 PTC 下被误判成「没有 worktree 插件」。
test('isolated assignment resolves enter_worktree through getRegistration when the PTC root hides it from get', async () => {
  const f = toolHarness('rc')
  f.enable()
  f.activate()
  f.setDirectTools([{ name: 'run_code' }])
  f.setWorktreeRegistration(true)
  // get() 仍返回 undefined（PTC 直接根只有 run_code），只有 getRegistration() 能看到真实注册。
  const result = await f.tool('swarm_assign', f.root).execute({
    workers: [{ name: 'isolated', brief: 'Test isolated assignment.', isolated: true }],
  }, { agent: f.root, signal: new AbortController().signal })
  assert.match(result, /Isolated worktrees are based on the session cwd/)
  assert.match(result, /reassign with cwd=<checkout path>/)
})

// P2-2：no_repo_reason 在 swarm_assign 校验通过后必须真的落板（@system notice），
// 且追加在 posts 末尾、不改变 plan() 已算好的 brief 编号。
test('swarm_assign records no_repo_reason as a system notice without renumbering briefs', async () => {
  const f = toolHarness('rc')
  f.enable()
  f.activate()
  const reason = 'read-only research round, no files changed'
  await f.tool('swarm_assign', f.root).execute({
    workers: [{ name: 'scout', brief: 'Inspect the repository and report the facts.' }],
    verify: 'self',
    no_repo_reason: reason,
  }, { agent: f.root, signal: new AbortController().signal })
  const delta = f.published.at(-1)
  const worker = delta.add.find(member => member.name === 'scout')
  assert.equal(worker.briefNo, 1, 'brief numbering stays based on the brief posts only')
  const notice = delta.posts.at(-1)
  assert.equal(notice.from, 'system')
  assert.equal(notice.kind, 'notice')
  assert.match(notice.text, /No-repository round: read-only research round, no files changed/)
  assert.equal(delta.posts.filter(post => post.from === 'system' && post.kind === 'notice').length, 1)
  assert.equal(delta.posts.findIndex(post => post.fact?.type === 'brief'), 0, 'the brief post still comes first')
})
