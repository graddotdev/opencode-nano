import type { SessionContext } from "@opencode/plugin/promise/session"
import type { CompressFlags } from "./config.js"
import { NANO_TOOL_DESCRIPTIONS } from "./prompts.js"

const PARAMETER_DESCRIPTION_LIMIT = 80
const UNKNOWN_DESCRIPTION_LIMIT = 200
const ABBREVIATIONS = new Set(["e.g", "i.e", "vs", "etc", "mr", "dr", "no"])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function tokenBefore(text: string, index: number): string {
  let start = index
  while (start > 0 && !/\s/.test(text.charAt(start - 1))) start -= 1
  let token = text.slice(start, index)
  while (token.length > 0 && "([{\"'`".includes(token.charAt(0))) token = token.slice(1)
  return token.toLowerCase()
}

function skipsPeriod(token: string): boolean {
  return ABBREVIATIONS.has(token) || /^v\d+$/.test(token)
}

export function firstSentence(text: string): string {
  const trimmed = text.trim()
  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed.charAt(index)
    if (char !== "." && char !== "!" && char !== "?") continue
    const next = trimmed.charAt(index + 1)
    if (next.length !== 0 && !/\s/.test(next)) continue
    if (char === "." && skipsPeriod(tokenBefore(trimmed, index))) continue
    return trimmed.slice(0, index + 1).trim()
  }
  return trimmed
}

function compressParameterDescriptions(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) compressParameterDescriptions(item)
    return
  }
  if (!isRecord(node)) return
  for (const key of Object.keys(node)) {
    const value = node[key]
    if (key === "description" && typeof value === "string") {
      const sentence = firstSentence(value)
      if (value.length > PARAMETER_DESCRIPTION_LIMIT && sentence.length < value.trim().length) node[key] = sentence
      continue
    }
    compressParameterDescriptions(value)
  }
}

export function compressTools(tools: SessionContext["tools"], flags: CompressFlags): void {
  for (const name of Object.keys(tools)) {
    const tool = tools[name]
    if (tool === undefined) continue
    if (flags.known && Object.hasOwn(NANO_TOOL_DESCRIPTIONS, name)) {
      const replacement = NANO_TOOL_DESCRIPTIONS[name]
      if (replacement !== undefined) tool.description = replacement
    } else if (
      flags.unknown &&
      !Object.hasOwn(NANO_TOOL_DESCRIPTIONS, name) &&
      typeof tool.description === "string" &&
      tool.description.length > UNKNOWN_DESCRIPTION_LIMIT
    ) {
      tool.description = firstSentence(tool.description).slice(0, UNKNOWN_DESCRIPTION_LIMIT)
    }
    if (!flags.params) continue
    try {
      const clone = structuredClone(tool.input)
      compressParameterDescriptions(clone)
      tool.input = clone
    } catch {
      continue
    }
  }
}
