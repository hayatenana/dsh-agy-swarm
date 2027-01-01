import assert from 'node:assert/strict'
import test from 'node:test'
import { assertCatalogSelection, listCliModels, parseCliCatalog } from '../src/cli-catalog.js'
import { buildCodexInvocation } from '../src/cli-codex.js'
import { buildGrokInvocation } from '../src/cli-grok.js'
import { normalizeMemberRoute } from '../src/cli-mock.js'
import { normalizeConfig } from '../src/config.js'

const codex = JSON.stringify({ models: [
  { slug: 'older', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }], base_instructions: 'private' },
  { slug: 'new', visibility: 'list', supported_reasoning_levels: [{ effort: 'ultra' }, { effort: 'persistent' }] },
  { slug: 'internal', visibility: 'hide' }, { slug: '--invalid', visibility: 'list' },
] })
const grok = 'Account details\r\nDefault model: grok-one\r\nAvailable models:\r\n - default\n * grok-one (default)\n - \x1b[32mgrok-two\x1b[0m\n - grok-two\n - --bad\n'

test('only visible ids and supported effort strings cross the local CLI catalog boundary', () => {
  const catalog = parseCliCatalog('codex', codex)
  assert.deepEqual(catalog, { executor: 'codex', efforts: ['low', 'high', 'ultra', 'persistent'], models: [
    { id: 'older', efforts: ['low', 'high'] }, { id: 'new', efforts: ['ultra', 'persistent'] },
  ] })
  assert.deepEqual(parseCliCatalog('grok', grok), { executor: 'grok', efforts: ['low', 'medium', 'high', 'xhigh'],
    models: [{ id: 'grok-one' }, { id: 'grok-two' }] })
  assert.throws(() => assertCatalogSelection({ cliModel: 'older', cliReasoningEffort: 'ultra' }, catalog), /unavailable/)
  assert.throws(() => assertCatalogSelection({ cliModel: 'internal' }, catalog), /unavailable/)
  assertCatalogSelection({ cliReasoningEffort: 'ultra' }, catalog)
  assertCatalogSelection({ cliModel: 'older', cliReasoningEffort: 'low' }, catalog)
  assert.throws(() => parseCliCatalog('grok', 'Not signed in\n - message'), /No selectable/)
})

test('catalog uses only fixed discovery commands, sanitized environment and bounded errors', async () => {
  const env = { WHALE_CODEX_BIN: process.execPath, WHALE_GROK_BIN: process.execPath, OPENAI_API_KEY: 'private', XAI_API_KEY: 'private' }
  for (const executor of ['codex', 'grok']) {
    const signal = new AbortController().signal
    const run = async (_, args, options) => {
      assert.deepEqual(args, executor === 'codex' ? ['debug', 'models'] : ['--no-auto-update', 'models'])
      assert.deepEqual(options.env, {})
      assert.equal(options.signal, signal)
      assert.ok(options.timeoutMs > 0 && options.timeoutMs <= 15000)
      return { ok: true, stdout: executor === 'codex' ? codex : grok }
    }
    const results = await listCliModels(executor, signal, { env, run })
    assert.equal(results.models.length, 2)
    await assert.rejects(listCliModels(executor, signal, { env, run: async () => ({ ok: true, stdout: 'private', stderr: 'private' }) }),
      error => /Could not list/.test(error.message) && !error.message.includes('private'))
  }
})

test('CLI overrides are independent, omit blanks and never change the default invocation', () => {
  for (const [executor, build, flag] of [['codex', buildCodexInvocation, '--effort'], ['grok', buildGrokInvocation, '--reasoning-effort']]) {
    const argv = (opts = {}) => build({ cwd: '.', ...opts }, 'output').args
    const initial = argv()
    assert.equal(initial.includes('--model') || initial.includes(flag), false)
    for (const opts of [{ cliModel: 'test-1.2' }, { cliReasoningEffort: 'high' }, { cliModel: 'test-2', cliReasoningEffort: 'medium' }]) {
      const args = argv(opts)
      for (const [key, value] of [['--model', opts.cliModel], [flag, opts.cliReasoningEffort]]) {
        assert.equal(args.includes(key), !!value)
        if (value) assert.equal(args[args.indexOf(key) + 1], value)
      }
      assert.deepEqual(normalizeMemberRoute({ executor, ...opts }), { executor, ...opts })
    }
    assert.deepEqual(argv({ cliModel: ' ', cliReasoningEffort: '' }), initial)
    assert.deepEqual(argv(), initial)
    assert.throws(() => argv({ cliModel: '--other-flag' }), /cliModel/)
    assert.throws(() => argv({ cliReasoningEffort: 'unbounded' }), /cliReasoningEffort/)
  }
})

test('reject mixed, malformed and unsupported overrides in config and tools', () => {
  for (const route of [
    { executor: 'grok', cliReasoningEffort: 'ultra' }, { executor: 'agy', cliModel: 'a' },
    { executor: 'codex', cliModel: 'a & whoami' }, { executor: 'codex', cliModel: 3 },
    { provider: 'p', model: 'm', cliReasoningEffort: 'low' },
  ]) {
    assert.throws(() => normalizeConfig({ verifierRoute: route }), /cliModel|cliReasoningEffort/)
    assert.throws(() => normalizeMemberRoute(route), /cliModel|cliReasoningEffort/)
  }
})
