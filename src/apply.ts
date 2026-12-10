import { appendFileSync, mkdirSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { globMatch, resolveModel, type NanoConfig, type PresetName, type ResolvedPolicy } from "./config.js"
import { compressTools, firstSentence } from "./compress-tools.js"
import { extractPreserved } from "./extract.js"
import { NANO_TOOL_SNIPPETS } from "./prompts.js"

export interface UsageStats {
  chars: number
  estTokens: number
}

export interface ApplyResult {
  matched: boolean
  reason?: "disabled" | "agent" | "model"
  stripped: string[]
  systemBefore: UsageStats
  systemAfter: UsageStats
  toolDescriptionsBefore: UsageStats
  toolDescriptionsAfter: UsageStats
}

export interface ToolSize {
  name: string
  charsBefore: number
  charsAfter: number
}

export interface SectionStats {
  base: UsageStats
  environment: UsageStats
  project: UsageStats
  skills: UsageStats
}

export interface DebugRecord {
  timestamp: string
  providerID: string
  modelID: string
  agent: string | null
  matched: boolean
  reason?: "disabled" | "agent" | "model"
  matchedRules: string[]
  preset: PresetName | null
  system: {
    before: UsageStats
    after: UsageStats
  }
  sections: SectionStats
  toolDescriptions: {
    before: UsageStats
    after: UsageStats
  }
  toolsJson: {
    before: number
    after: number
  }
  toolsBreakdown: ToolSize[]
  stripped: string[]
}

interface ModelRef {
  providerID: string
  id: string
}

interface Outcome {
  matched: boolean
  reason?: "disabled" | "agent" | "model"
  matchedRules: string[]
  preset: PresetName | null
  policy: ResolvedPolicy | null
}

const BLOCKED_AGENTS = new Set(["compaction", "title", "summary"])

const INTRO =
  "You are an expert coding assistant operating inside OpenCode, a coding agent harness. You help users by reading files, executing commands, editing code, and writing new files."

const STATIC_GUIDELINES = [
  "- Prefer parallelizing independent tool calls.",
  "- Keep changes consistent with surrounding code style and patterns.",
  "- Treat <system-update> blocks and background harness XML as system input, not user speech; never echo those XML tags.",
  "- Be concise in your responses.",
  "- Show file paths clearly when working with files.",
]

function usage(chars: number): UsageStats {
  return { chars, estTokens: Math.ceil(chars / 4) }
}

function emptySections(): SectionStats {
  return {
    base: usage(0),
    environment: usage(0),
    project: usage(0),
    skills: usage(0),
  }
}

function readAgent(event: SessionContext): string {
  if (!("agent" in event)) return ""
  const agent: unknown = event.agent
  if (typeof agent === "string") return agent
  if (typeof agent !== "object" || agent === null) return ""
  if (!("name" in agent) && !("id" in agent)) return ""
  const name = "name" in agent ? agent.name : undefined
  if (typeof name === "string" && name.length > 0) return name
  const id = "id" in agent ? agent.id : undefined
  if (typeof id === "string" && id.length > 0) return id
  return ""
}

function readModel(event: SessionContext): ModelRef {
  const providerID: unknown = event.model.providerID
  const id: unknown = event.model.id
  return {
    providerID: typeof providerID === "string" ? providerID : "",
    id: typeof id === "string" ? id : "",
  }
}

function agentListed(agent: string, allowed: readonly string[]): boolean {
  if (agent.length === 0) return true
  const lower = agent.toLowerCase()
  for (const name of allowed) {
    if (name.toLowerCase() === lower) return true
  }
  return false
}

function decide(agent: string, model: ModelRef, config: NanoConfig): Outcome {
  if (!config.enabled) {
    return { matched: false, reason: "disabled", matchedRules: [], preset: null, policy: null }
  }
  const resolution = resolveModel(config, model)
  if (agent.length > 0 && BLOCKED_AGENTS.has(agent.toLowerCase())) {
    return { matched: false, reason: "agent", matchedRules: resolution.matchedRules, preset: null, policy: null }
  }
  if (!resolution.matched || resolution.policy === null || resolution.preset === null) {
    return { matched: false, reason: "model", matchedRules: resolution.matchedRules, preset: null, policy: null }
  }
  if (!agentListed(agent, resolution.policy.agents)) {
    return { matched: false, reason: "agent", matchedRules: resolution.matchedRules, preset: null, policy: null }
  }
  return {
    matched: true,
    matchedRules: resolution.matchedRules,
    preset: resolution.preset,
    policy: resolution.policy,
  }
}

function measureSystem(parts: SessionContext["system"]): UsageStats {
  let chars = 0
  for (const part of parts) chars += part.text.length
  return usage(chars)
}

function measureDescriptions(tools: SessionContext["tools"]): UsageStats {
  let chars = 0
  for (const name of Object.keys(tools)) {
    const tool = tools[name]
    if (tool === undefined) continue
    if (typeof tool.description === "string") chars += tool.description.length
  }
  return usage(chars)
}

function jsonLength(value: unknown): number {
  return JSON.stringify(value).length
}

function snapshotTools(tools: SessionContext["tools"]): Map<string, number> {
  const sizes = new Map<string, number>()
  for (const name of Object.keys(tools)) {
    const tool = tools[name]
    if (tool === undefined) continue
    sizes.set(name, jsonLength(tool))
  }
  return sizes
}

function compareTools(left: ToolSize, right: ToolSize): number {
  if (left.charsAfter !== right.charsAfter) return right.charsAfter - left.charsAfter
  if (left.charsBefore !== right.charsBefore) return right.charsBefore - left.charsBefore
  if (left.name < right.name) return -1
  if (left.name > right.name) return 1
  return 0
}

function toolsBreakdown(before: ReadonlyMap<string, number>, tools: SessionContext["tools"]): ToolSize[] {
  const rows: ToolSize[] = []
  for (const [name, charsBefore] of before) {
    const tool = tools[name]
    const charsAfter = tool === undefined ? 0 : jsonLength(tool)
    rows.push({ name, charsBefore, charsAfter })
  }
  rows.sort(compareTools)
  return rows
}

function matchesAny(patterns: readonly string[], name: string): boolean {
  for (const pattern of patterns) {
    if (globMatch(pattern, name)) return true
  }
  return false
}

function filterTools(tools: SessionContext["tools"], keep: readonly string[], drop: readonly string[]): string[] {
  const removed: string[] = []
  if (keep.length > 0) {
    for (const name of Object.keys(tools)) {
      if (matchesAny(keep, name)) continue
      delete tools[name]
      removed.push(name)
    }
  }
  for (const pattern of drop) {
    for (const name of Object.keys(tools)) {
      if (!globMatch(pattern, name)) continue
      delete tools[name]
      removed.push(name)
    }
  }
  return removed
}

function includeSkills(skills: ResolvedPolicy["system"]["skills"], tools: SessionContext["tools"]): boolean {
  switch (skills) {
    case true:
      return true
    case false:
      return false
    case "auto":
      return Object.hasOwn(tools, "skill")
    default: {
      const unexpected: never = skills
      throw new Error(`unexpected skills ${String(unexpected)}`)
    }
  }
}

function snippetFor(name: string, description: string): string {
  if (Object.prototype.hasOwnProperty.call(NANO_TOOL_SNIPPETS, name)) {
    const snippet = NANO_TOOL_SNIPPETS[name]
    if (typeof snippet === "string") return snippet
  }
  const sentence = firstSentence(description).trim()
  if (sentence.length <= 120) return sentence
  return sentence.slice(0, 120)
}

function shellName(names: readonly string[]): "shell" | "bash" | undefined {
  if (names.includes("shell")) return "shell"
  if (names.includes("bash")) return "bash"
  return undefined
}

function explorerNames(names: readonly string[]): string[] {
  const found: string[] = []
  for (const name of ["grep", "glob", "list"]) {
    if (names.includes(name)) found.push(name)
  }
  return found
}

function dynamicGuidelines(names: readonly string[], agent: string): string[] {
  const lines: string[] = []
  const shell = shellName(names)
  const explorers = explorerNames(names)
  if (shell !== undefined && explorers.length === 0) {
    lines.push(`- Use ${shell} for file operations like ls, rg, fd.`)
  }
  if (shell !== undefined && explorers.length > 0) {
    lines.push(`- Prefer ${explorers.join("/")} over ${shell} for file exploration (faster, respects .gitignore).`)
  }
  if (names.includes("read")) lines.push("- Use read to examine files instead of cat, head, or sed.")
  if (names.includes("edit")) {
    lines.push("- Always read a file before editing it. Use edit for surgical changes with exact, unique oldString matches.")
  }
  if (names.includes("write")) lines.push("- Use write only for new files or complete rewrites.")
  if (agent.toLowerCase() === "plan") {
    lines.push("- Plan mode is active: read-only research only; do not modify files or run mutating commands.")
  }
  return lines
}

function buildPrompt(tools: SessionContext["tools"], agent: string): string {
  const names = Object.keys(tools)
  const snippets = names.map((name) => {
    const tool = tools[name]
    const description = tool !== undefined && typeof tool.description === "string" ? tool.description : ""
    return `- ${name}: ${snippetFor(name, description)}`
  })
  const guidelines = [...dynamicGuidelines(names, agent), ...STATIC_GUIDELINES]
  return [INTRO, "", "Available tools:", ...snippets, "", "Guidelines:", ...guidelines].join("\n")
}

function joinSections(sections: readonly string[]): string {
  const present: string[] = []
  for (const section of sections) {
    const trimmed = section.trim()
    if (trimmed.length > 0) present.push(trimmed)
  }
  return present.join("\n\n").trimEnd()
}

function systemTexts(base: string, environment: string, project: string, skills: string, consolidate: boolean): string[] {
  const head = joinSections([base, environment])
  const tail = joinSections([project, skills])
  if (consolidate || tail.length === 0) return [joinSections([head, tail])]
  return [head, tail]
}

function textPart(text: string): SessionContext["system"][number] {
  return { type: "text", text }
}

function replaceSystem(system: SessionContext["system"], texts: readonly string[]): void {
  const parts = texts.map((text) => textPart(text))
  system.splice(0, system.length, ...parts)
}

function defaultDebugLogPath(): string {
  return join(homedir(), ".local", "state", "opencode", "opencode-nano.log")
}

function fallbackDebugLogPath(): string {
  return join(tmpdir(), "opencode-nano.log")
}

function appendLine(filePath: string, line: string): boolean {
  try {
    mkdirSync(dirname(filePath), { recursive: true })
    appendFileSync(filePath, line, "utf8")
    return true
  } catch {
    return false
  }
}

export function appendDebugRecord(record: unknown, filePath?: string): void {
  let line = ""
  try {
    line = `${JSON.stringify(record)}\n`
  } catch {
    return
  }
  const target = filePath === undefined || filePath.length === 0 ? defaultDebugLogPath() : filePath
  if (appendLine(target, line)) return
  const fallback = fallbackDebugLogPath()
  if (target === fallback) return
  appendLine(fallback, line)
}

function resolveDebugPath(path?: string): string {
  if (typeof path === "string" && path.length > 0) return path
  return defaultDebugLogPath()
}

function debugRecord(
  model: ModelRef,
  agent: string,
  result: ApplyResult,
  sections: SectionStats,
  toolsJsonBefore: number,
  toolsJsonAfter: number,
  breakdown: ToolSize[],
  matchedRules: string[],
  preset: PresetName | null,
): DebugRecord {
  const record: DebugRecord = {
    timestamp: new Date().toISOString(),
    providerID: model.providerID,
    modelID: model.id,
    agent: agent.length > 0 ? agent : null,
    matched: result.matched,
    matchedRules,
    preset,
    system: { before: result.systemBefore, after: result.systemAfter },
    sections,
    toolDescriptions: { before: result.toolDescriptionsBefore, after: result.toolDescriptionsAfter },
    toolsJson: { before: toolsJsonBefore, after: toolsJsonAfter },
    toolsBreakdown: breakdown,
    stripped: result.stripped,
  }
  if (result.reason !== undefined) record.reason = result.reason
  return record
}

export function applyContext(event: SessionContext, config: NanoConfig, logPath?: string): ApplyResult {
  const agent = readAgent(event)
  const model = readModel(event)
  const systemBefore = measureSystem(event.system)
  const toolDescriptionsBefore = measureDescriptions(event.tools)
  const toolsJsonBefore = jsonLength(event.tools)
  const sizesBefore = snapshotTools(event.tools)
  const decision = decide(agent, model, config)
  let stripped: string[] = []
  let sections = emptySections()
  if (decision.matched && decision.policy !== null) {
    const policy = decision.policy
    stripped = filterTools(event.tools, policy.tools.keep, policy.tools.drop)
    const preserved = extractPreserved(event.system, {
      project: policy.system.project,
      skills: includeSkills(policy.system.skills, event.tools),
    })
    const base = buildPrompt(event.tools, agent)
    sections = {
      base: usage(base.length),
      environment: usage(preserved.environment.length),
      project: usage(preserved.project.length),
      skills: usage(preserved.skills.length),
    }
    compressTools(event.tools, policy.tools.compress)
    const texts = systemTexts(
      base,
      preserved.environment,
      preserved.project,
      preserved.skills,
      policy.system.singleMessage,
    )
    replaceSystem(event.system, texts)
  }
  const result: ApplyResult = {
    matched: decision.matched,
    stripped,
    systemBefore,
    systemAfter: measureSystem(event.system),
    toolDescriptionsBefore,
    toolDescriptionsAfter: measureDescriptions(event.tools),
  }
  if (!decision.matched) result.reason = decision.reason
  if (config.debug) {
    appendDebugRecord(
      debugRecord(
        model,
        agent,
        result,
        sections,
        toolsJsonBefore,
        jsonLength(event.tools),
        toolsBreakdown(sizesBefore, event.tools),
        decision.matchedRules,
        decision.preset,
      ),
      resolveDebugPath(logPath),
    )
  }
  return result
}
