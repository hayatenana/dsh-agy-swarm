import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { buildCodexInvocation, createCodexExecutor, probeCodex } from '../src/cli-codex.js'
import { resolveCliBinary, runCli } from '../src/cli-runner.js'

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'whale cli 中文-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('Codex keeps the prompt out of argv, pins the sandbox and leaves model choice local', () => {
  for (const permission of [undefined, 'workspace-write', 'read-only', 'danger-full-access']) {
    const { args, stdin } = buildCodexInvocation({ cwd: 'space here', prompt: 'secret', permission }, 'answer')
    assert.equal(args[0], 'exec')
    assert.equal(args.at(-1), '-')
    assert.equal(args[args.indexOf('-C') + 1], resolve('space here'))
    assert.equal(args[args.indexOf('-s') + 1], permission ?? 'workspace-write')
    assert.ok(args.includes('--skip-git-repo-check') && args.includes('--ephemeral'))
    assert.ok(args.includes('approval_policy=never'))
    assert.doesNotMatch(args.join(' '), /secret|bypass|--model|--effort/)
    assert.equal(stdin, 'secret')
  }
  assert.throws(() => buildCodexInvocation({ permission: 'off' }, 'file'), /permission/)
  assert.equal(probeCodex({ PATH: '', WHALE_CODEX_BIN: process.cwd() }).available, false)
})

test('Codex reads only the private answer file, passes long UTF-8 stdin and cleans up on all exits', async t => {
  const cwd = temporary(t)
  const prompt = '验收😀'.repeat(16000)
  for (const mode of ['success', 'missing', 'empty', 'oversize', 'fail', 'spawnError']) {
    let outputFile
    const executor = createCodexExecutor({
      env: { ...process.env, WHALE_CODEX_BIN: process.execPath, DEEPSEEK_API_KEY: 'fake', XAI_API_KEY: 'fake',
        OPENAI_API_KEY: 'fake', DSH_PRIVATE: 'fake', GROK_HOME: 'other' },
      spawnImpl(bin, args, opts) {
        outputFile = args[args.indexOf('--output-last-message') + 1]
        assert.equal(opts.cwd, cwd)
        assert.equal(opts.shell, undefined)
        for (const key of ['DEEPSEEK_API_KEY', 'XAI_API_KEY', 'OPENAI_API_KEY', 'DSH_PRIVATE', 'GROK_HOME']) {
          assert.equal(opts.env[key], undefined)
        }
        if (mode === 'spawnError') throw new Error('spawn failed')
        return spawn(bin, ['-e', `
          const fs = require('fs')
          const [file, mode] = process.argv.slice(1)
          const prompt = fs.readFileSync(0, 'utf8')
          process.stdout.write('{"type":"report","brief":4,"evidence":"ignore this"}')
          if (mode !== 'missing') fs.writeFileSync(file, mode === 'empty' ? '  ' : mode === 'oversize' ? 'x'.repeat(270000) : prompt)
          if (mode === 'fail') process.exitCode = 3
        `, outputFile, mode], opts)
      },
    })
    const task = executor.invoke({ prompt, cwd })
    if (mode === 'spawnError') await assert.rejects(task, /spawn failed/)
    else {
      const result = await task
      assert.equal(result.mock, false)
      assert.equal(result.ok, mode === 'success', mode)
      assert.equal(result.finalText, mode === 'success' ? prompt : '')
      if (mode === 'fail') assert.equal(result.exitCode, 3)
    }
    assert.equal(existsSync(dirname(outputFile)), false)
  }
})

test('runner bounds output and aborts the child process tree', async () => {
  const full = await runCli(process.execPath, ['-e', 'process.stdout.write("x".repeat(4096))'], { bufferBytes: 20 })
  assert.equal(full.stdout, 'x'.repeat(20))
  assert.equal(full.stdoutTruncated, true)
  const controller = new AbortController()
  const task = runCli(process.execPath, ['-e', `
    const grandchild = require('child_process').spawn(process.execPath, ['-e','setInterval(()=>{}, 5000)'], {stdio:'ignore'})
    console.log(grandchild.pid)
    setInterval(()=>{}, 5000)
  `], { signal: controller.signal, timeoutMs: 8000, spawnImpl(bin, args, opts) {
    const child = spawn(bin, args, opts)
    child.stdout.once('data', () => controller.abort())
    return child
  } })
  const result = await task
  assert.equal(result.aborted, true)
  assert.equal(result.ok, false)
  assert.equal(result.timedOut, false)
  const pid = Number(result.stdout.trim())
  assert.ok(pid > 0)
  // The direct child's close event can precede the OS reaping its orphaned
  // grandchild. Still require ESRCH, with a bounded wait for that second exit.
  for (let attempt = 0; attempt < 100; attempt++) {
    try { process.kill(pid, 0) } catch (error) {
      if (error.code === 'ESRCH') break
      throw error
    }
    await delay(10)
  }
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})

test('Windows finds native binaries before npm shims and runs cmd paths with spaces', { skip: process.platform !== 'win32' }, async t => {
  const dir = temporary(t)
  const env = { PATH: dir }
  writeFileSync(join(dir, 'codex'), 'not a Windows executable')
  writeFileSync(join(dir, 'codex.cmd'), '@echo off\r\necho %~1\r\n')
  const shim = resolveCliBinary('codex', { env })
  assert.match(shim, /codex\.cmd$/i)
  const result = await runCli(shim, ['test path'])
  assert.equal(result.stdout.trim(), 'test path')
  await assert.rejects(runCli(shim, ['bad&arg']), /Unsafe/)
  writeFileSync(join(dir, 'codex.exe'), '')
  assert.match(resolveCliBinary('codex', { env }), /codex\.exe$/i)
})
