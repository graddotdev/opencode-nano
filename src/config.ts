import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export type PresetName = "minimal" | "balanced" | "compact"

export type CompressOption =
  | boolean
  | "known"
  | "all"
  | { known?: boolean; unknown?: boolean; params?: boolean }

export interface CompressFlags {
  known: boolean
  unknown: boolean
  params: boolean
}

export interface ToolsRule {
  keep?: string[]
  drop?: string[]
  compress?: CompressOption
}

export interface SystemRule {
  project?: boolean
  skills?: "auto" | boolean
  singleMessage?: boolean
}

export interface ModelRule {
  preset?: PresetName
  agents?: string[]
  tools?: string[] | ToolsRule
  system?: SystemRule
}

export type ModelEntry = boolean | PresetName | ModelRule

export interface NanoConfig {
  enabled: boolean
  debug: boolean
  defaults: {
    preset: PresetName
    agents: string[]
    tools: { compress: CompressFlags }
    system: {
      project: boolean
      skills: "auto" | boolean
      singleMessage: boolean
    }
  }
  models: Record<string, ModelEntry>
}

export interface ConfigLocations {
  globalPath?: string
  projectPath?: string
}

export interface ResolvedPolicy {
  agents: string[]
  tools: {
    keep: string[]
    drop: string[]
    compress: CompressFlags
  }
  system: {
    project: boolean
    skills: "auto" | boolean
    singleMessage: boolean
  }
}

export interface ResolveResult {
  matched: boolean
  reason?: "model"
  matchedRules: string[]
  preset: PresetName | null
  policy: ResolvedPolicy | null
}

export const BUILTIN_MODELS: Record<string, ModelEntry> = {
  "ollama/*": "balanced",
  "lmstudio/*": "balanced",
  "omlx/*": "balanced",
  "openai-compatible/*": "balanced",
  "local/*": "balanced",
}

interface PresetLists {
  keep: readonly string[]
  drop: readonly string[]
}

const PRESETS: Record<PresetName, PresetLists> = {
  minimal: { keep: ["read", "edit", "write", "shell"], drop: [] },
  balanced: { keep: ["read", "edit", "write", "shell", "grep", "glob"], drop: [] },
  compact: { keep: [], drop: [] },
}

interface ParsedLayer {
  enabled?: boolean
  debug?: boolean
  preset?: PresetName
  agents?: string[]
  compress?: CompressOption
  project?: boolean
  skills?: "auto" | boolean
  singleMessage?: boolean
  modelsDefined: boolean
  models: Array<{ pattern: string; entry: ModelEntry }>
}

interface MutablePolicy {
  preset: PresetName
  agents: string[]
  tools: {
    keep: string[]
    drop: string[]
    compress: CompressFlags
  }
  system: ResolvedPolicy["system"]
}

interface RankedRule {
  pattern: string
  entry: ModelEntry
  tier: number
  literals: number
  order: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false
  for (const item of value) {
    if (typeof item !== "string") return false
  }
  return true
}

function looseStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const names: string[] = []
  for (const item of value) {
    if (typeof item === "string") names.push(item)
  }
  return names
}

function isPreset(value: unknown): value is PresetName {
  return value === "minimal" || value === "balanced" || value === "compact"
}

function readCompressOption(value: unknown): CompressOption | undefined {
  if (typeof value === "boolean") return value
  if (value === "known" || value === "all") return value
  if (!isRecord(value)) return undefined
  const option: { known?: boolean; unknown?: boolean; params?: boolean } = {}
  if (typeof value.known === "boolean") option.known = value.known
  if (typeof value.unknown === "boolean") option.unknown = value.unknown
  if (typeof value.params === "boolean") option.params = value.params
  return option
}

function parseTools(value: unknown): string[] | ToolsRule | undefined {
  if (Array.isArray(value)) return looseStrings(value)
  if (!isRecord(value)) return undefined
  const rule: ToolsRule = {}
  if (Array.isArray(value.keep)) rule.keep = looseStrings(value.keep)
  if (Array.isArray(value.drop)) rule.drop = looseStrings(value.drop)
  if (Object.hasOwn(value, "compress")) {
    const compress = readCompressOption(value.compress)
    if (compress !== undefined) rule.compress = compress
  }
  return rule
}

function parseSystem(value: unknown): SystemRule | undefined {
  if (!isRecord(value)) return undefined
  const system: SystemRule = {}
  if (typeof value.project === "boolean") system.project = value.project
  if (typeof value.skills === "boolean" || value.skills === "auto") system.skills = value.skills
  if (typeof value.singleMessage === "boolean") system.singleMessage = value.singleMessage
  return system
}

function parseModelEntry(value: unknown): ModelEntry | undefined {
  if (typeof value === "boolean") return value
  if (isPreset(value)) return value
  if (!isRecord(value)) return undefined
  const rule: ModelRule = {}
  if (isPreset(value.preset)) rule.preset = value.preset
  if (isStringArray(value.agents)) rule.agents = [...value.agents]
  if (Object.hasOwn(value, "tools")) {
    const tools = parseTools(value.tools)
    if (tools !== undefined) rule.tools = tools
  }
  if (Object.hasOwn(value, "system")) {
    const system = parseSystem(value.system)
    if (system !== undefined) rule.system = system
  }
  return rule
}

function parseLayer(input: unknown): ParsedLayer {
  const record = isRecord(input) ? input : {}
  const defaults = isRecord(record.defaults) ? record.defaults : {}
  const tools = isRecord(defaults.tools) ? defaults.tools : {}
  const system = isRecord(defaults.system) ? defaults.system : {}
  const layer: ParsedLayer = {
    modelsDefined: isRecord(record.models),
    models: [],
  }
  if (typeof record.enabled === "boolean") layer.enabled = record.enabled
  if (typeof record.debug === "boolean") layer.debug = record.debug
  if (isPreset(defaults.preset)) layer.preset = defaults.preset
  if (isStringArray(defaults.agents)) layer.agents = [...defaults.agents]
  if (Object.hasOwn(tools, "compress")) {
    const compress = readCompressOption(tools.compress)
    if (compress !== undefined) layer.compress = compress
  }
  if (typeof system.project === "boolean") layer.project = system.project
  if (typeof system.skills === "boolean" || system.skills === "auto") layer.skills = system.skills
  if (typeof system.singleMessage === "boolean") layer.singleMessage = system.singleMessage
  if (!isRecord(record.models)) return layer
  for (const pattern of Object.keys(record.models)) {
    const entry = parseModelEntry(record.models[pattern])
    if (entry === undefined) continue
    layer.models.push({ pattern, entry })
  }
  return layer
}

function normalizeCompressName(option: "known" | "all"): CompressFlags {
  switch (option) {
    case "all":
      return { known: true, unknown: true, params: true }
    case "known":
      return { known: true, unknown: false, params: true }
    default: {
      const unexpected: never = option
      throw new Error(`unexpected compress option ${String(unexpected)}`)
    }
  }
}

function normalizeCompress(option: CompressOption, inherited: CompressFlags): CompressFlags {
  switch (typeof option) {
    case "boolean":
      if (option) return { known: true, unknown: true, params: true }
      return { known: false, unknown: false, params: false }
    case "string":
      return normalizeCompressName(option)
    case "object":
      return {
        known: typeof option.known === "boolean" ? option.known : inherited.known,
        unknown: typeof option.unknown === "boolean" ? option.unknown : inherited.unknown,
        params: typeof option.params === "boolean" ? option.params : inherited.params,
      }
    default: {
      const unexpected: never = option
      throw new Error(`unexpected compress option ${String(unexpected)}`)
    }
  }
}

function mergeLayers(layers: readonly ParsedLayer[]): NanoConfig {
  let enabled = true
  let debug = false
  let preset: PresetName = "balanced"
  let agents = ["build", "plan"]
  let compress: CompressFlags = { known: true, unknown: true, params: true }
  let project = true
  let skills: "auto" | boolean = "auto"
  let singleMessage = true
  let modelsDefined = false
  const models: Record<string, ModelEntry> = {}
  for (const layer of layers) {
    if (layer.enabled !== undefined) enabled = layer.enabled
    if (layer.debug !== undefined) debug = layer.debug
    if (layer.preset !== undefined) preset = layer.preset
    if (layer.agents !== undefined) agents = [...layer.agents]
    if (layer.compress !== undefined) compress = normalizeCompress(layer.compress, compress)
    if (layer.project !== undefined) project = layer.project
    if (layer.skills !== undefined) skills = layer.skills
    if (layer.singleMessage !== undefined) singleMessage = layer.singleMessage
    if (!layer.modelsDefined) continue
    modelsDefined = true
    for (const item of layer.models) {
      if (Object.hasOwn(models, item.pattern)) delete models[item.pattern]
      models[item.pattern] = item.entry
    }
  }
  if (!modelsDefined) {
    for (const pattern of Object.keys(BUILTIN_MODELS)) {
      const entry = BUILTIN_MODELS[pattern]
      if (entry === undefined) continue
      models[pattern] = entry
    }
  }
  return {
    enabled,
    debug,
    defaults: {
      preset,
      agents,
      tools: { compress },
      system: { project, skills, singleMessage },
    },
    models,
  }
}

function readConfigFile(filePath: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"))
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function parseConfig(input: unknown): NanoConfig {
  return mergeLayers([parseLayer(input)])
}

export function configLocations(projectDirectory: string): ConfigLocations {
  return {
    globalPath: join(homedir(), ".config", "opencode", "opencode-nano.json"),
    projectPath: join(projectDirectory, ".opencode", "opencode-nano.json"),
  }
}

export function loadConfig(locations?: ConfigLocations, inline?: unknown): NanoConfig {
  const globalPath = locations?.globalPath ?? join(homedir(), ".config", "opencode", "opencode-nano.json")
  const globalLayer = parseLayer(readConfigFile(globalPath))
  const projectInput = locations?.projectPath === undefined ? {} : readConfigFile(locations.projectPath)
  const inlineInput = isRecord(inline) ? inline : {}
  return mergeLayers([globalLayer, parseLayer(projectInput), parseLayer(inlineInput)])
}

function globSource(pattern: string): string {
  let source = ""
  for (const char of pattern) {
    if (char === "*") {
      source += ".*"
      continue
    }
    if (char === "?") {
      source += "."
      continue
    }
    if ("\\^$+.()|[]{}".includes(char)) {
      source += `\\${char}`
      continue
    }
    source += char
  }
  return source
}

export function globMatch(pattern: string, value: string): boolean {
  try {
    return new RegExp(`^${globSource(pattern)}$`, "i").test(value)
  } catch {
    return false
  }
}

function splitPattern(pattern: string): { providerGlob: string; modelGlob: string } {
  if (pattern === "*") return { providerGlob: "*", modelGlob: "*" }
  const slash = pattern.indexOf("/")
  if (slash < 0) return { providerGlob: pattern, modelGlob: "*" }
  return { providerGlob: pattern.slice(0, slash), modelGlob: pattern.slice(slash + 1) }
}

function wildcardOnly(glob: string): boolean {
  if (glob.length === 0) return false
  for (const char of glob) {
    if (char !== "*") return false
  }
  return true
}

function literalCount(glob: string): number {
  let count = 0
  for (const char of glob) {
    if (char !== "*" && char !== "?") count += 1
  }
  return count
}

function patternTier(providerGlob: string, modelGlob: string): number {
  const providerWild = wildcardOnly(providerGlob)
  const modelWild = wildcardOnly(modelGlob)
  if (providerWild && modelWild) return 0
  if (providerWild || modelWild) return 1
  if (
    providerGlob.includes("*") ||
    providerGlob.includes("?") ||
    modelGlob.includes("*") ||
    modelGlob.includes("?")
  ) {
    return 2
  }
  return 3
}

function presetLists(name: PresetName): PresetLists {
  switch (name) {
    case "minimal":
      return PRESETS.minimal
    case "balanced":
      return PRESETS.balanced
    case "compact":
      return PRESETS.compact
    default: {
      const unexpected: never = name
      throw new Error(`unexpected preset ${String(unexpected)}`)
    }
  }
}

function copyCompress(flags: CompressFlags): CompressFlags {
  return { known: flags.known, unknown: flags.unknown, params: flags.params }
}

function applyPreset(state: MutablePolicy, name: PresetName, compress: CompressFlags): void {
  const lists = presetLists(name)
  state.preset = name
  state.tools.keep = [...lists.keep]
  state.tools.drop = [...lists.drop]
  state.tools.compress = copyCompress(compress)
}

function applyTools(state: MutablePolicy, tools: string[] | ToolsRule): void {
  if (Array.isArray(tools)) {
    state.tools.keep = [...tools]
    state.tools.drop = []
    return
  }
  if (tools.keep !== undefined) state.tools.keep = [...tools.keep]
  if (tools.drop !== undefined) state.tools.drop = [...tools.drop]
  if (tools.compress !== undefined) state.tools.compress = normalizeCompress(tools.compress, state.tools.compress)
}

function applySystem(state: MutablePolicy, system: SystemRule): void {
  if (system.project !== undefined) state.system.project = system.project
  if (system.skills !== undefined) state.system.skills = system.skills
  if (system.singleMessage !== undefined) state.system.singleMessage = system.singleMessage
}

function applyRule(state: MutablePolicy, rule: ModelRule, compress: CompressFlags): void {
  if (rule.preset !== undefined) applyPreset(state, rule.preset, compress)
  if (rule.agents !== undefined) state.agents = [...rule.agents]
  if (rule.tools !== undefined) applyTools(state, rule.tools)
  if (rule.system !== undefined) applySystem(state, rule.system)
}

function applyEntry(state: MutablePolicy, entry: ModelEntry, defaultsPreset: PresetName, compress: CompressFlags): void {
  if (entry === false) return
  switch (typeof entry) {
    case "boolean":
      applyPreset(state, defaultsPreset, compress)
      return
    case "string":
      applyPreset(state, entry, compress)
      return
    case "object":
      applyRule(state, entry, compress)
      return
    default: {
      const unexpected: never = entry
      throw new Error(`unexpected model entry ${String(unexpected)}`)
    }
  }
}

function startPolicy(config: NanoConfig): MutablePolicy {
  const lists = presetLists(config.defaults.preset)
  return {
    preset: config.defaults.preset,
    agents: [...config.defaults.agents],
    tools: {
      keep: [...lists.keep],
      drop: [...lists.drop],
      compress: copyCompress(config.defaults.tools.compress),
    },
    system: {
      project: config.defaults.system.project,
      skills: config.defaults.system.skills,
      singleMessage: config.defaults.system.singleMessage,
    },
  }
}

function compareRank(left: RankedRule, right: RankedRule): number {
  if (left.tier !== right.tier) return left.tier - right.tier
  if (left.literals !== right.literals) return left.literals - right.literals
  return left.order - right.order
}

function unmatched(matchedRules: string[]): ResolveResult {
  return { matched: false, reason: "model", matchedRules, preset: null, policy: null }
}

export function resolveModel(config: NanoConfig, model: { providerID: string; id: string }): ResolveResult {
  const ranked: RankedRule[] = []
  let order = 0
  for (const pattern of Object.keys(config.models)) {
    const entry = config.models[pattern]
    if (entry === undefined) continue
    order += 1
    const parts = splitPattern(pattern)
    if (!globMatch(parts.providerGlob, model.providerID) || !globMatch(parts.modelGlob, model.id)) continue
    ranked.push({
      pattern,
      entry,
      tier: patternTier(parts.providerGlob, parts.modelGlob),
      literals: literalCount(parts.providerGlob) + literalCount(parts.modelGlob),
      order,
    })
  }
  ranked.sort(compareRank)
  const matchedRules = ranked.map((rule) => rule.pattern)
  const highest = ranked[ranked.length - 1]
  if (highest === undefined || highest.entry === false) return unmatched(matchedRules)
  let policy = startPolicy(config)
  for (const rule of ranked) {
    if (rule.entry === false) {
      policy = startPolicy(config)
      continue
    }
    applyEntry(policy, rule.entry, config.defaults.preset, config.defaults.tools.compress)
  }
  return {
    matched: true,
    matchedRules,
    preset: policy.preset,
    policy: { agents: policy.agents, tools: policy.tools, system: policy.system },
  }
}
