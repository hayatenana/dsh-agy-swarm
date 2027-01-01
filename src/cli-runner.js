// Shared one-shot CLI runner: resolve a binary, spawn it, bound stdout/stderr,
// enforce timeout/cancel, and kill the process tree. No CLI-specific flags live here.

import { spawn } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'

export const DEFAULT_CLI_TIMEOUT_MS = 15 * 60 * 1000
export const DEFAULT_CLI_BUFFER_BYTES = 16 * 1024 * 1024

const ENV_ALLOWLIST = Object.freeze([
  'PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR',
  'COMSPEC', 'LANG', 'LC_ALL', 'LC_CTYPE',
])

export function sanitizeCliEnv(source = process.env, extra = {}) {
  const env = {}
  for (const key of ENV_ALLOWLIST) {
    const value = source[key] ?? (key === 'PATH' ? source.Path : undefined)
    if (typeof value === 'string' && value !== '') env[key] = value
  }
  for (const [key, value] of Object.entries(extra)) {
    if (typeof value === 'string') env[key] = value
  }
  return env
}

function executable(path) {
  try {
    if (process.platform === 'win32' && !/\.(exe|com|cmd|bat)$/i.test(path)) return null
    accessSync(path, constants.X_OK)
    return statSync(path).isFile() ? resolve(path) : null
  } catch { return null }
}

export function resolveCliBinary(name, options = {}) {
  const env = options.env ?? process.env
  const override = options.override
  if (typeof override === 'string' && override.trim()) {
    const path = override.trim()
    return executable(path)
  }
  if (typeof name !== 'string' || !name.trim()) return null
  const command = name.trim()
  if (command.includes('/') || command.includes('\\') || /^[A-Za-z]:/.test(command)) {
    return executable(command)
  }
  const pathValue = env.PATH || env.Path || ''
  const dirs = pathValue.split(delimiter).filter(Boolean)
  // npm installs an extensionless POSIX script next to its Windows wrapper.
  const exts = process.platform === 'win32' ? ['', '.exe', '.com', '.cmd', '.bat'] : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = executable(join(dir.replace(/^"|"$/g, ''), command + ext))
      if (candidate) return candidate
    }
  }
  return null
}

function appendBounded(chunks, piece, limit, state) {
  if (state.truncated) return
  const buf = Buffer.isBuffer(piece) ? piece : Buffer.from(piece)
  const next = state.bytes + buf.length
  if (next <= limit) {
    chunks.push(buf)
    state.bytes = next
    return
  }
  const remain = Math.max(0, limit - state.bytes)
  if (remain) chunks.push(buf.subarray(0, remain))
  state.bytes = limit
  state.truncated = true
}

export function killCliTree(child, options = {}) {
  if (!child?.pid) return
  const killer = options.killImpl
  if (typeof killer === 'function') {
    killer(child)
    return
  }
  if (process.platform === 'win32') {
    const killer = spawn(join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true, stdio: 'ignore',
    })
    const fallback = () => { try { child.kill() } catch { /* already gone */ } }
    killer.once('error', fallback)
    killer.once('exit', code => { if (code) fallback() })
    killer.unref?.()
    return
  }
  try { process.kill(-child.pid, 'SIGKILL') } catch {
    try { child.kill('SIGKILL') } catch { /* already gone */ }
  }
}

/**
 * Run one CLI process.
 * options: { cwd, env, timeoutMs, signal, stdin, spawnImpl, killImpl, bufferBytes }
 */
export function runCli(bin, args, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs : DEFAULT_CLI_TIMEOUT_MS
  const bufferBytes = Number.isFinite(options.bufferBytes) && options.bufferBytes > 0
    ? options.bufferBytes : DEFAULT_CLI_BUFFER_BYTES
  const spawnImpl = options.spawnImpl ?? spawn
  const startedAt = Date.now()

  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      const error = new Error('The CLI run was aborted.')
      error.name = 'AbortError'
      error.code = 'ABORT_ERR'
      reject(error)
      return
    }

    let child
    try {
      const wrapper = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)
      if (wrapper) {
        // Only fixed flags, validated model selections and paths go through cmd. Refuse expansion and quoting
        // characters; the untrusted prompt always goes via stdin or a file.
        if ([bin, ...args].some(arg => /["%!\r\n\0^&|<>]/.test(arg))) throw new Error('Unsafe Windows CLI wrapper argument.')
        const command = [bin, ...args].map(arg => '"' + arg + '"').join(' ')
        bin = join(process.env.SystemRoot, 'System32', 'cmd.exe')
        args = ['/d', '/v:off', '/s', '/c', '"' + command + '"']
      }
      child = spawnImpl(bin, args, {
        windowsVerbatimArguments: wrapper,
        cwd: options.cwd || undefined,
        env: options.env ?? sanitizeCliEnv(),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      })
    } catch (error) {
      reject(error)
      return
    }

    const stdout = []
    const stderr = []
    const outState = { bytes: 0, truncated: false }
    const errState = { bytes: 0, truncated: false }
    let timedOut = false
    let settled = false

    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      resolve({
        ...result,
        durationMs: Date.now() - startedAt,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        stdoutTruncated: outState.truncated,
        stderrTruncated: errState.truncated,
      })
    }

    let stopped = false
    const stop = (reason) => {
      if (settled || stopped) return
      stopped = true
      timedOut = reason === 'timeout' || timedOut
      killCliTree(child, options)
    }

    const onAbort = () => stop('abort')
    options.signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      timedOut = true
      stop('timeout')
    }, timeoutMs)
    timer.unref?.()

    child.stdout?.on('data', chunk => appendBounded(stdout, chunk, bufferBytes, outState))
    child.stderr?.on('data', chunk => appendBounded(stderr, chunk, bufferBytes, errState))
    child.on('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      reject(error)
    })
    child.on('close', (code, signal) => {
      finish({
        ok: !stopped && !timedOut && !options.signal?.aborted && code === 0,
        exitCode: code,
        signal: signal ?? null,
        timedOut,
        aborted: Boolean(options.signal?.aborted),
      })
    })

    // A CLI can exit before consuming a large prompt (e.g. login required).
    child.stdin?.on?.('error', () => stop('stdin'))
    if (typeof options.stdin === 'string') child.stdin?.end(options.stdin)
    else child.stdin?.end()
  })
}
