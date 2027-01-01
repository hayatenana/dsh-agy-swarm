import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { cliSelection } from './cli-models.js'
import { CLI_PERMISSIONS, DEFAULT_CLI_PERMISSION } from './cli-mock.js'
import { resolveCliBinary, runCli, sanitizeCliEnv } from './cli-runner.js'

export function probeCodex(env = process.env) {
  const path = resolveCliBinary('codex', { env, override: env.WHALE_CODEX_BIN })
  return { id: 'codex', available: Boolean(path), mock: false, path,
    reason: path ? '' : 'Codex CLI was not found. Install codex on PATH or set WHALE_CODEX_BIN.' }
}

export function buildCodexInvocation(request, outputFile) {
  const permission = request.permission ?? DEFAULT_CLI_PERMISSION
  if (!CLI_PERMISSIONS.includes(permission)) throw new Error('Invalid Codex CLI permission.')
  const cwd = resolve(request.cwd || '.')
  // exec cannot answer questions. On Windows a missing sandbox backend may
  // silently leave even workspace-write in read-only mode.
  const args = ['exec', '--json', '--ephemeral', '--skip-git-repo-check', '-C', cwd,
    '-s', permission, '-c', 'approval_policy=never']
  if (process.platform === 'win32' && permission !== 'danger-full-access') {
    args.push('-c', 'windows.sandbox=unelevated')
  }
  const { cliModel, cliReasoningEffort } = cliSelection('codex', request)
  if (cliModel) args.push('--model', cliModel)
  if (cliReasoningEffort) args.push('--effort', cliReasoningEffort)
  args.push('--output-last-message', outputFile, '-')
  return { cwd, args, stdin: request.prompt }
}

export function createCodexExecutor(options = {}) {
  return {
    id: 'codex', kind: 'cli-codex', mock: false,
    async invoke(request, signal) {
      const source = options.env ?? process.env
      const probe = probeCodex(source)
      if (!probe.available) throw Object.assign(new Error(probe.reason), { code: 'CODEX_NOT_FOUND' })
      const dir = await mkdtemp(join(tmpdir(), 'whale-codex-'))
      const file = join(dir, 'answer.txt')
      try {
        const { cwd, args, stdin } = buildCodexInvocation(request, file)
        const result = await runCli(probe.path, args, {
          cwd, stdin, signal, env: sanitizeCliEnv(source, { CODEX_HOME: source.CODEX_HOME }),
          timeoutMs: options.timeoutMs ?? request.timeoutMs, spawnImpl: options.spawnImpl, killImpl: options.killImpl,
        })
        signal?.throwIfAborted()
        const base = { ...result, executor: 'codex', mock: false, finalText: '' }
        if (!result.ok) return base
        // JSONL includes tool output and echoed prompts. Only the final message is a candidate.
        const info = await lstat(file).catch(() => null)
        if (!info?.isFile() || info.size > 256 * 1024) {
          return { ...base, ok: false, stderr: 'Codex final message missing, invalid or over 256 KiB.' }
        }
        const finalText = (await readFile(file, 'utf8')).trim()
        if (!finalText) return { ...base, ok: false, stderr: 'Codex returned an empty final message.' }
        return { ...base, finalText }
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 3 })
      }
    },
  }
}
