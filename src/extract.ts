import type { SessionContext } from "@opencode/plugin/promise/session"

export interface PreservedPieces {
  environment: string
  project: string
  skills: string
}

interface InstructionEntry {
  key: string
  text: string
}

interface EnvFields {
  cwd?: string
  platform?: string
  git?: string
}

type SystemPart = SessionContext["system"][number]

const DATE_PREFIXES = ["Today's date is now:", "Today's date is:", "Today's date:"]
const RESERVED_KEYS = new Set([
  "core/date",
  "core/environment",
  "core/skill-guidance",
  "core/instructions",
  "core/cwd-instructions",
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readField(value: unknown, key: string): unknown {
  if (!isRecord(value)) return undefined
  return value[key]
}

function isInstruction(value: unknown): value is InstructionEntry {
  if (!isRecord(value)) return false
  return typeof value.key === "string" && typeof value.text === "string"
}

function entriesFromPart(part: SystemPart): InstructionEntry[] {
  const metadata: unknown = part.metadata
  const experimental = readField(metadata, "experimental")
  const instructions = readField(experimental, "instructions")
  if (!Array.isArray(instructions)) return []
  const entries: InstructionEntry[] = []
  for (const item of instructions) {
    if (!isInstruction(item)) continue
    entries.push({ key: item.key, text: item.text })
  }
  return entries
}

function collectEntries(parts: readonly SystemPart[]): InstructionEntry[] {
  const entries: InstructionEntry[] = []
  for (const part of parts) entries.push(...entriesFromPart(part))
  return entries
}

function textForKey(entries: readonly InstructionEntry[], key: string): string | undefined {
  for (const entry of entries) {
    if (entry.key === key) return entry.text
  }
  return undefined
}

function stripDatePrefix(text: string): string {
  const trimmed = text.trim()
  const lower = trimmed.toLowerCase()
  for (const prefix of DATE_PREFIXES) {
    if (!lower.startsWith(prefix.toLowerCase())) continue
    return trimmed.slice(prefix.length).trim()
  }
  return trimmed
}

function dateFromParts(parts: readonly SystemPart[]): string {
  for (const part of parts) {
    for (const line of part.text.split(/\r?\n/)) {
      if (!/^today's date\b/i.test(line.trim())) continue
      return stripDatePrefix(line)
    }
  }
  return ""
}

function labeled(line: string, label: string): string | undefined {
  if (!line.startsWith(label)) return undefined
  const value = line.slice(label.length).trim()
  if (value.length === 0) return undefined
  return value
}

function parseEnvironment(text: string): EnvFields {
  const fields: EnvFields = {}
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    const cwd = labeled(trimmed, "Working directory:")
    if (cwd !== undefined && fields.cwd === undefined) fields.cwd = cwd
    const platform = labeled(trimmed, "Platform:")
    if (platform !== undefined && fields.platform === undefined) fields.platform = platform
    const git = labeled(trimmed, "Is directory a git repo:")
    if (git !== undefined && fields.git === undefined) fields.git = git
  }
  return fields
}

function parseEnvironmentFromParts(parts: readonly SystemPart[]): EnvFields {
  const fields: EnvFields = {}
  for (const part of parts) {
    const parsed = parseEnvironment(part.text)
    if (fields.cwd === undefined && parsed.cwd !== undefined) fields.cwd = parsed.cwd
    if (fields.platform === undefined && parsed.platform !== undefined) fields.platform = parsed.platform
    if (fields.git === undefined && parsed.git !== undefined) fields.git = parsed.git
  }
  return fields
}

function formatEnvironment(date: string, env: EnvFields): string {
  const lines: string[] = []
  if (date.length > 0) lines.push(`Current date: ${date}`)
  if (env.cwd !== undefined && env.cwd.length > 0) lines.push(`Working directory: ${env.cwd}`)
  if (env.platform !== undefined && env.platform.length > 0) lines.push(`Platform: ${env.platform}`)
  if (env.git !== undefined && env.git.length > 0) lines.push(`Git repo: ${env.git}`)
  return lines.join("\n")
}

function isSectionBreak(line: string): boolean {
  const trimmed = line.trim()
  if (trimmed.startsWith("Today's date:") || trimmed.startsWith("Today's date is")) return true
  if (trimmed.startsWith("Skills provide specialized instructions")) return true
  if (trimmed === "<env>" || trimmed === "</env>") return true
  if (trimmed.startsWith("<available_skills>") || trimmed.startsWith("</available_skills>")) return true
  return false
}

function instructionBlocks(text: string): string[] {
  const blocks: string[] = []
  let current: string[] | undefined
  const flush = () => {
    if (current === undefined) return
    const block = current.join("\n").trim()
    if (block.length > 0) blocks.push(block)
    current = undefined
  }
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("Instructions from:")) {
      flush()
      current = [line]
      continue
    }
    if (current === undefined) continue
    if (isSectionBreak(line)) {
      flush()
      continue
    }
    current.push(line)
  }
  flush()
  return blocks
}

function addText(texts: string[], text: string): void {
  const trimmed = text.trim()
  if (trimmed.length === 0) return
  for (let index = texts.length - 1; index >= 0; index -= 1) {
    const item = texts[index]
    if (item === undefined) continue
    if (item === trimmed || item.includes(trimmed)) return
    if (trimmed.includes(item)) texts.splice(index, 1)
  }
  texts.push(trimmed)
}

function hasInstructionList(part: SystemPart): boolean {
  const metadata: unknown = part.metadata
  const experimental = readField(metadata, "experimental")
  const instructions = readField(experimental, "instructions")
  return Array.isArray(instructions)
}

function projectTexts(entries: readonly InstructionEntry[], parts: readonly SystemPart[]): string[] {
  const texts: string[] = []
  for (const entry of entries) {
    if (entry.key === "core/instructions") addText(texts, entry.text)
  }
  for (const entry of entries) {
    if (entry.key === "core/cwd-instructions") addText(texts, entry.text)
  }
  for (const entry of entries) {
    if (RESERVED_KEYS.has(entry.key)) continue
    if (entry.text.includes("Instructions from:")) addText(texts, entry.text)
  }
  for (const part of parts) {
    if (hasInstructionList(part)) continue
    if (!part.text.includes("Instructions from:")) continue
    for (const block of instructionBlocks(part.text)) addText(texts, block)
  }
  return texts
}

function formatProject(texts: readonly string[]): string {
  if (texts.length === 0) return ""
  return `# Project Context\n\n${texts.join("\n\n")}`
}

function cutSkills(text: string): string {
  const marker = "Skills provide specialized instructions"
  const markerAt = text.indexOf(marker)
  const xmlAt = text.indexOf("<available_skills>")
  const qualifies = text.trimStart().startsWith(marker) || xmlAt >= 0
  if (!qualifies) return ""
  let start = markerAt
  if (start < 0 || (xmlAt >= 0 && xmlAt < start)) start = xmlAt
  if (start < 0) return ""
  let slice = text.slice(start)
  const markers = ["\nInstructions from:", "\nToday's date:", "\nToday's date is", "\n<env>"]
  let end = slice.length
  for (const token of markers) {
    const at = slice.indexOf(token)
    if (at >= 0 && at < end) end = at
  }
  return slice.slice(0, end).trim()
}

function skillsText(entries: readonly InstructionEntry[], parts: readonly SystemPart[]): string {
  const guided = textForKey(entries, "core/skill-guidance")
  if (guided !== undefined) return guided
  for (const part of parts) {
    const extracted = cutSkills(part.text)
    if (extracted.length > 0) return extracted
  }
  return ""
}

export function extractPreserved(
  parts: SessionContext["system"],
  config: { project: boolean; skills: boolean },
): PreservedPieces {
  const entries = collectEntries(parts)
  const dateText = textForKey(entries, "core/date")
  const date = dateText !== undefined ? stripDatePrefix(dateText) : dateFromParts(parts)
  const envText = textForKey(entries, "core/environment")
  const env = envText !== undefined ? parseEnvironment(envText) : parseEnvironmentFromParts(parts)
  return {
    environment: formatEnvironment(date, env),
    project: config.project ? formatProject(projectTexts(entries, parts)) : "",
    skills: config.skills ? skillsText(entries, parts) : "",
  }
}
