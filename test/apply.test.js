import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../index.js'
import { byName, plan, projection } from '../src/board.js'
import { MODE_EVENT, MODE_KEY, modeProjection } from '../src/mode.js'

/**
 * Wiring harness for the plugin entry: a Cordis-shaped Context records what the
 * plugin registers, without a Host store, provider catalog or browser client.
 */
function harness(t) {
  const inbox = [], warnings = [], registrations = [], commands = [], tools = [], listeners = {}
  const root = { id: 'root', session: { id: 'root', header: { id: 'root' } }, status: 'idle', inbox,
    model: { current: () => ({ provider: 'test', model: 'base' }) },
    steer: message => inbox.push(message), followup: message => inbox.push(message), cancel() {} }
  const child = { id: 'child', session: { id: 'child', header: { id: 'child', origin: 'subagent', parentSession: 'root' } }, inbox }
  const states = new Map()
  const ctx = {
    on(name, listener) { (listeners[name] ||= []).push(listener) },
    effect(create) { create() },
    plugin(service) { ctx.service = service },
    get() { return undefined },
    fiber: { entry: 'entry' },
    agents: { list: () => [root, child], get: id => id === 'root' ? root : id === 'child' ? child : undefined },
    sessions: { flush: async () => {} },
    logger: { warn: message => warnings.push(message) },
    llm: { listModels: async () => [{ id: 'base' }], resolveCallConfig: async route => route },
    subagents: { rootOf: agent => agent.session.header.origin === 'subagent' ? root : agent, getProvider: () => ({}),
      resolveMaxDepth: () => 1, async sendMessage() { return 'accepted' }, interrupt() {},
      async startActivation(spec) {
        return { childId: spec.childId, result: Promise.resolve({ stopReason: 'completed' }), dispose: async () => {} }
      } },
    sessionProjections: {
      async register(definition) {
        registrations.push(definition.key)
        states.set(definition.key, definition.init(root.session.header, 0))
        return { stateOf: session => states.get(definition.key) }
      },
    },
    commands: { register: command => commands.push(command) },
    tools: { register: tool => tools.push(tool), guard() {}, get() {} },
    systemPrompt: { section() {}, getSectionOrder() { return 100 } },
  }
  const emit = (session, event) => {
    for (const listener of listeners['session/event'] ?? []) listener(session, event)
  }
  const mode = enabled => {
    states.set(MODE_KEY, modeProjection.apply(states.get(MODE_KEY),
      { seq: 1, type: MODE_EVENT, data: { enabled } }))
  }
  t.after(() => {})
  return { ctx, root, child, inbox, warnings, registrations, commands, tools, listeners, emit, mode, states }
}

test('the plugin entry registers both projections, the command, the tools and the Session observers', async t => {
  const f = harness(t)
  const returned = await apply(f.ctx, {})
  assert.equal(returned, undefined,
    'Cordis validates the apply return value as an effect: a value here fails the whole plugin with "Invalid effect"')
  assert.deepEqual(f.registrations, ['agySwarm', MODE_KEY])
  assert.deepEqual(f.commands.map(command => command.name), ['swarm'])
  assert.equal(f.tools.length, 10)
  assert.equal(f.listeners['agent/turn-stopping'], undefined, 'interactive turns never wait on CLI jobs')
  assert.equal(typeof f.ctx.service, 'function', 'the Remote service class is handed to Cordis')
  for (const name of ['subagent/start', 'subagent/end', 'agent/created', 'agent/disposed', 'agent/status', 'session/event']) {
    assert.equal((f.listeners[name] ?? []).length, 1, `${name} has one observer`)
  }
})

test('a committed user message only reaches the automatic start when the Session enabled it', async t => {
  const f = harness(t)
  await apply(f.ctx, {})
  const message = { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '鲸群出动 Fix the flaky test' }] } }
  f.emit(f.root.session, message)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.inbox.length, 0, 'the default selection is off')
  f.mode(true)
  f.emit(f.root.session, message)
  await new Promise(resolve => setImmediate(resolve))
  // The harness Session cannot accept plugin records, so the attempt is contained
  // and logged; the assertion proves the enabled message reached the start path.
  assert.equal(f.warnings.length, 1)
  assert.match(f.warnings[0], /agy-swarm auto start: /)
  assert.equal(f.inbox.length, 0, 'a failed automatic start never sends guidance')
})

const flush = async () => { for (let tick = 0; tick < 3; tick++) await new Promise(resolve => setImmediate(resolve)) }

function useBoardStore(f) {
  const runtime = f.ctx.__agySwarmRuntime
  // The harness writes no plugin records, so stand in for the Host store and let a real board exist.
  let seq = 1000
  runtime.appendRecord = (session, type, data) => {
    f.states.set('agySwarm', projection.apply(f.states.get('agySwarm'),
      { seq: seq++, type, ignorable: true, data: structuredClone(data) }))
  }
  return runtime
}

test('only a matching one-shot /swarm task starts headless collaboration without changing session mode', async t => {
  for (const [task, objective] of [
    ['/swarm start Read seed.txt', 'Read seed.txt'], ['/swarm Read seed.txt', 'Read seed.txt'],
    ['/swarm status'], ['/swarm start'], ['Read seed.txt'],
  ]) {
    const f = harness(t)
    f.ctx.get = key => key === 'headlessStartup' ? { task } : undefined
    await apply(f.ctx, { narrator: false })
    const runtime = useBoardStore(f)
    t.after(() => runtime.dispose())
    assert.equal(f.listeners['agent/turn-stopping'].length, 1)
    const send = text => f.emit(f.root.session, { type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
    send('/swarm start unrelated message')
    await flush()
    assert.equal(runtime.board(f.root)?.objective, undefined)
    send(task)
    await flush()
    assert.equal(runtime.board(f.root)?.objective, objective, task)
    assert.equal(f.states.get(MODE_KEY).enabled, false)
  }
})

/** The plugin wired to a host-shaped harness with one active board and a started worker. */
async function activeBoard(t) {
  const f = harness(t)
  await apply(f.ctx, {})
  const runtime = useBoardStore(f)
  runtime.start(f.root, 'Verify the parser', [])
  const boardId = runtime.board(f.root).id
  await runtime.publish(f.root, boardId,
    plan(runtime.board(f.root), { workers: [{ name: 'left', brief: 'Read left.md' }] }))
  const left = byName(runtime.board(f.root), 'left')
  const childSession = { id: left.id, header: { id: left.id, origin: 'subagent', parentSession: 'root' } }
  const child = { id: left.id, session: childSession, status: 'idle' }
  const get = f.ctx.agents.get
  f.ctx.agents.get = id => id === 'root' ? f.root : id === left.id ? child : get(id)
  const turnEnd = (session, reason, time) => f.emit(session, { type: 'turn/end', time, data: { turn: 1, reason } })
  const settle = info => { for (const listener of f.listeners['subagent/end'] ?? []) listener(info) }
  return { ...f, runtime, boardId, left, child, childSession, turnEnd, settle }
}

test('only a turn the user cancelled is recorded as one', async t => {
  const f = await activeBoard(t)
  const { runtime, root, left, childSession } = f

  f.turnEnd(childSession, { kind: 'aborted', reason: { kind: 'user' } })
  assert.equal(runtime.cancelledByUser(root, left.id), true, 'a stopped member Session on the active board is recorded')

  f.turnEnd(childSession, { kind: 'aborted', reason: { kind: 'parent' } })
  f.turnEnd(root.session, { kind: 'error', error: { code: 'TIMEOUT' } })
  f.turnEnd(root.session, { kind: 'completed' })
  await flush()
  assert.equal(runtime.userCancels.has(left.id), true, 'only the user-cancel stamp remains')
  assert.equal(runtime.userCancels.has(root.session.header.id), false,
    'a parent cancel, an error or a normal end is not a user cancel')
  assert.equal(runtime.cancelledByUser(root, 'someone-else'), false)
})

test('a user cancel on the active coordinator Session is recorded too', async t => {
  const f = await activeBoard(t)
  f.turnEnd(f.root.session, { kind: 'aborted', reason: { kind: 'user' } })
  assert.equal(f.runtime.userCancels.has(f.root.session.header.id), true, 'the coordinator Session owns a stamp')
  assert.equal(f.runtime.cancelledByUser(f.root, f.left.id), true, 'the root stamp covers every member of the round')
})

test('a user-stopped member is parked by the settlement, not by the early turn/end', async t => {
  const f = await activeBoard(t)
  // The Host commits turn/end before the run settles: it records the user's intent, but a
  // child's aborted turn is settled by subagent/end so retries and user stops share one path.
  f.turnEnd(f.childSession, { kind: 'aborted', reason: { kind: 'user' } })
  await flush()
  assert.equal(byName(f.runtime.board(f.root), 'left').state, 'waiting',
    'turn/end alone must not park a child before its settlement')
  assert.equal(f.runtime.cancelledByUser(f.root, f.left.id), true, 'the user cancel is remembered for the settlement')

  // Then the Host reports how the run itself ended (a bare aborted, as DSH does).
  f.settle({ parentSessionId: 'root', id: f.left.id, runId: 'run-1', stopReason: 'aborted' })
  await flush()
  const parked = byName(f.runtime.board(f.root), 'left')
  assert.equal(parked.state, 'paused')
  assert.equal(parked.fault, 'user-cancelled')
  assert.equal(f.runtime.board(f.root).posts.some(post => post.kind === 'post' && post.to?.includes('left')), false,
    'no wake-up post is addressed to a member the user stopped')
})

test('a Host-interrupted child is not pre-parked by turn/end and retries through subagent/end', async t => {
  const f = await activeBoard(t)
  f.turnEnd(f.childSession, { kind: 'aborted', reason: { kind: 'parent' } })
  await flush()
  let board = f.runtime.board(f.root)
  assert.equal(byName(board, 'left').state, 'waiting', 'turn/end must not pre-park the child')
  assert.equal(board.posts.some(post => post.kind === 'notice' && /paused:/.test(post.text)), false,
    'no premature paused announcement')

  f.settle({ parentSessionId: 'root', id: f.left.id, runId: 'run-1', stopReason: 'aborted' })
  await flush()
  board = f.runtime.board(f.root)
  const member = board.members.find(item => item.id === f.left.id)
  assert.equal(member.state, 'waiting', 'one Host interruption is retried, not parked')
  assert.equal(member.fault, '')
  const notices = board.posts.filter(post => post.kind === 'notice' && post.text.includes('interrupted by the Host'))
  assert.equal(notices.length, 1, 'the retry is announced exactly once')
  assert.equal(notices[0].from, 'system')
  const wake = board.posts.filter(post => post.kind === 'post' && post.to?.includes('left'))
  assert.equal(wake.length, 1, 'exactly one retry post re-arms the member')
  assert.equal(wake[0].from, 'system', 'the retry post is not forged as a user post')
})

test('a Host-interrupted child retries until the budget is spent, then parks (turn/end cannot reset it)', async t => {
  const f = await activeBoard(t)
  for (let attempt = 1; attempt <= 4; attempt++) {
    f.turnEnd(f.childSession, { kind: 'aborted', reason: { kind: 'parent' } })
    f.settle({ parentSessionId: 'root', id: f.left.id, runId: 'run-' + attempt, stopReason: 'aborted' })
    await flush()
    const current = f.runtime.board(f.root).members.find(item => item.id === f.left.id)
    if (attempt <= 3) {
      assert.equal(current.state, 'waiting', `attempt ${attempt} is retried`)
      assert.equal(current.fault, '')
    } else {
      assert.equal(current.state, 'paused', 'the fourth interruption exhausts the 3-retry budget')
      assert.equal(current.fault, 'host-cancelled ×4')
    }
  }
  assert.equal(f.runtime.board(f.root).posts.some(post => post.kind === 'notice' && /paused: aborted/.test(post.text)),
    false, 'no premature aborted pause was announced')
})

test('a recorded user cancel only relabels an aborted turn, never a real failure', async t => {
  const f = await activeBoard(t)
  // The user stopped something within the window, but THIS turn ended with a provider error.
  f.runtime.noteUserCancel(f.left.id)
  f.turnEnd(f.childSession, { kind: 'error', error: { code: 'RATE_LIMIT', message: '429' } })
  await flush()
  const parked = byName(f.runtime.board(f.root), 'left')
  assert.equal(parked.state, 'paused')
  assert.equal(parked.fault, 'RATE_LIMIT 429', 'an unrelated failure must keep its own reason')
})

test('a settlement before the recorded cancellation is retried, not relabelled as a user stop', async t => {
  const f = await activeBoard(t)
  const at = Date.now()
  // The turn/end carries its own event time. A settlement edge that precedes that stamp must
  // not be relabelled as a deliberate user stop (the lower bound is the event time).
  f.turnEnd(f.childSession, { kind: 'aborted', reason: { kind: 'user' } }, at + 5000)
  f.settle({ parentSessionId: 'root', id: f.left.id, runId: 'run-1', stopReason: 'aborted' })
  await flush()
  const left = byName(f.runtime.board(f.root), 'left')
  assert.equal(left.state, 'waiting', 'an edge older than the cancellation is a Host interruption, not a user stop')
  assert.equal(left.fault, '')
})

test('user cancels outside the active board are not remembered', async t => {
  const f = await activeBoard(t)
  const strangerSession = { id: 'stranger', header: { id: 'stranger', origin: 'subagent', parentSession: 'root' } }
  const stranger = { id: 'stranger', session: strangerSession, status: 'idle' }
  const get = f.ctx.agents.get
  f.ctx.agents.get = id => id === 'stranger' ? stranger : get(id)
  for (let turn = 0; turn < 3; turn++) {
    f.turnEnd(strangerSession, { kind: 'aborted', reason: { kind: 'user' } })
  }
  assert.equal(f.runtime.userCancels.size, 0, 'a session that is not a member of the active board leaves no record')

  f.runtime.close(f.root, f.runtime.board(f.root), { phase: 'stopped', posts: [] })
  f.turnEnd(f.childSession, { kind: 'aborted', reason: { kind: 'user' } })
  assert.equal(f.runtime.userCancels.size, 0, 'a finished round does not accumulate cancels either')
})

test('user-cancel stamps are dropped when a member detaches, the round closes or the runtime disposes', async t => {
  const f = await activeBoard(t)
  const cancel = session => f.turnEnd(session, { kind: 'aborted', reason: { kind: 'user' } })

  cancel(f.childSession)
  assert.equal(f.runtime.userCancels.has(f.left.id), true)
  for (const listener of f.listeners['agent/disposed'] ?? []) listener({ agent: f.child })
  assert.equal(f.runtime.userCancels.size, 0, 'a disposed member session leaves nothing behind')

  cancel(f.childSession)
  assert.equal(f.runtime.userCancels.has(f.left.id), true)
  f.runtime.close(f.root, f.runtime.board(f.root), { phase: 'stopped', posts: [] })
  assert.equal(f.runtime.userCancels.size, 0, 'closing the round clears every stamp of that round')

  // A fresh round and a runtime dispose: nothing survives the plugin unload.
  f.runtime.start(f.root, 'Second round', [])
  const board = f.runtime.board(f.root)
  await f.runtime.publish(f.root, board.id, plan(board, { workers: [{ name: 'again', brief: 'Read again.md' }] }))
  const again = byName(f.runtime.board(f.root), 'again')
  const againSession = { id: again.id, header: { id: again.id, origin: 'subagent', parentSession: 'root' } }
  const againAgent = { id: again.id, session: againSession, status: 'idle' }
  const get = f.ctx.agents.get
  f.ctx.agents.get = id => id === again.id ? againAgent : get(id)
  cancel(againSession)
  assert.equal(f.runtime.userCancels.size, 1)
  await f.runtime.dispose()
  assert.equal(f.runtime.userCancels.size, 0, 'dispose clears the map')
})
