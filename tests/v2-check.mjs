import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '..')
const FIXTURE_PRESETS = path.join(HERE, 'fixtures', 'presets.fixture.json')

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-tools') return { url: pathToFileURL(path.join(HERE, 'stubs', 'dsh-tools.mjs')).href, shortCircuit: true }
    if (specifier === '@deepseek-ai/dsh-llm') return { url: pathToFileURL(path.join(HERE, 'stubs', 'dsh-llm.mjs')).href, shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

const auto = await import(pathToFileURL(path.join(PLUGIN, 'src', 'auto.js')).href)
const presets = await import(pathToFileURL(path.join(PLUGIN, 'src', 'presets.js')).href)
const options = await import(pathToFileURL(path.join(PLUGIN, 'src', 'options.js')).href)
const failure = await import(pathToFileURL(path.join(PLUGIN, 'src', 'failure.js')).href)
const boardMod = await import(pathToFileURL(path.join(PLUGIN, 'src', 'board.js')).href)
const runtimeMod = await import(pathToFileURL(path.join(PLUGIN, 'src', 'runtime.js')).href)
const toolsMod = await import(pathToFileURL(path.join(PLUGIN, 'src', 'tools.js')).href)
const deliveryMod = await import(pathToFileURL(path.join(PLUGIN, 'src', 'delivery.js')).href)
const configMod = await import(pathToFileURL(path.join(PLUGIN, 'src', 'config.js')).href)

const results = []
async function check(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log('PASS ' + name)
  } catch (error) {
    results.push({ name, ok: false, error })
    console.log('FAIL ' + name + ': ' + String(error?.stack ?? error))
  }
}
const userMessage = text => ({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function createHarness({ modeEnabled = true, config = {}, presetsFile = '' } = {}) {
  const logs = []
  const toolsMap = new Map()
  const visibilityMap = new Map()
  const sections = new Map()
  const steered = []
  const followups = []
  const activations = []
  const states = new Map()
  let seq = 0
  let root
  const projectionHandle = {
    stateOf(session) {
      const id = session?.header?.id ?? session?.id
      if (!states.has(id)) states.set(id, boardMod.projection.init({ id }, 0))
      return states.get(id)
    },
  }
  const appendRecord = (session, type, data) => {
    const id = session?.header?.id ?? session?.id
    const state = projectionHandle.stateOf(session)
    states.set(id, boardMod.projection.apply(state, { type, ignorable: true, seq: ++seq, data, time: Date.now() }))
  }
  const agents = new Map()
  const ctx = {
    agents: { get: id => agents.get(id), list: () => [...agents.values()] },
    logger: { warn: (...args) => logs.push(args.map(String).join(' ')), info() {}, debug() {} },
    subagents: {
      rootOf: () => root,
      getProvider: () => 'spawn',
      resolveMaxDepth: () => 3,
      sendMessage: async () => ({}),
      startActivation: async options => { activations.push(options); return { result: Promise.resolve(), dispose: async () => {} } },
      interrupt: () => {},
      prompt: async () => ({ messageId: 'm' }),
    },
    sessions: { flush: async () => {} },
    tools: { register: (tool, options) => { toolsMap.set(tool.name, tool); visibilityMap.set(tool.name, options?.when) },
      guard: () => {}, get: () => undefined },
    systemPrompt: { section: section => sections.set(section.name, section), getSectionOrder: () => 1 },
    get: name => (name === 'workingDirectory' ? { get: () => PLUGIN } : undefined),
    llm: { listModels: async () => [{ id: 'm1' }], resolveCallConfig: async () => ({}), listProviders: async () => [] },
  }
  root = {
    id: 'root-1',
    session: { header: { id: 'root-1', origin: 'root' }, id: 'root-1' },
    model: { current: () => ({ provider: 'p', model: 'm1' }), select: () => {} },
    status: 'idle',
    steer: msg => steered.push(msg),
    followup: msg => followups.push(msg),
    cancel: () => {},
  }
  agents.set(root.id, root)
  const configNow = { quietMs: 30000, autoAssign: true, blockedModels: [], maxWorkersPerRound: 8,
    presets_file: presetsFile, rules: [], ...config }
  const rt = new runtimeMod.SwarmRuntime(ctx, projectionHandle, configNow.quietMs, appendRecord, () => configNow)
  rt.noReportGraceMs = 60000
  let enabled = modeEnabled
  const savedMode = []
  const mode = { enabled: () => enabled,
    save: (session, value) => { savedMode.push({ session, value }); enabled = value; return true } }
  const autoStart = new auto.SwarmAutoStart({ rt, mode, config: () => configNow })
  toolsMod.registerSwarmTools(ctx, rt, { mode, auto: autoStart })
  const addChild = memberId => {
    const child = {
      id: memberId,
      session: { header: { id: memberId, origin: 'subagent', parentSession: 'root-1' } },
      status: 'idle',
      model: { current: () => ({ provider: 'p', model: 'm1' }), select: () => {} },
    }
    agents.set(memberId, child)
    return child
  }
  const callTool = async (name, args, agent = root) => {
    const tool = toolsMap.get(name)
    assert.ok(tool, 'tool registered: ' + name)
    return tool.execute(args, { agent, signal: new AbortController().signal })
  }
  const isVisible = (name, agent = root) => {
    const when = visibilityMap.get(name)
    return typeof when === 'function' ? !!when({ agent }) : toolsMap.has(name)
  }
  return { ctx, rt, mode, auto: autoStart, root, agents, toolsMap, visibilityMap, sections, steered, followups, activations,
    logs, configNow, addChild, callTool, isVisible, savedMode, setMode: value => { enabled = value } }
}

// ---------- 1) trigger words ----------
await check('trigger: hit/miss', async () => {
  for (const word of auto.TRIGGER_WORDS) assert.equal(auto.hasTrigger('前缀 ' + word + ' 后缀'), true, word)
  assert.equal(auto.hasTrigger('派个SUB 做一下'), true)
  assert.equal(auto.hasTrigger('派 sub 做一下'), true)
  assert.equal(auto.hasTrigger('帮我看看这个 bug'), false)
  assert.equal(auto.hasTrigger('普通消息'), false)
})

await check('trigger: strip from objective', async () => {
  assert.equal(auto.stripTriggerWords('鲸群出动：帮我修复登录'), '帮我修复登录')
  assert.equal(auto.stripTriggerWords('帮我 派sub 修复登录'), '帮我 修复登录')
  assert.equal(auto.stripTriggerWords('出动鲸群 做页面'), '做页面')
  assert.equal(auto.stripTriggerWords('派个sub，整理文档'), '整理文档')
})

await check('trigger: ordinary message never opens a board (even with mode on)', async () => {
  const h = createHarness({ modeEnabled: true })
  await h.auto.maybeStart(h.root, userMessage('帮我看看这个 bug'))
  assert.equal(h.rt.board(h.root), null)
  assert.equal(h.activations.length, 0)
})

await check('trigger: /swarm manual path is not consumed by auto start', async () => {
  const h = createHarness({ modeEnabled: true })
  await h.auto.maybeStart(h.root, userMessage('/swarm 做一件事'))
  assert.equal(h.rt.board(h.root), null)
})

await check('trigger: message with trigger opens board when mode is on and strips objective/title', async () => {
  const h = createHarness({ modeEnabled: true })
  await h.auto.maybeStart(h.root, userMessage('鲸群出动：帮我修复登录'))
  const board = h.rt.board(h.root)
  assert.ok(board, 'board opened by trigger word')
  assert.equal(board.phase, 'active')
  assert.equal(board.objective, '帮我修复登录')
  assert.equal(board.title, '帮我修复登录')
  assert.ok(!board.objective.includes('鲸群出动'))
  assert.ok(!board.title.includes('鲸群出动'))
})

await check('trigger: bare trigger still opens a board', async () => {
  const h = createHarness({ modeEnabled: true })
  await h.auto.maybeStart(h.root, userMessage('派sub'))
  const board = h.rt.board(h.root)
  assert.ok(board)
  assert.equal(board.phase, 'active')
  assert.equal(board.objective, '派sub')
})

await check('mode: trigger words do not auto-open a board when mode is off', async () => {
  for (const word of auto.TRIGGER_WORDS) {
    const h = createHarness({ modeEnabled: false })
    await h.auto.maybeStart(h.root, userMessage(word + '：帮我修复登录'))
    assert.equal(h.rt.board(h.root), null, word + ' must not open a board with mode off')
    assert.equal(h.activations.length, 0, word + ' must not activate workers with mode off')
  }
})

await check('mode: swarm_mode queries and toggles the session switch via mode.save', async () => {
  const h = createHarness({ modeEnabled: false })
  assert.match(await h.callTool('swarm_mode', {}), /Whale Pod mode is OFF for this session\./)
  assert.match(await h.callTool('swarm_mode', { status: true }), /Whale Pod mode is OFF for this session\./)
  assert.equal(h.savedMode.length, 0, 'querying never saves')
  const on = await h.callTool('swarm_mode', { enabled: true })
  assert.match(on, /Whale Pod mode is now ON for this session\./)
  assert.equal(h.mode.enabled(), true)
  assert.equal(h.savedMode.length, 1)
  assert.equal(h.savedMode[0].session, h.root.session)
  assert.equal(h.savedMode[0].value, true)
  assert.match(await h.callTool('swarm_mode', {}), /Whale Pod mode is ON for this session\./)
  const off = await h.callTool('swarm_mode', { enabled: false })
  assert.match(off, /Whale Pod mode is now OFF for this session\./)
  assert.equal(h.mode.enabled(), false)
  assert.equal(h.savedMode.length, 2)
  assert.equal(h.savedMode[1].value, false)
})

await check('mode: swarm_mode visible to root lead when mode off, unavailable to workers/subagents', async () => {
  const h = createHarness({ modeEnabled: false })
  assert.equal(h.isVisible('swarm_mode', h.root), true, 'root lead sees swarm_mode with mode off')
  assert.equal(h.isVisible('swarm_assign', h.root), false, 'swarm_assign still gated by mode')
  assert.equal(h.isVisible('swarm_open', h.root), false, 'swarm_open still gated by mode')
  const sub = h.addChild('sub-1')
  assert.equal(h.isVisible('swarm_mode', sub), false, 'subagent cannot see swarm_mode')
  await assert.rejects(() => h.callTool('swarm_mode', { enabled: true }, sub), /unavailable to this swarm member/i)
  assert.equal(h.mode.enabled(), false, 'subagent call must not flip mode')
  h.setMode(true)
  await h.callTool('swarm_assign', { title: 'T', no_repo_reason: 'fixture round needs no repository',
    workers: [{ name: 'w1', brief: 'a' }] })
  const board = h.rt.board(h.root)
  const worker = board.members.find(m => m.name === 'w1')
  const child = h.addChild(worker.id)
  assert.equal(h.isVisible('swarm_mode', child), false, 'worker cannot see swarm_mode')
  await assert.rejects(() => h.callTool('swarm_mode', { enabled: false }, child), /unavailable to this swarm member/i)
  assert.equal(h.mode.enabled(), true, 'worker call must not flip mode')
  assert.equal(h.isVisible('swarm_mode', h.root), true, 'root lead still sees swarm_mode during an active round')
})

await check('mode: after swarm_mode enables, swarm_assign and swarm_open can dispatch', async () => {
  const h = createHarness({ modeEnabled: false })
  assert.equal(h.isVisible('swarm_assign', h.root), false)
  await h.callTool('swarm_mode', { enabled: true })
  assert.equal(h.isVisible('swarm_assign', h.root), true, 'swarm_assign visible after enabling mode')
  assert.equal(h.isVisible('swarm_open', h.root), true, 'swarm_open visible after enabling mode')
  const out = await h.callTool('swarm_assign', { title: '开关后派工', no_repo_reason: 'fixture round needs no repository',
    workers: [{ name: 'w1', brief: '做点事' }] })
  assert.match(out, /^Opened Whale Pod and assigned .*@w1/)
  const board = h.rt.board(h.root)
  assert.equal(board.phase, 'active')
  assert.equal(board.title, '开关后派工')
  const h2 = createHarness({ modeEnabled: false })
  await h2.callTool('swarm_mode', { enabled: true })
  const opened = await h2.callTool('swarm_open', { title: '开关后开板', objective: '目标' })
  assert.match(opened, /Opened Whale Pod/)
  assert.equal(h2.rt.board(h2.root).phase, 'active')
})

// ---------- 2) coordinator proactive open ----------
await check('open: coordinator opens board via swarm_assign without trigger word', async () => {
  const h = createHarness({ modeEnabled: true })
  h.rt.noteUserMessage(h.root.session, userMessage('请把登录页修好'))
  const out = await h.callTool('swarm_assign', {
    title: '登录修复',
    no_repo_reason: 'fixture round needs no repository',
    workers: [{ name: 'w1', brief: '修复登录页', owns: ['src/login.js'],
      acceptance: [{ command: 'echo ok', expect: 'ok' }] }],
  })
  assert.match(out, /^Opened Whale Pod and assigned .*@w1/)
  const board = h.rt.board(h.root)
  assert.ok(board)
  assert.equal(board.phase, 'active')
  assert.equal(board.objective, '请把登录页修好')
  assert.equal(board.title, '登录修复')
  assert.ok(board.members.some(m => m.name === 'w1' && m.role === 'worker'))
  assert.ok(board.members.some(m => m.role === 'verifier'))
  assert.ok(h.activations.some(item => item.label === '@w1'))
})

await check('open: swarm_assign without mode + no board is refused', async () => {
  const h = createHarness({ modeEnabled: false })
  await assert.rejects(
    () => h.callTool('swarm_assign', { title: 'X', no_repo_reason: 'fixture round needs no repository',
      workers: [{ name: 'w1', brief: 'do x' }] }),
    /unavailable to this swarm member/i)
  assert.equal(h.rt.board(h.root), null)
})

await check('open: swarm_open tool opens board directly', async () => {
  const h = createHarness({ modeEnabled: true })
  const out = await h.callTool('swarm_open', { title: '手动开板', objective: '做一个原型' })
  assert.match(out, /Opened Whale Pod/)
  const board = h.rt.board(h.root)
  assert.equal(board.phase, 'active')
  assert.equal(board.title, '手动开板')
  assert.equal(board.objective, '做一个原型')
})

await check('open: second swarm_assign reuses the active board', async () => {
  const h = createHarness({ modeEnabled: true })
  await h.callTool('swarm_assign', { title: 'T', no_repo_reason: 'fixture round needs no repository',
    workers: [{ name: 'w1', brief: 'a' }] })
  const first = h.rt.board(h.root)
  const out = await h.callTool('swarm_assign', { no_repo_reason: 'fixture round needs no repository',
    workers: [{ name: 'w2', brief: 'b' }] })
  assert.match(out, /^Assigned .*@w2/)
  const board = h.rt.board(h.root)
  assert.equal(board.id, first.id)
  assert.equal(board.objective, first.objective)
  assert.ok(board.members.some(m => m.name === 'w1'))
  assert.ok(board.members.some(m => m.name === 'w2'))
})

// ---------- 3) stable system prompt ----------
await check('prompt: coordinator text identical idle/active and ignores roundNote', async () => {
  const h = createHarness({ modeEnabled: true })
  const section = h.sections.get('agy-swarm:role')
  assert.ok(section, 'agy-swarm:role section registered')
  const idle = section.text({ agent: h.root })
  assert.match(idle, /You coordinate this Whale Pod/)
  await h.callTool('swarm_open', { title: '稳定测试', objective: '目标A' })
  const active = section.text({ agent: h.root })
  assert.equal(active, idle)
  const board = h.rt.board(h.root)
  h.rt.roundNotes.set(board.id, 'DYNAMIC-ROUND-NOTE-XYZ')
  await h.callTool('swarm_assign', { no_repo_reason: 'fixture round needs no repository',
    workers: [{ name: 'w1', brief: '任务一' }] })
  const withNote = section.text({ agent: h.root })
  assert.equal(withNote, idle)
  assert.ok(!withNote.includes('DYNAMIC-ROUND-NOTE-XYZ'))
  assert.ok(!withNote.includes('retained workers'))
  const boardOut = await h.callTool('swarm_board', {})
  assert.ok(boardOut.includes('Round note:'))
  assert.ok(boardOut.includes('DYNAMIC-ROUND-NOTE-XYZ'))
})

await check('prompt: worker role text stable across checkout and round close', async () => {
  const h = createHarness({ modeEnabled: true })
  await h.callTool('swarm_assign', { title: 'W', no_repo_reason: 'fixture round needs no repository',
    workers: [{ name: 'w1', brief: '任务一' }] })
  const board = h.rt.board(h.root)
  const worker = board.members.find(m => m.name === 'w1')
  const child = h.addChild(worker.id)
  const section = h.sections.get('agy-swarm:role')
  const before = section.text({ agent: child })
  assert.match(before, /You are @w1, a Whale Pod worker\./)
  h.rt.change(h.root, board.id, { update: [{ id: worker.id, checkout: {
    path: 'C:/wt/w1', branch: 'pod/w1', baseCommit: 'abc1234', repositoryRoot: 'C:/repo' } }] })
  const after = section.text({ agent: child })
  assert.equal(after, before)
  const coordBefore = section.text({ agent: h.root })
  h.rt.close(h.root, h.rt.board(h.root), { phase: 'stopped', posts: [boardMod.note('system', [], 'notice', 'done')] })
  const afterClose = section.text({ agent: child })
  assert.equal(afterClose, before)
  assert.equal(section.text({ agent: h.root }), coordBefore)
})

// ---------- 4) failure feedback ----------
await check('failure: worker run error posts notice, records stage/error/partial, wakes coordinator', async () => {
  const h = createHarness({ modeEnabled: true })
  await h.callTool('swarm_assign', { title: 'F', no_repo_reason: 'fixture round needs no repository',
    workers: [{ name: 'w1', brief: '任务一' }] })
  await sleep(10)
  let board = h.rt.board(h.root)
  const w1 = board.members.find(m => m.name === 'w1')
  h.rt.onStart({ id: w1.id, parentSessionId: 'root-1', runId: 'run-1' })
  h.rt.onEnd({ id: w1.id, parentSessionId: 'root-1', runId: 'run-1', stopReason: 'error', error: { message: 'boom' } })
  await sleep(40)
  board = h.rt.board(h.root)
  const now = board.members.find(m => m.id === w1.id)
  assert.equal(now.state, 'paused')
  assert.ok(now.fault.includes('boom'))
  const notice = board.posts.findLast(p => p.kind === 'notice' && p.text.includes('@w1 failed at run'))
  assert.ok(notice, 'failure notice posted')
  assert.ok(notice.to.includes('coordinator'))
  assert.ok(notice.text.includes('error: boom'))
  assert.ok(notice.text.includes('partial artifacts:'))
  assert.ok(notice.to.includes('coordinator'))
  assert.ok(h.steered.some(m => JSON.stringify(m.content).includes('@w1 failed at run')), 'coordinator was steered')
})

await check('failure: interrupts announced each attempt, capped at 3, then paused with artifacts', async () => {
  assert.equal(runtimeMod.HOST_INTERRUPT_RETRIES, 3)
  assert.equal(failure.FAILURE_RETRY_LIMIT, 3)
  const h = createHarness({ modeEnabled: true })
  await h.callTool('swarm_assign', { title: 'I', no_repo_reason: 'fixture round needs no repository',
    workers: [{ name: 'w2', brief: '任务二' }] })
  await sleep(10)
  let board = h.rt.board(h.root)
  const w2 = board.members.find(m => m.name === 'w2')
  h.rt.change(h.root, board.id, { update: [{ id: w2.id, checkout: {
    path: 'C:/wt/w2', branch: 'pod/w2', baseCommit: 'abc1234', repositoryRoot: 'C:/repo' } }] })
  for (let i = 1; i <= 3; i++) {
    h.rt.onEnd({ id: w2.id, parentSessionId: 'root-1', runId: 't' + i, stopReason: 'timeout' })
    await sleep(20)
    board = h.rt.board(h.root)
    const notice = board.posts.findLast(p => p.kind === 'notice' && p.text.includes('@w2 interrupted by the Host'))
    assert.ok(notice, 'attempt ' + i + ' notice')
    assert.ok(notice.text.includes('attempt ' + i + '/3'), notice.text)
    assert.ok(notice.text.includes('partial artifacts:'))
    assert.ok(notice.text.includes('worktree C:/wt/w2'))
    assert.ok(notice.text.includes('branch pod/w2'))
    assert.equal(board.members.find(m => m.id === w2.id).state, 'waiting')
  }
  h.rt.onEnd({ id: w2.id, parentSessionId: 'root-1', runId: 't4', stopReason: 'timeout' })
  await sleep(30)
  board = h.rt.board(h.root)
  assert.equal(board.members.find(m => m.id === w2.id).state, 'paused')
  const finalNotice = board.posts.findLast(p => p.kind === 'notice' && p.text.includes('@w2 failed after 3/3 attempts at run'))
  assert.ok(finalNotice, 'final failure notice')
  assert.ok(finalNotice.text.includes('host-cancelled timeout'))
  assert.ok(finalNotice.text.includes('worktree C:/wt/w2'))
  const interruptCount = board.posts.filter(p => p.text.includes('@w2 interrupted by the Host')).length
  assert.equal(interruptCount, 3, 'retry attempts are announced, not silent')
})

await check('failure: completed worker without report triggers notice + monitor fallback', async () => {
  const h = createHarness({ modeEnabled: true })
  await h.callTool('swarm_assign', { title: 'R', no_repo_reason: 'fixture round needs no repository',
    workers: [{ name: 'w3', brief: '任务三' }] })
  await sleep(10)
  let board = h.rt.board(h.root)
  const w3 = board.members.find(m => m.name === 'w3')
  h.rt.onStart({ id: w3.id, parentSessionId: 'root-1', runId: 'nr1' })
  h.rt.onEnd({ id: w3.id, parentSessionId: 'root-1', runId: 'nr1', stopReason: 'completed' })
  await sleep(10)
  board = h.rt.board(h.root)
  assert.equal(board.members.find(m => m.id === w3.id).state, 'waiting')
  assert.equal(h.rt.checkNoReport(h.root, board.id, w3.id), true)
  await sleep(30)
  board = h.rt.board(h.root)
  const notice = board.posts.findLast(p => p.kind === 'notice' && p.text.includes('@w3 finished a run without submitting a report'))
  assert.ok(notice, 'missing report notice posted')
  assert.ok(notice.to.includes('coordinator'))
  assert.ok(notice.text.includes('stage: report-missing'))
  assert.ok(notice.text.includes('partial artifacts:'))
  assert.ok(h.steered.some(m => JSON.stringify(m.content).includes('@w3 finished a run without submitting a report')), 'coordinator was steered')
  assert.equal(h.rt.checkNoReport(h.root, board.id, w3.id), false, 'no duplicate notice')
  h.rt.quietMs = 5
  h.rt.monitor(h.root, board.id)
  await sleep(80)
  board = h.rt.board(h.root)
  const monitor = board.posts.findLast(p => p.kind === 'monitor')
  assert.ok(monitor, 'monitor fallback fired')
  assert.ok(monitor.text.includes('Missing reports'))
  assert.ok(monitor.text.includes('@w3'))
  h.rt.quietMs = 30000
})

await check('failure: hasCurrentReport / partialArtifacts helpers', async () => {
  assert.equal(failure.hasCurrentReport({ report: 0, briefNo: 5 }), false)
  assert.equal(failure.hasCurrentReport({ report: 4, briefNo: 5 }), false)
  assert.equal(failure.hasCurrentReport({ report: 6, briefNo: 5 }), true)
  assert.equal(failure.partialArtifacts({}), 'none recorded (no worktree checkout or cwd on the board)')
  assert.match(failure.partialArtifacts({ checkout: { path: 'C:/x', branch: 'b', baseCommit: 'c' } }), /worktree C:\/x \(branch b, base c\)/)
  assert.equal(configMod.normalizeConfig({ presets_file: FIXTURE_PRESETS }).presets_file, FIXTURE_PRESETS)
})

// ---------- 5) presets ----------
await check('presets: read/find/summary from external JSON', async () => {
  const data = presets.readPresets({ file: FIXTURE_PRESETS })
  assert.equal(data.exists, true)
  assert.equal(data.error, null)
  assert.equal(presets.findPreset(data.presets, 'developer').name, '开发工程师')
  assert.equal(presets.findPreset(data.presets, 'DEVELOPER').id, 'developer')
  assert.equal(presets.findPreset(data.presets, 'nope'), null)
  const summary = presets.presetSummary(data)
  assert.ok(summary.includes('developer'))
  assert.ok(summary.includes('tester'))
  assert.ok(summary.includes('p/m1 · high'))
})

await check('presets: swarm_assign injects defaults, duties/boundaries, and route', async () => {
  const h = createHarness({ modeEnabled: true, presetsFile: FIXTURE_PRESETS })
  const out = await h.callTool('swarm_assign', { title: 'P', no_repo_reason: 'fixture round needs no repository',
    workers: [{ name: 'w1', preset: 'developer', brief: '实现登录' }] })
  assert.match(out, /^Opened Whale Pod and assigned .*@w1/)
  const board = h.rt.board(h.root)
  const w1 = board.members.find(m => m.name === 'w1')
  assert.ok(w1.brief.includes('[Preset: developer · 开发工程师]'))
  assert.ok(w1.brief.includes('Duties:'))
  assert.ok(w1.brief.includes('- 实现功能'))
  assert.ok(w1.brief.includes('Boundaries:'))
  assert.ok(w1.brief.includes('- 只改 owns'))
  assert.ok(w1.brief.includes('Deliverables:'))
  assert.ok(w1.brief.includes('- 改动清单'))
  assert.ok(w1.brief.includes('Notes: fixture'))
  assert.ok(w1.brief.includes('Task brief:'))
  assert.ok(w1.brief.endsWith('实现登录'))
  assert.deepEqual(w1.route, { provider: 'p', model: 'm1', reasoningEffort: 'high' })
  assert.equal(w1.routeOrigin, 'explicit')
  assert.equal(w1.displayName, '开发工程师')
  const summary = await h.callTool('swarm_presets', {})
  assert.ok(summary.includes('developer'))
})

await check('presets: unknown preset fails clearly; presetBrief idempotent', async () => {
  const h = createHarness({ modeEnabled: true, presetsFile: FIXTURE_PRESETS })
  await assert.rejects(
    () => h.callTool('swarm_assign', { title: 'P', no_repo_reason: 'fixture round needs no repository',
      workers: [{ name: 'w1', preset: 'nope', brief: 'x' }] }),
    /Unknown preset "nope"\. Available presets: developer, tester/)
  assert.equal(h.rt.board(h.root), null)
  const data = presets.readPresets({ file: FIXTURE_PRESETS })
  const role = presets.findPreset(data.presets, 'developer')
  const once = presets.presetBrief(role, '任务')
  assert.equal(presets.presetBrief(role, once), once)
})

await check('presets: options.js derives TASK_TYPES/ROLES and real presets file works if present', async () => {
  const derived = options.configurationOptions({ presets_file: FIXTURE_PRESETS })
  assert.deepEqual(derived.roles.map(r => r.id), ['developer', 'tester'])
  assert.equal(derived.roles[0].label.zh, '开发工程师')
  assert.ok(derived.roles[0].brief.zh.includes('Duties: 实现功能'))
  assert.deepEqual(derived.roles[0].defaultModel, { provider: 'p', model: 'm1', reasoningEffort: 'high' })
  assert.equal(derived.taskTypes[0].id, 'engineering')
  assert.ok(derived.presetsSource.endsWith('presets.fixture.json'))
  const builtin = options.configurationOptions({ presets_file: path.join(HERE, 'fixtures', 'missing.json') })
  assert.ok(builtin.roles.some(r => r.id === 'developer'))
  assert.ok(builtin.taskTypes.length > 1)
  const real = presets.readPresets({})
  if (real.exists && real.presets) {
    assert.ok(Array.isArray(real.presets.roles) && real.presets.roles.length >= 10, 'real presets roles loaded')
    assert.ok(presets.findPreset(real.presets, 'developer'))
    console.log('INFO default presets file loaded: ' + real.path + ' (' + real.presets.roles.length + ' roles)')
  } else {
    console.log('INFO default presets file not present (optional): ' + real.path)
  }
})

// ---------- summary ----------
const failed = results.filter(r => !r.ok)
console.log('')
console.log('checks: ' + results.length + ', passed: ' + (results.length - failed.length) + ', failed: ' + failed.length)
if (failed.length) {
  for (const f of failed) console.log('  FAILED: ' + f.name)
  process.exit(1)
}
console.log('V2_CHECKS_OK')
