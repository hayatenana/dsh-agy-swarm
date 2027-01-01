import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// 外部角色预设：环境变量 WHALE_POD_PRESETS_FILE、配置 presets_file，或插件同级 ../presets/presets.json。
export const DEFAULT_PRESETS_PATH = 'C:\\MAVE\\port\\whale-pod-v2\\presets\\presets.json'
const HERE = path.dirname(fileURLToPath(import.meta.url))
const SIBLING_DEFAULT = path.resolve(HERE, '..', '..', 'presets', 'presets.json')

export function resolvePresetsPath(config = {}, env = process.env) {
  const configured = typeof config?.presets_file === 'string' ? config.presets_file.trim() : ''
  if (configured) return path.resolve(configured)
  const fromEnv = typeof env?.WHALE_POD_PRESETS_FILE === 'string' ? env.WHALE_POD_PRESETS_FILE.trim() : ''
  if (fromEnv) return path.resolve(fromEnv)
  if (fs.existsSync(SIBLING_DEFAULT)) return SIBLING_DEFAULT
  return DEFAULT_PRESETS_PATH
}

const cache = new Map()

/** Read the presets JSON; never throws — callers decide whether a missing file is fatal. */
export function readPresets({ config = {}, env = process.env, file } = {}) {
  const resolved = file ? path.resolve(file) : resolvePresetsPath(config, env)
  try {
    const stat = fs.statSync(resolved)
    if (!stat.isFile()) return { path: resolved, exists: false, presets: null, error: 'not a file' }
    const cached = cache.get(resolved)
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return { path: resolved, exists: true, presets: cached.presets, error: cached.error }
    }
    const raw = fs.readFileSync(resolved, 'utf8')
    let presets = null
    let error = null
    try {
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.roles)) error = 'presets JSON must contain a roles array'
      else presets = parsed
    } catch (failure) {
      error = 'invalid presets JSON: ' + String(failure?.message ?? failure)
    }
    cache.set(resolved, { mtimeMs: stat.mtimeMs, size: stat.size, presets, error })
    return { path: resolved, exists: true, presets, error }
  } catch (failure) {
    if (failure?.code === 'ENOENT') return { path: resolved, exists: false, presets: null, error: 'presets file not found' }
    return { path: resolved, exists: false, presets: null, error: String(failure?.message ?? failure) }
  }
}

export function findPreset(presets, id) {
  const roles = Array.isArray(presets?.roles) ? presets.roles : []
  const key = String(id ?? '').trim()
  if (!key) return null
  return roles.find(role => role?.id === key)
    ?? roles.find(role => String(role?.id ?? '').toLowerCase() === key.toLowerCase())
    ?? null
}

export function presetIds(presets) {
  return (Array.isArray(presets?.roles) ? presets.roles : []).map(role => role?.id).filter(Boolean)
}

/** Prepend preset duties/boundaries/deliverables to a brief (idempotent). */
export function presetBrief(preset, brief) {
  const lines = [`[Preset: ${preset.id}${preset.name ? ' · ' + preset.name : ''}]`]
  const list = (title, values) => {
    if (!Array.isArray(values) || !values.length) return
    lines.push(title + ':')
    for (const value of values) lines.push('- ' + String(value))
  }
  list('Duties', preset.duties)
  list('Boundaries', preset.boundaries)
  list('Deliverables', preset.deliverables)
  if (preset.notes) lines.push('Notes: ' + String(preset.notes))
  const header = lines.join('\n')
  const text = String(brief ?? '').trim()
  return text.startsWith(header) ? text : `${header}\n\nTask brief:\n${text}`
}

/** Fill default model / display name and inject preset duties+boundaries into one worker spec. */
export function applyPresetToWorker(worker, presets) {
  if (!worker || worker.preset === undefined || worker.preset === null || worker.preset === '') return worker
  const role = findPreset(presets, worker.preset)
  if (!role) {
    const available = presetIds(presets)
    throw new Error(`Unknown preset "${worker.preset}". Available presets: ${available.length ? available.join(', ') : '(none loaded)'}.`)
  }
  const out = { ...worker }
  const model = role.defaultModel
  if (!out.route && model && typeof model.provider === 'string' && model.provider
    && typeof model.model === 'string' && model.model) {
    out.route = { provider: model.provider, model: model.model,
      ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}) }
  }
  out.brief = presetBrief(role, out.brief)
  if (!out.displayName && role.name) out.displayName = String(role.name).slice(0, 24)
  return out
}

/** Apply presets to a whole swarm_assign worker list; throws a clear error when presets are needed but unavailable. */
export function prepareWorkersWithPresets(workers, presetData) {
  const list = Array.isArray(workers) ? workers : []
  const usesPreset = list.some(worker => worker && worker.preset !== undefined && worker.preset !== null && worker.preset !== '')
  if (!usesPreset) return { workers: list, presets: presetData }
  if (!presetData?.presets) {
    const reason = presetData?.error || 'presets file is unavailable'
    throw new Error(`Cannot apply preset: ${reason} (looked at ${presetData?.path ?? 'unknown path'}).`)
  }
  return { workers: list.map(worker => applyPresetToWorker(worker, presetData.presets)), presets: presetData }
}

/** Human-readable preset list for the swarm_presets tool. */
export function presetSummary(presetData) {
  const presets = presetData?.presets
  if (!presets) return `Presets unavailable (${presetData?.path ?? 'unknown path'}): ${presetData?.error ?? 'not loaded'}`
  const roles = Array.isArray(presets.roles) ? presets.roles : []
  const lines = [`Presets: ${presetData.path} (version ${presets.version ?? '?'}, ${roles.length} roles)`]
  for (const role of roles) {
    const model = role.defaultModel
      ? `${role.defaultModel.provider}/${role.defaultModel.model}${role.defaultModel.reasoningEffort ? ' · ' + role.defaultModel.reasoningEffort : ''}`
      : 'inherit'
    const duties = Array.isArray(role.duties) ? role.duties.length : 0
    const boundaries = Array.isArray(role.boundaries) ? role.boundaries.length : 0
    lines.push(`- ${role.id}${role.name ? ' (' + role.name + ')' : ''} · model ${model} · duties ${duties} · boundaries ${boundaries}${role.optional ? ' · optional' : ''}`)
  }
  const types = Array.isArray(presets.taskTypes) ? presets.taskTypes.map(item => item.id).filter(Boolean) : []
  if (types.length) lines.push('Task types: ' + types.join(', '))
  return lines.join('\n')
}

const locale = (zh, en) => Object.freeze({ zh, en })

/** Convert presets.json into the settings-page options shape (taskTypes/roles with zh/en). */
export function presetsToOptions(presets) {
  const taskTypes = (Array.isArray(presets?.taskTypes) ? presets.taskTypes : []).map(type => ({
    id: type.id,
    label: locale(type.name ?? type.id, type.name ?? type.id),
    description: locale(type.description ?? '', type.description ?? ''),
    keywords: [type.id, ...(type.name ? [type.name] : [])].filter(Boolean),
    examples: Array.isArray(type.examples) ? [...type.examples] : [],
  }))
  const roles = (Array.isArray(presets?.roles) ? presets.roles : []).map(role => {
    const duties = Array.isArray(role.duties) ? role.duties : []
    const boundaries = Array.isArray(role.boundaries) ? role.boundaries : []
    const deliverables = Array.isArray(role.deliverables) ? role.deliverables : []
    const summary = [...duties, ...boundaries].join(' ')
    const brief = [
      ...duties.map(item => 'Duties: ' + item),
      ...boundaries.map(item => 'Boundary: ' + item),
      ...deliverables.map(item => 'Deliverable: ' + item),
      ...(role.notes ? ['Notes: ' + role.notes] : []),
    ].join('\n')
    return {
      id: role.id,
      alias: role.id,
      label: locale(role.name ?? role.id, role.name ?? role.id),
      description: locale(duties[0] ?? summary.slice(0, 120), duties[0] ?? summary.slice(0, 120)),
      brief: locale(brief, brief),
      ...(role.defaultModel ? { defaultModel: { ...role.defaultModel } } : {}),
      taskTypes: Array.isArray(role.taskTypes) ? [...role.taskTypes] : [],
      optional: role.optional === true,
      duties: [...duties], boundaries: [...boundaries], deliverables: [...deliverables],
      notes: role.notes ?? '',
    }
  })
  return { taskTypes, roles }
}
