// Real Grok Build TUI adapter. Spawns the local `grok` binary; never grok-build or agent.

import { randomUUID } from 'node:crypto'
import { unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cliSelection } from './cli-models.js'
import { CLI_PERMISSIONS, DEFAULT_CLI_PERMISSION } from './cli-mock.js'
import { resolveCliBinary, runCli, sanitizeCliEnv } from './cli-runner.js'

export const GROK_SUCCESS_STOP_REASONS = Object.freeze(['end_turn', 'EndTurn', 'completed', 'stop'])

const SANDBOX_BY_PERMISSION = Object.freeze({
  'read-only': 'read-only',
  'workspace-write': 'workspace',
  'danger-full-access': 'off',
})

// Headless Grok cannot show an approval prompt. `auto` lets workspace writes and
// ordinary commands proceed without `--always-approve`. Read-only keeps the
// default ask mode so a write still fails instead of being auto-approved.
const PERMISSION_MODE_BY_PERMISSION = Object.freeze({
  'read-only': null,
  'workspace-write': 'auto',
  'danger-full-access': 'auto',
})

export function grokSandboxFor(permission = DEFAULT_CLI_PERMISSION) {
  return SANDBOX_BY_PERMISSION[permission] ?? SANDBOX_BY_PERMISSION[DEFAULT_CLI_PERMISSION]
}

export function grokPermissionModeFor(permission = DEFAULT_CLI_PERMISSION) {
  if (Object.prototype.hasOwnProperty.call(PERMISSION_MODE_BY_PERMISSION, permission)) {
    return PERMISSION_MODE_BY_PERMISSION[permission]
  }
  return PERMISSION_MODE_BY_PERMISSION[DEFAULT_CLI_PERMISSION]
}

export function resolveGrokBin(env = process.env) {
  const bin = resolveCliBinary('grok', { env, override: env.WHALE_GROK_BIN })
  if (bin || env.WHALE_GROK_BIN || process.platform !== 'win32' || !env.USERPROFILE) return bin
  return resolveCliBinary(join(env.USERPROFILE, '.grok', 'bin', 'grok.exe'))
}

export function probeGrok(env = process.env) {
  const path = resolveGrokBin(env)
  if (!path) {
    return {
      id: 'grok', available: false, mock: false, path: null,
      reason: 'Grok CLI (grok) was not found on PATH. Install the Grok Build TUI; grok-build and agent are not this executor.',
    }
  }
  return { id: 'grok', available: true, mock: false, path, reason: '' }
}

export function buildGrokInvocation(request, promptFile) {
  const permission = request?.permission ?? DEFAULT_CLI_PERMISSION
  if (!CLI_PERMISSIONS.includes(permission)) throw new Error('Invalid Grok CLI permission.')
  const args = [
    '--prompt-file', promptFile,
    '--output-format', 'json',
    '--sandbox', grokSandboxFor(permission),
    '--no-auto-update',
  ]
  const { cliModel, cliReasoningEffort } = cliSelection('grok', request)
  if (cliModel) args.push('--model', cliModel)
  if (cliReasoningEffort) args.push('--reasoning-effort', cliReasoningEffort)
  const permissionMode = grokPermissionModeFor(permission)
  if (permissionMode) args.push('--permission-mode', permissionMode)
  if (typeof request?.cwd === 'string' && request.cwd.trim()) args.push('--cwd', request.cwd.trim())
  return { args, sandbox: grokSandboxFor(permission), permissionMode }
}

function extractJsonObject(text) {
  const raw = String(text ?? '').replace(/^\uFEFF/, '').trim()
  if (!raw) return null
  try {
    const value = JSON.parse(raw)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch { /* fall through to scan */ }
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const value = JSON.parse(raw.slice(start, end + 1))
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch { /* ignore */ }
  return null
}

export function parseGrokEnvelope(stdout) {
  const envelope = extractJsonObject(stdout)
  if (!envelope) {
    const error = new Error('Grok produced no JSON envelope.')
    error.code = 'GROK_INVALID_ENVELOPE'
    throw error
  }
  if (envelope.type === 'error' || envelope.is_error === true || envelope.subtype === 'error') {
    const error = new Error(String(envelope.message || envelope.result || envelope.text || 'Grok returned an error envelope.'))
    error.code = 'GROK_ERROR_ENVELOPE'
    throw error
  }
  const stopReason = envelope.stopReason ?? envelope.stop_reason
  if (!GROK_SUCCESS_STOP_REASONS.includes(stopReason)) {
    const error = new Error(`Grok stopped with stopReason "${stopReason}".`)
    error.code = 'GROK_STOP_REASON'
    throw error
  }
  let finalText = ''
  if (envelope.structured_output !== undefined && envelope.structured_output !== null) {
    finalText = typeof envelope.structured_output === 'string'
      ? envelope.structured_output
      : JSON.stringify(envelope.structured_output)
  } else if (typeof envelope.text === 'string') {
    finalText = envelope.text
  }
  if (!finalText.trim()) {
    const error = new Error('Grok JSON envelope contained no final text.')
    error.code = 'GROK_EMPTY_TEXT'
    throw error
  }
  return { envelope, finalText, stopReason, sessionId: envelope.sessionId ?? null }
}

function writePromptFile(prompt) {
  const path = join(tmpdir(), `whale-grok-prompt-${randomUUID()}.txt`)
  writeFileSync(path, String(prompt ?? ''), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  return path
}

function removePromptFile(path) {
  if (!path) return
  try { unlinkSync(path) } catch { /* already gone */ }
}

export function createGrokExecutor(options = {}) {
  return {
    id: 'grok',
    kind: 'cli-grok',
    mock: false,
    async invoke(request, signal) {
      const probe = probeGrok(options.env ?? process.env)
      if (!probe.available) {
        const error = new Error(probe.reason)
        error.code = 'GROK_NOT_FOUND'
        throw error
      }
      const promptFile = writePromptFile(request?.prompt)
      try {
        const invocation = buildGrokInvocation(request, promptFile)
        const result = await runCli(options.bin ?? probe.path, invocation.args, {
          cwd: request?.cwd || undefined,
          env: sanitizeCliEnv(options.env ?? process.env, { GROK_HOME: (options.env ?? process.env).GROK_HOME }),
          timeoutMs: options.timeoutMs ?? request?.timeoutMs,
          signal,
          spawnImpl: options.spawnImpl,
          killImpl: options.killImpl,
        })
        if (result.timedOut) {
          return { ...result, ok: false, mock: false, executor: 'grok', finalText: '' }
        }
        if (result.aborted) {
          const error = new Error('The Grok CLI run was aborted.')
          error.name = 'AbortError'
          error.code = 'ABORT_ERR'
          throw error
        }
        if (!result.ok || result.stdoutTruncated) {
          return { ...result, ok: false, mock: false, executor: 'grok', finalText: '',
            stderr: result.stdoutTruncated ? 'Grok JSON envelope was truncated.' : result.stderr }
        }
        try {
          const parsed = parseGrokEnvelope(result.stdout)
          return {
            ...result, ok: true, mock: false, executor: 'grok',
            finalText: parsed.finalText, stopReason: parsed.stopReason, sessionId: parsed.sessionId,
          }
        } catch (error) {
          return {
            ...result, ok: false, mock: false, executor: 'grok', finalText: '',
            stderr: [result.stderr, error.message].filter(Boolean).join('\n'),
          }
        }
      } finally {
        removePromptFile(promptFile)
      }
    },
  }
}
