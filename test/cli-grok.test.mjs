import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  buildGrokInvocation, createGrokExecutor, grokPermissionModeFor, grokSandboxFor, parseGrokEnvelope, probeGrok, resolveGrokBin,
} from '../src/cli-grok.js'
import { resolveCliBinary, runCli, sanitizeCliEnv } from '../src/cli-runner.js'

function fakeChild({ stdout = '', stderr = '', code = 0, delayMs = 0 } = {}) {
  const child = new EventEmitter()
  child.pid = 4242
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin = { end() {} }
  child.kill = () => {}
  queueMicrotask(() => {
    setTimeout(() => {
      if (stdout) child.stdout.emit('data', Buffer.from(stdout))
      if (stderr) child.stderr.emit('data', Buffer.from(stderr))
      child.emit('close', code, null)
    }, delayMs)
  })
  return child
}

test('grok sandbox mapping follows the three Whale Pod permission tiers', () => {
  assert.equal(grokSandboxFor('read-only'), 'read-only')
  assert.equal(grokSandboxFor('workspace-write'), 'workspace')
  assert.equal(grokSandboxFor('danger-full-access'), 'off')
  assert.equal(grokSandboxFor('unknown'), 'workspace')
})

test('grok permission mode stays ask-by-default for read-only and auto otherwise', () => {
  assert.equal(grokPermissionModeFor('read-only'), null)
  assert.equal(grokPermissionModeFor('workspace-write'), 'auto')
  assert.equal(grokPermissionModeFor('danger-full-access'), 'auto')
  assert.equal(grokPermissionModeFor('unknown'), 'auto')
})

test('buildGrokInvocation uses prompt-file, cwd, sandbox and json output', () => {
  const invocation = buildGrokInvocation({
    permission: 'read-only', cwd: 'D:\\tmp\\repo',
  }, 'C:\\tmp\\prompt.txt')
  assert.deepEqual(invocation.args, [
    '--prompt-file', 'C:\\tmp\\prompt.txt',
    '--output-format', 'json',
    '--sandbox', 'read-only',
    '--no-auto-update',
    '--cwd', 'D:\\tmp\\repo',
  ])
  assert.equal(invocation.args.includes('-p'), false)
  assert.equal(invocation.args.includes('--always-approve'), false)
  assert.equal(invocation.args.includes('--permission-mode'), false)
})

test('buildGrokInvocation adds permission-mode auto for workspace-write', () => {
  const invocation = buildGrokInvocation({
    permission: 'workspace-write', cwd: 'D:\\tmp\\repo',
  }, 'C:\\tmp\\prompt.txt')
  assert.deepEqual(invocation.args, [
    '--prompt-file', 'C:\\tmp\\prompt.txt',
    '--output-format', 'json',
    '--sandbox', 'workspace',
    '--no-auto-update',
    '--permission-mode', 'auto',
    '--cwd', 'D:\\tmp\\repo',
  ])
  assert.equal(invocation.args.includes('--always-approve'), false)
})

test('parseGrokEnvelope reads text and rejects error / truncated / bad stopReason', () => {
  const ok = parseGrokEnvelope(JSON.stringify({
    text: '```json\n{"type":"report"}\n```', stopReason: 'end_turn', sessionId: 's1',
  }))
  assert.match(ok.finalText, /"type":"report"/)
  assert.equal(ok.sessionId, 's1')
  assert.throws(() => parseGrokEnvelope('{"type":"error","message":"nope"}'), /nope/)
  assert.throws(() => parseGrokEnvelope('{"text":"nope","stopReason":"cancelled","is_error":true,"subtype":"error"}'), /nope/)
  assert.throws(() => parseGrokEnvelope('{"text":"hi","stopReason":"max_tokens"}'), /max_tokens/)
  assert.throws(() => parseGrokEnvelope('not-json'), /no JSON envelope/)
  assert.throws(() => parseGrokEnvelope('{"text":"missing end"}'), /stopReason/)
  assert.equal(parseGrokEnvelope('{"structured_output":{"x":1},"stop_reason":"completed"}').finalText, '{"x":1}')
  assert.throws(() => parseGrokEnvelope('{"stopReason":"end_turn"}'), /no final text/)
})

test('probeGrok ignores grok-build and agent and honors WHALE_GROK_BIN', () => {
  const dir = mkdtempSync(join(tmpdir(), 'whale-grok-bin-'))
  try {
    const fake = join(dir, process.platform === 'win32' ? 'grok.exe' : 'grok')
    writeFileSync(fake, '', { mode: 0o700 })
    const env = { PATH: dir, PATHEXT: '.EXE;.CMD', WHALE_GROK_BIN: fake }
    assert.equal(resolveGrokBin(env), fake)
    assert.equal(probeGrok(env).available, true)
    assert.equal(probeGrok({ PATH: dir, PATHEXT: '.EXE;.CMD' }).available, true)
    const missing = probeGrok({ PATH: '', WHALE_GROK_BIN: join(dir, 'missing-grok.exe') })
    assert.equal(missing.available, false)
    assert.match(missing.reason, /grok-build and agent are not this executor/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createGrokExecutor writes a prompt file, parses the JSON envelope, and deletes the file', async () => {
  const seen = []
  const executor = createGrokExecutor({
    bin: process.execPath,
    env: { ...process.env, WHALE_GROK_BIN: process.execPath },
    spawnImpl(bin, args) {
      seen.push({ bin, args: [...args] })
      const promptFile = args[args.indexOf('--prompt-file') + 1]
      const prompt = readFileSync(promptFile, 'utf8')
      assert.match(prompt, /long Chinese prompt 验收/)
      return fakeChild({
        stdout: JSON.stringify({
          text: 'done\n```json\n{"type":"report","brief":1,"evidence":"ok"}\n```',
          stopReason: 'end_turn',
        }),
      })
    },
  })
  const result = await executor.invoke({
    executor: 'grok', role: 'worker', permission: 'workspace-write',
    cwd: process.cwd(), prompt: 'long Chinese prompt 验收',
  }, new AbortController().signal)
  assert.equal(result.ok, true)
  assert.equal(result.mock, false)
  assert.match(result.finalText, /"evidence":"ok"/)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].args.includes('--prompt-file'), true)
  assert.equal(seen[0].args.includes('--sandbox'), true)
  const promptFile = seen[0].args[seen[0].args.indexOf('--prompt-file') + 1]
  assert.throws(() => readFileSync(promptFile), /ENOENT/)
})

test('createGrokExecutor fails closed on non-zero exit and error envelopes', async () => {
  const fail = createGrokExecutor({
    bin: process.execPath,
    env: { ...process.env, WHALE_GROK_BIN: process.execPath },
    spawnImpl: () => fakeChild({ stdout: '', stderr: 'Not logged in', code: 1 }),
  })
  const failed = await fail.invoke({ prompt: 'x', permission: 'workspace-write' }, new AbortController().signal)
  assert.equal(failed.ok, false)
  assert.equal(failed.exitCode, 1)
  assert.match(failed.stderr, /Not logged in/)

  const envelope = createGrokExecutor({
    bin: process.execPath,
    env: { ...process.env, WHALE_GROK_BIN: process.execPath },
    spawnImpl: () => fakeChild({ stdout: '{"type":"error","message":"auth required"}', code: 0 }),
  })
  const bad = await envelope.invoke({ prompt: 'x' }, new AbortController().signal)
  assert.equal(bad.ok, false)
  assert.match(bad.stderr, /auth required/)
})

test('sanitizeCliEnv drops host API keys and runCli times out a hung fake process', async () => {
  const env = sanitizeCliEnv({
    PATH: 'x', USERPROFILE: 'u', OPENAI_API_KEY: 'secret', XAI_API_KEY: 'secret', TEMP: 't',
  })
  assert.equal(env.PATH, 'x')
  assert.equal(env.OPENAI_API_KEY, undefined)
  assert.equal(env.XAI_API_KEY, undefined)

  const hung = await runCli(process.execPath, ['-e', 'setTimeout(()=>{}, 30000)'], {
    timeoutMs: 200, env: sanitizeCliEnv(),
  })
  assert.equal(hung.timedOut, true)
  assert.equal(hung.ok, false)
})

test('resolveCliBinary finds a bare command on PATH', () => {
  const dir = mkdtempSync(join(tmpdir(), 'whale-cli-bin-'))
  try {
    const name = process.platform === 'win32' ? 'whale-fake.cmd' : 'whale-fake'
    const path = join(dir, name)
    writeFileSync(path, '', { mode: 0o700 })
    const found = resolveCliBinary('whale-fake', {
      env: { PATH: dir, PATHEXT: '.CMD;.EXE' },
    })
    assert.equal(found.toLowerCase(), path.toLowerCase())
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
