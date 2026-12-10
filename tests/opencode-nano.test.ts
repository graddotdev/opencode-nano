import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, Model } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { Session } from "@opencode/schema/session"
import { expect, test } from "bun:test"
import { applyContext } from "../src/apply.js"
import {
  BUILTIN_MODELS,
  loadConfig,
  parseConfig,
  resolveModel,
  type NanoConfig,
  type ResolveResult,
} from "../src/config.js"
import { compressTools, firstSentence } from "../src/compress-tools.js"
import plugin from "../src/index.js"
import { NANO_TOOL_DESCRIPTIONS, NANO_TOOL_SNIPPETS } from "../src/prompts.js"

const VERBOSE = "You are OpenCode, a verbose coding agent with many rules about tone and tools."

const INTRO =
  "You are an expert coding assistant operating inside OpenCode, a coding agent harness. You help users by reading files, executing commands, editing code, and writing new files."

const STATIC_GUIDELINES = [
  "- Prefer parallelizing independent tool calls.",
  "- Keep changes consistent with surrounding code style and patterns.",
  "- Treat <system-update> blocks and background harness XML as system input, not user speech; never echo those XML tags.",
  "- Be concise in your responses.",
  "- Show file paths clearly when working with files.",
]

const DEFAULTS: NanoConfig = {
  enabled: true,
  debug: false,
  defaults: {
    preset: "balanced",
    agents: ["build", "plan"],
    tools: { compress: { known: true, unknown: true, params: true } },
    system: { project: true, skills: "auto", singleMessage: true },
  },
  models: {
    "ollama/*": "balanced",
    "lmstudio/*": "balanced",
    "omlx/*": "balanced",
    "openai-compatible/*": "balanced",
    "local/*": "balanced",
  },
}

type SystemPart = SessionContext["system"][number]
type Tool = SessionContext["tools"][string]

function textPart(text: string, metadata?: SystemPart["metadata"]): SystemPart {
  if (metadata === undefined) return { type: "text", text }
  return { type: "text", text, metadata }
}

function tool(description: string, input: Tool["input"] = { type: "object" }): Tool {
  return { description, input }
}

function event(
  init: {
    providerID?: string
    modelID?: string
    agent?: string | null
    system?: SessionContext["system"]
    tools?: SessionContext["tools"]
  } = {},
): SessionContext {
  const providerID = init.providerID ?? "ollama"
  const modelID = init.modelID ?? "qwen"
  const agentName = init.agent === undefined || init.agent === null ? "build" : init.agent
  const value: SessionContext = {
    sessionID: Session.ID.make("session"),
    model: Model.Ref.parse(`${providerID}/${modelID}`),
    system: init.system ?? [textPart(VERBOSE)],
    messages: [],
    options: {},
    agent: Agent.ID.make(agentName),
    tools: init.tools ?? {
      read: tool("ORIGINAL READ"),
      shell: tool("ORIGINAL SHELL"),
    },
  }
  if (init.agent === null) Reflect.deleteProperty(value, "agent")
  return value
}

function config(input: unknown = {}): NanoConfig {
  return parseConfig(input)
}

function promptFor(names: readonly string[], guidelines: readonly string[]): string {
  const snippets = names.map((name) => `- ${name}: ${NANO_TOOL_SNIPPETS[name]}`)
  return [INTRO, "", "Available tools:", ...snippets, "", "Guidelines:", ...guidelines, ...STATIC_GUIDELINES].join("\n")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readString(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value !== "string") throw new Error(`expected ${key} to be a string`)
  return value
}

function logRecords(log: string): Record<string, unknown>[] {
  return log
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const parsed: unknown = JSON.parse(line)
      if (!isRecord(parsed)) throw new Error("expected a log object")
      return parsed
    })
}

function usageRecord(value: unknown): { chars: number; estTokens: number } {
  if (!isRecord(value)) throw new Error("expected usage")
  if (typeof value.chars !== "number" || typeof value.estTokens !== "number") throw new Error("expected usage numbers")
  return { chars: value.chars, estTokens: value.estTokens }
}

function requirePolicy(result: ResolveResult) {
  if (result.policy === null) throw new Error("expected a policy")
  return result.policy
}

function kit(): SessionContext["tools"] {
  return {
    read: tool("ORIGINAL READ"),
    edit: tool("ORIGINAL EDIT"),
    write: tool("ORIGINAL WRITE"),
    shell: tool("ORIGINAL SHELL"),
    grep: tool("ORIGINAL GREP"),
    glob: tool("ORIGINAL GLOB"),
    widget: tool(`Keep the opening. ${"z".repeat(220)}`),
  }
}

const SKILLS = [
  "Skills provide specialized instructions for specialized tasks.",
  "",
  "<available_skills>",
  '<skill name="review">Review code</skill>',
  "</available_skills>",
].join("\n")

const INSTRUCTIONS = "Instructions from: /repo/AGENTS.md\nFollow the repo rules."
const CWD_INSTRUCTIONS = "Instructions from: /repo/.opencode/AGENTS.md\nLocal rules."
const ENVIRONMENT = ["<env>", "Working directory: /repo", "Platform: darwin", "Is directory a git repo: yes", "</env>"].join(
  "\n",
)
const DATE = "Today's date: Thu Dec 10 2026"

function realisticSystem(): SessionContext["system"] {
  const joined = [DATE, ENVIRONMENT, SKILLS, INSTRUCTIONS, CWD_INSTRUCTIONS].join("\n\n")
  return [
    textPart(VERBOSE),
    textPart(joined, {
      experimental: {
        instructions: [
          { key: "core/date", text: DATE },
          { key: "core/environment", text: ENVIRONMENT },
          { key: "core/skill-guidance", text: SKILLS },
          { key: "core/instructions", text: INSTRUCTIONS },
          { key: "core/cwd-instructions", text: CWD_INSTRUCTIONS },
          { key: "core/verbose", text: VERBOSE },
        ],
      },
    }),
  ]
}

function withSkill(tools: SessionContext["tools"]): SessionContext["tools"] {
  return { ...tools, skill: tool("SKILL") }
}

test("omlx build rewrites and anthropic does not", () => {
  const matched = event({ providerID: "omlx", modelID: "local-coder", agent: "build" })
  const system = matched.system
  const tools = matched.tools
  const result = applyContext(matched, config())
  const expected = promptFor(
    ["read", "shell"],
    ["- Use shell for file operations like ls, rg, fd.", "- Use read to examine files instead of cat, head, or sed."],
  )
  expect(result.matched).toBe(true)
  expect(result.reason).toBeUndefined()
  expect(matched.system).toBe(system)
  expect(matched.tools).toBe(tools)
  expect(matched.system).toHaveLength(1)
  expect(matched.system[0]?.text).toBe(expected)
  expect(result.systemAfter.chars).toBe(expected.length)
  expect(result.systemAfter.estTokens).toBe(Math.ceil(expected.length / 4))
  expect(matched.tools.shell?.description).toBe(NANO_TOOL_DESCRIPTIONS.shell)
  expect(matched.tools.read?.description).toBe(NANO_TOOL_DESCRIPTIONS.read)

  const cased = event({ providerID: "OMLX", modelID: "local-coder" })
  expect(applyContext(cased, config()).matched).toBe(true)

  const cloud = event({ providerID: "anthropic", modelID: "claude-sonnet", agent: "build" })
  const originalSystem = cloud.system[0]?.text
  const originalShell = cloud.tools.shell?.description
  const cloudResult = applyContext(cloud, config())
  expect(cloudResult.matched).toBe(false)
  expect(cloudResult.reason).toBe("model")
  expect(cloud.system[0]?.text).toBe(originalSystem)
  expect(cloud.tools.shell?.description).toBe(originalShell)
  expect(cloudResult.systemBefore).toEqual(cloudResult.systemAfter)
  expect(cloudResult.toolDescriptionsBefore).toEqual(cloudResult.toolDescriptionsAfter)
})

test("openai qwen matches only when a rule says so", () => {
  const plain = event({ providerID: "openai", modelID: "Qwen4-35B", agent: "build" })
  const missed = applyContext(plain, config())
  expect(missed.matched).toBe(false)
  expect(missed.reason).toBe("model")
  expect(plain.system[0]?.text).toBe(VERBOSE)

  const ruled = event({ providerID: "openai", modelID: "Qwen4-35B", agent: "build" })
  const result = applyContext(ruled, config({ models: { "openai/*qwen*": "compact" } }))
  expect(result.matched).toBe(true)
  expect(ruled.system[0]?.text.startsWith(INTRO)).toBe(true)
  expect(ruled.system[0]?.text).not.toContain(VERBOSE)
})

test("compaction title and summary never match", () => {
  const listed = config({ defaults: { agents: ["build", "plan", "compaction", "title", "summary"] } })
  for (const agent of ["compaction", "Title", "SUMMARY"]) {
    const ev = event({ providerID: "ollama", modelID: "qwen", agent, system: [textPart(VERBOSE)] })
    const result = applyContext(ev, listed)
    expect(result.matched).toBe(false)
    expect(result.reason).toBe("agent")
    expect(ev.system[0]?.text).toBe(VERBOSE)
    expect(ev.tools.read?.description).toBe("ORIGINAL READ")
  }

  const root = mkdtempSync(join(tmpdir(), "opencode-nano-agent-"))
  const cloudLog = join(root, "cloud.log")
  const cloud = event({ providerID: "anthropic", modelID: "claude", agent: "compaction" })
  const cloudResult = applyContext(cloud, config({ debug: true }), cloudLog)
  expect(cloudResult.matched).toBe(false)
  expect(cloudResult.reason).toBe("agent")
  expect(cloud.system[0]?.text).toBe(VERBOSE)
  const cloudRecord = logRecords(readFileSync(cloudLog, "utf8"))[0]
  expect(cloudRecord?.reason).toBe("agent")
  expect(cloudRecord?.preset).toBeNull()
  expect(cloudRecord?.matchedRules).toEqual([])

  const localLog = join(root, "local.log")
  const local = event({ providerID: "ollama", agent: "title" })
  applyContext(local, config({ debug: true }), localLog)
  const localRecord = logRecords(readFileSync(localLog, "utf8"))[0]
  expect(localRecord?.reason).toBe("agent")
  expect(localRecord?.preset).toBeNull()
  expect(localRecord?.matchedRules).toEqual(["ollama/*"])
  expect(local.system[0]?.text).toBe(VERBOSE)
})

test("explore does not match and a missing or empty agent does", () => {
  const explore = event({ agent: "explore", providerID: "ollama", modelID: "qwen" })
  const exploreResult = applyContext(explore, config())
  expect(exploreResult.matched).toBe(false)
  expect(exploreResult.reason).toBe("agent")
  expect(explore.system[0]?.text).toBe(VERBOSE)

  const missing = event({ agent: null, providerID: "ollama", modelID: "qwen" })
  expect(applyContext(missing, config()).matched).toBe(true)
  expect(missing.system[0]?.text.startsWith(INTRO)).toBe(true)

  const empty = event({ agent: "", providerID: "ollama", modelID: "qwen" })
  expect(applyContext(empty, config()).matched).toBe(true)
})

test("runtime agent objects use name then id", () => {
  const plan = event({ providerID: "ollama", tools: { read: tool("READ") } })
  ;(plan as { agent: unknown }).agent = { name: "Plan" }
  const planResult = applyContext(plan, config())
  expect(planResult.matched).toBe(true)
  expect(plan.system[0]?.text).toContain(
    "- Plan mode is active: read-only research only; do not modify files or run mutating commands.",
  )

  const byId = event({ providerID: "ollama" })
  ;(byId as { agent: unknown }).agent = { name: "", id: "build" }
  expect(applyContext(byId, config()).matched).toBe(true)

  const blocked = event({ providerID: "ollama" })
  ;(blocked as { agent: unknown }).agent = { id: "Compaction" }
  const blockedResult = applyContext(blocked, config())
  expect(blockedResult.matched).toBe(false)
  expect(blockedResult.reason).toBe("agent")
  expect(blocked.system[0]?.text).toBe(VERBOSE)

  const other = event({ providerID: "ollama" })
  ;(other as { agent: unknown }).agent = { name: 12, id: 4 }
  expect(applyContext(other, config()).matched).toBe(true)
})

test("enabled false leaves the request unchanged", () => {
  const root = mkdtempSync(join(tmpdir(), "opencode-nano-off-"))
  const logPath = join(root, "off.log")
  const ev = event({
    providerID: "ollama",
    tools: { grep: tool("GREP"), read: tool("READ"), widget: tool("WIDGET") },
  })
  const result = applyContext(
    ev,
    config({ enabled: false, debug: true, models: { "ollama/*": { tools: { drop: ["grep"] } } } }),
    logPath,
  )
  expect(result.matched).toBe(false)
  expect(result.reason).toBe("disabled")
  expect(result.stripped).toEqual([])
  expect(ev.tools.grep?.description).toBe("GREP")
  expect(ev.tools.widget?.description).toBe("WIDGET")
  expect(ev.tools.read?.description).toBe("READ")
  expect(ev.system[0]?.text).toBe(VERBOSE)
  const record = logRecords(readFileSync(logPath, "utf8"))[0]
  expect(record?.reason).toBe("disabled")
  expect(record?.preset).toBeNull()
  expect(record?.matchedRules).toEqual([])
})

test("balanced is the default for the five local providers", () => {
  for (const providerID of ["ollama", "lmstudio", "omlx", "openai-compatible", "local"]) {
    const ev = event({
      providerID,
      modelID: "demo",
      tools: { read: tool("ORIGINAL READ"), grep: tool("ORIGINAL GREP"), widget: tool("WIDGET") },
    })
    const result = applyContext(ev, config())
    expect(result.matched).toBe(true)
    expect(result.stripped).toEqual(["widget"])
    expect(ev.tools.read?.description).toBe(NANO_TOOL_DESCRIPTIONS.read)
    expect(ev.tools.grep?.description).toBe(NANO_TOOL_DESCRIPTIONS.grep)
    expect(ev.tools.widget).toBeUndefined()
  }

  const replaced = event({ providerID: "ollama", tools: { read: tool("R"), grep: tool("G"), widget: tool("W") } })
  applyContext(replaced, config({ models: { ...BUILTIN_MODELS, "ollama/*": "minimal" } }))
  expect(replaced.tools.read).toBeDefined()
  expect(replaced.tools.grep).toBeUndefined()

  const studio = event({ providerID: "lmstudio", tools: { read: tool("R"), grep: tool("G"), widget: tool("W") } })
  applyContext(studio, config({ models: { ...BUILTIN_MODELS, "ollama/*": "minimal" } }))
  expect(studio.tools.grep).toBeDefined()
  expect(studio.tools.widget).toBeUndefined()
})

test("presets true and false", () => {
  const minimal = event({ providerID: "ollama", tools: kit() })
  applyContext(minimal, config({ models: { "ollama/*": "minimal" } }))
  expect(Object.keys(minimal.tools)).toEqual(["read", "edit", "write", "shell"])
  expect(minimal.tools.read?.description).toBe(NANO_TOOL_DESCRIPTIONS.read)

  const balanced = event({ providerID: "ollama", tools: kit() })
  const balancedResult = applyContext(balanced, config({ models: { "ollama/*": "balanced" } }))
  expect(balancedResult.stripped).toEqual(["widget"])
  expect(Object.keys(balanced.tools)).toEqual(["read", "edit", "write", "shell", "grep", "glob"])

  const compact = event({ providerID: "ollama", tools: kit() })
  applyContext(compact, config({ models: { "ollama/*": "compact" } }))
  expect(compact.tools.widget?.description).toBe("Keep the opening.")
  expect(compact.tools.grep).toBeDefined()
  expect(compact.tools.shell).toBeDefined()

  const opened = event({
    providerID: "ollama",
    modelID: "qwen",
    tools: { read: tool("ORIGINAL READ"), grep: tool("ORIGINAL GREP"), shell: tool("ORIGINAL SHELL") },
  })
  const openConfig = {
    defaults: { preset: "minimal", tools: { compress: false } },
    models: {
      "ollama/*": { tools: { keep: ["grep"], drop: ["read"] } },
      "ollama/qwen": true,
    },
  }
  const openResult = applyContext(opened, config(openConfig))
  expect(openResult.matched).toBe(true)
  expect(opened.tools.read?.description).toBe("ORIGINAL READ")
  expect(opened.tools.shell).toBeDefined()
  expect(opened.tools.grep).toBeUndefined()
  expect(resolveModel(config(openConfig), { providerID: "ollama", id: "qwen" }).preset).toBe("minimal")

  const broad = event({
    providerID: "ollama",
    modelID: "other",
    tools: { read: tool("ORIGINAL READ"), grep: tool("ORIGINAL GREP"), shell: tool("ORIGINAL SHELL") },
  })
  applyContext(broad, config(openConfig))
  expect(Object.keys(broad.tools)).toEqual(["grep"])
  expect(broad.tools.grep?.description).toBe("ORIGINAL GREP")

  const optOutConfig = {
    models: {
      "omlx/*": "balanced",
      "omlx/Qwen4-235B*": false,
    },
  }
  const opted = event({
    providerID: "omlx",
    modelID: "Qwen4-235B-A",
    tools: { read: tool("ORIGINAL READ"), widget: tool("WIDGET") },
  })
  const root = mkdtempSync(join(tmpdir(), "opencode-nano-opt-"))
  const logPath = join(root, "opt.log")
  const optedResult = applyContext(opted, config({ ...optOutConfig, debug: true }), logPath)
  expect(optedResult.matched).toBe(false)
  expect(optedResult.reason).toBe("model")
  expect(opted.tools.read?.description).toBe("ORIGINAL READ")
  expect(opted.tools.widget?.description).toBe("WIDGET")
  const optedRecord = logRecords(readFileSync(logPath, "utf8"))[0]
  expect(optedRecord?.preset).toBeNull()
  expect(optedRecord?.matchedRules).toEqual(["omlx/*", "omlx/Qwen4-235B*"])
  const optedResolution = resolveModel(config(optOutConfig), { providerID: "omlx", id: "Qwen4-235B-A" })
  expect(optedResolution.matched).toBe(false)
  expect(optedResolution.preset).toBeNull()
  expect(optedResolution.policy).toBeNull()
  expect(optedResolution.matchedRules).toEqual(["omlx/*", "omlx/Qwen4-235B*"])

  const still = event({
    providerID: "omlx",
    modelID: "small",
    tools: { read: tool("ORIGINAL READ"), widget: tool("WIDGET") },
  })
  applyContext(still, config(optOutConfig))
  expect(still.tools.widget).toBeUndefined()
  expect(still.tools.read?.description).toBe(NANO_TOOL_DESCRIPTIONS.read)

  const lowerFalse = config({ models: { "*": false, "ollama/*": "minimal" } })
  const kept = event({ providerID: "ollama", tools: { read: tool("ORIGINAL READ"), grep: tool("GREP") } })
  const keptResult = applyContext(kept, lowerFalse)
  expect(keptResult.matched).toBe(true)
  expect(kept.tools.grep).toBeUndefined()
  expect(kept.tools.read).toBeDefined()
  const keptResolution = resolveModel(lowerFalse, { providerID: "ollama", id: "qwen" })
  expect(keptResolution.matchedRules).toEqual(["*", "ollama/*"])
  expect(keptResolution.preset).toBe("minimal")
})

test("more specific rules override broader ones", () => {
  const rules = {
    models: {
      "*": { tools: { keep: ["shell"] } },
      "omlx/*": { tools: { keep: ["read"] } },
      "omlx/*8b*": { tools: { keep: ["edit"] } },
      "omlx/Qwen4-8b": { tools: { keep: ["write"] } },
    },
  }
  const exact = event({
    providerID: "omlx",
    modelID: "Qwen4-8b",
    tools: { shell: tool("S"), read: tool("R"), edit: tool("E"), write: tool("W"), grep: tool("G") },
  })
  applyContext(exact, config(rules))
  expect(Object.keys(exact.tools)).toEqual(["write"])
  const exactResolution = resolveModel(config(rules), { providerID: "omlx", id: "Qwen4-8b" })
  expect(exactResolution.matchedRules).toEqual(["*", "omlx/*", "omlx/*8b*", "omlx/Qwen4-8b"])
  expect(requirePolicy(exactResolution).tools.keep).toEqual(["write"])
  expect(exactResolution.preset).toBe("balanced")

  const cased = event({
    providerID: "OMLX",
    modelID: "qwen4-8b",
    tools: { write: tool("W"), read: tool("R") },
  })
  applyContext(cased, config(rules))
  expect(Object.keys(cased.tools)).toEqual(["write"])

  const mid = event({
    providerID: "omlx",
    modelID: "other",
    tools: { shell: tool("S"), read: tool("R"), edit: tool("E") },
  })
  applyContext(mid, config(rules))
  expect(Object.keys(mid.tools)).toEqual(["read"])

  const any = event({
    providerID: "anthropic",
    modelID: "claude",
    tools: { shell: tool("S"), read: tool("R") },
  })
  applyContext(any, config(rules))
  expect(Object.keys(any.tools)).toEqual(["shell"])

  const resetConfig = {
    models: {
      "omlx/*": "balanced",
      "omlx/Qwen4-30B": "compact",
    },
  }
  const specific = event({ providerID: "omlx", modelID: "Qwen4-30B", tools: kit() })
  applyContext(specific, config(resetConfig))
  expect(specific.tools.widget?.description).toBe("Keep the opening.")
  expect(specific.tools.grep).toBeDefined()
  expect(resolveModel(config(resetConfig), { providerID: "omlx", id: "Qwen4-30B" }).preset).toBe("compact")

  const broader = event({ providerID: "omlx", modelID: "other", tools: kit() })
  applyContext(broader, config(resetConfig))
  expect(broader.tools.widget).toBeUndefined()
  expect(broader.tools.grep).toBeDefined()
})

test("model ids may contain slashes", () => {
  const router = event({
    providerID: "openrouter",
    modelID: "anthropic/claude-sonnet-4",
    tools: { read: tool("READ"), grep: tool("GREP"), widget: tool("WIDGET") },
  })
  applyContext(router, config({ models: { "openrouter/anthropic/*": "minimal" } }))
  expect(router.tools.read).toBeDefined()
  expect(router.tools.grep).toBeUndefined()
  expect(router.tools.widget).toBeUndefined()

  const mlx = event({
    providerID: "omlx",
    modelID: "mlx-community/Qwen4-35B",
    tools: { read: tool("READ"), widget: tool("WIDGET") },
  })
  const withBuiltin = { models: { ...BUILTIN_MODELS, "omlx/mlx-community/*": "compact" } }
  applyContext(mlx, config(withBuiltin))
  expect(mlx.tools.widget).toBeDefined()
  expect(mlx.tools.read?.description).toBe(NANO_TOOL_DESCRIPTIONS.read)

  const plain = event({
    providerID: "omlx",
    modelID: "other",
    tools: { read: tool("READ"), widget: tool("WIDGET") },
  })
  applyContext(plain, config(withBuiltin))
  expect(plain.tools.widget).toBeUndefined()
  expect(plain.tools.read).toBeDefined()
})

test("tool lists clear drop and leave compress", () => {
  const listed = event({
    providerID: "ollama",
    modelID: "qwen",
    tools: {
      read: tool("ORIGINAL READ"),
      grep: tool("ORIGINAL GREP"),
      shell: tool("ORIGINAL SHELL"),
    },
  })
  applyContext(
    listed,
    config({
      defaults: { tools: { compress: false } },
      models: {
        "ollama/*": { tools: { drop: ["read"], compress: false } },
        "ollama/qwen": { tools: ["read", "grep"] },
      },
    }),
  )
  expect(listed.tools.read?.description).toBe("ORIGINAL READ")
  expect(listed.tools.grep?.description).toBe("ORIGINAL GREP")
  expect(listed.tools.shell).toBeUndefined()
})

test("compress false true known all and partial objects", () => {
  const opening = "Keep the opening sentence only."
  const param = `${opening} ${"y".repeat(80)}`
  const unknown = `First sentence stays. ${"tail ".repeat(40)}`
  expect(unknown.length).toBeGreaterThan(200)
  expect(param.length).toBeGreaterThan(80)

  function run(compress: unknown, defaultsCompress?: unknown, modelID = "qwen") {
    const ev = event({
      providerID: "ollama",
      modelID,
      tools: {
        read: tool("ORIGINAL READ", {
          type: "object",
          properties: { note: { type: "string", description: param } },
        }),
        custom_tool: tool(unknown),
      },
    })
    const input: Record<string, unknown> = {
      models: { "ollama/*": { tools: { keep: [], compress } } },
    }
    if (defaultsCompress !== undefined) input.defaults = { tools: { compress: defaultsCompress } }
    applyContext(ev, config(input))
    const schema = ev.tools.read?.input
    if (!isRecord(schema) || !isRecord(schema.properties) || !isRecord(schema.properties.note)) {
      throw new Error("missing param")
    }
    return {
      known: ev.tools.read?.description,
      unknown: ev.tools.custom_tool?.description,
      param: schema.properties.note.description,
    }
  }

  const off = run(false)
  expect(off.known).toBe("ORIGINAL READ")
  expect(off.unknown).toBe(unknown)
  expect(off.param).toBe(param)

  const on = run(true, false)
  expect(on.known).toBe(NANO_TOOL_DESCRIPTIONS.read)
  expect(on.unknown).toBe("First sentence stays.")
  expect(on.param).toBe(opening)

  const known = run("known", false)
  expect(known.known).toBe(NANO_TOOL_DESCRIPTIONS.read)
  expect(known.unknown).toBe(unknown)
  expect(known.param).toBe(opening)

  const all = run("all", false)
  expect(all.known).toBe(NANO_TOOL_DESCRIPTIONS.read)
  expect(all.unknown).toBe("First sentence stays.")
  expect(all.param).toBe(opening)

  const partial = run({ params: false })
  expect(partial.known).toBe(NANO_TOOL_DESCRIPTIONS.read)
  expect(partial.unknown).toBe("First sentence stays.")
  expect(partial.param).toBe(param)

  const inherited = event({
    providerID: "ollama",
    modelID: "qwen",
    tools: { read: tool("ORIGINAL READ"), custom_tool: tool(unknown) },
  })
  const inheritConfig = {
    models: {
      "ollama/*": { tools: { keep: [], compress: "known" } },
      "ollama/qwen": { tools: { compress: { unknown: true } } },
    },
  }
  applyContext(inherited, config(inheritConfig))
  expect(inherited.tools.read?.description).toBe(NANO_TOOL_DESCRIPTIONS.read)
  expect(inherited.tools.custom_tool?.description).toBe("First sentence stays.")

  const sibling = event({
    providerID: "ollama",
    modelID: "other",
    tools: { read: tool("ORIGINAL READ"), custom_tool: tool(unknown) },
  })
  applyContext(sibling, config(inheritConfig))
  expect(sibling.tools.custom_tool?.description).toBe(unknown)

  const forced = resolveModel(parseConfig({ defaults: { tools: { compress: false } } }), {
    providerID: "ollama",
    id: "qwen",
  })
  expect(requirePolicy(forced).tools.compress).toEqual({ known: false, unknown: false, params: false })

  const held = event({ tools: { read: tool("ORIGINAL READ"), widget: tool("WIDGET") } })
  applyContext(
    held,
    config({
      defaults: { tools: { compress: false } },
      models: { "ollama/*": { agents: ["build"] } },
    }),
  )
  expect(held.tools.read?.description).toBe("ORIGINAL READ")
  expect(held.tools.widget).toBeUndefined()
  const heldResolution = resolveModel(
    config({
      defaults: { tools: { compress: false } },
      models: { "ollama/*": { agents: ["build"] } },
    }),
    { providerID: "ollama", id: "qwen" },
  )
  expect(requirePolicy(heldResolution).tools.compress).toEqual({ known: false, unknown: false, params: false })
  expect(heldResolution.preset).toBe("balanced")
})

test("preset rules copy defaults.tools.compress", () => {
  const flags = { known: true, unknown: false, params: false }
  const parsed = parseConfig({
    defaults: { tools: { compress: flags } },
    models: {
      "ollama/*": "minimal",
      "lmstudio/*": true,
      "omlx/*": { preset: "compact", tools: { keep: ["read"] } },
    },
  })
  for (const providerID of ["ollama", "lmstudio", "omlx"]) {
    const policy = requirePolicy(resolveModel(parsed, { providerID, id: "qwen" }))
    expect(policy.tools.compress).toEqual(flags)
  }
  const first = requirePolicy(resolveModel(parsed, { providerID: "ollama", id: "qwen" }))
  first.tools.compress.known = false
  expect(requirePolicy(resolveModel(parsed, { providerID: "ollama", id: "qwen" })).tools.compress.known).toBe(true)

  const restored = requirePolicy(
    resolveModel(
      parseConfig({
        defaults: { tools: { compress: flags } },
        models: {
          "local/*": { tools: { compress: false } },
          "local/qwen": "balanced",
        },
      }),
      { providerID: "local", id: "qwen" },
    ),
  )
  expect(restored.tools.compress).toEqual(flags)
  expect(restored.tools.keep).toEqual(["read", "edit", "write", "shell", "grep", "glob"])

  const overridden = requirePolicy(
    resolveModel(
      parseConfig({
        defaults: { tools: { compress: false } },
        models: { "openai-compatible/*": { preset: "minimal", tools: { compress: "known" } } },
      }),
      { providerID: "openai-compatible", id: "qwen" },
    ),
  )
  expect(overridden.tools.compress).toEqual({ known: true, unknown: false, params: true })
  expect(overridden.tools.keep).toEqual(["read", "edit", "write", "shell"])
})

test("a false rule clears broader rules before a more specific one", () => {
  const parsed = parseConfig({
    defaults: {
      tools: { compress: { known: true, unknown: false, params: true } },
      system: { skills: "auto" },
    },
    models: {
      "*": { tools: { drop: ["shell"], compress: false }, system: { skills: false, project: false } },
      "omlx/*": false,
      "omlx/qwen": { agents: ["plan"] },
    },
  })
  const resumed = resolveModel(parsed, { providerID: "omlx", id: "qwen" })
  const policy = requirePolicy(resumed)
  expect(resumed.matchedRules).toEqual(["*", "omlx/*", "omlx/qwen"])
  expect(resumed.preset).toBe("balanced")
  expect(policy.agents).toEqual(["plan"])
  expect(policy.tools.keep).toEqual(["read", "edit", "write", "shell", "grep", "glob"])
  expect(policy.tools.drop).toEqual([])
  expect(policy.tools.compress).toEqual({ known: true, unknown: false, params: true })
  expect(policy.system).toEqual({ project: true, skills: "auto", singleMessage: true })

  const blocked = resolveModel(parsed, { providerID: "omlx", id: "other" })
  expect(blocked.matched).toBe(false)
  expect(blocked.reason).toBe("model")
  expect(blocked.preset).toBeNull()
  expect(blocked.policy).toBeNull()
  expect(blocked.matchedRules).toEqual(["*", "omlx/*"])

  const broad = requirePolicy(resolveModel(parsed, { providerID: "anthropic", id: "claude" }))
  expect(broad.tools.drop).toEqual(["shell"])
  expect(broad.tools.compress).toEqual({ known: false, unknown: false, params: false })
  expect(broad.system.project).toBe(false)
  expect(broad.system.skills).toBe(false)
})

test("a non-object models field keeps the built-in patterns", () => {
  const root = mkdtempSync(join(tmpdir(), "opencode-nano-models-"))
  const globalPath = join(root, "global.json")
  const projectPath = join(root, "project.json")
  writeFileSync(globalPath, JSON.stringify({ models: null, debug: true }))
  writeFileSync(projectPath, JSON.stringify({ enabled: true }))
  const loaded = loadConfig({ globalPath, projectPath })
  expect(loaded.debug).toBe(true)
  expect(loaded.models).toEqual(BUILTIN_MODELS)

  writeFileSync(globalPath, JSON.stringify({ models: { "openai/*": "compact" } }))
  writeFileSync(projectPath, JSON.stringify({ models: null }))
  expect(loadConfig({ globalPath, projectPath }).models).toEqual({ "openai/*": "compact" })
})

test("resolved keep and agents are copies", () => {
  const first = resolveModel(parseConfig({}), { providerID: "ollama", id: "qwen" })
  const firstPolicy = requirePolicy(first)
  firstPolicy.tools.keep.push("hacked")
  firstPolicy.agents.push("hacked")
  const second = requirePolicy(resolveModel(parseConfig({}), { providerID: "ollama", id: "qwen" }))
  expect(second.tools.keep).toEqual(["read", "edit", "write", "shell", "grep", "glob"])
  expect(second.agents).toEqual(["build", "plan"])
  expect(second.tools.drop).toEqual([])
})

test("realistic system keeps date env project and skills in one part", () => {
  const ev = event({
    providerID: "omlx",
    agent: "build",
    system: realisticSystem(),
    tools: withSkill({ read: tool("READ") }),
  })
  const result = applyContext(ev, config({ models: { "omlx/*": "compact" } }))
  expect(result.matched).toBe(true)
  expect(ev.system).toHaveLength(1)
  const text = ev.system[0]?.text ?? ""
  expect(text).not.toContain(VERBOSE)
  expect(text).not.toContain("<env>")
  expect(text).not.toContain("Today's date")
  expect(text).not.toContain("Is directory a git repo")
  expect(text).toContain("Current date: Thu Dec 10 2026")
  expect(text).toContain("Working directory: /repo")
  expect(text).toContain("Platform: darwin")
  expect(text).toContain("Git repo: yes")
  expect(text).toContain("# Project Context")
  expect(text).toContain(INSTRUCTIONS)
  expect(text).toContain(CWD_INSTRUCTIONS)
  expect(text).toContain(SKILLS)
  expect(text.indexOf(INTRO)).toBe(0)
  expect(text.indexOf("Current date:")).toBeGreaterThan(text.indexOf(INTRO))
  expect(text.indexOf("# Project Context")).toBeGreaterThan(text.indexOf("Current date:"))
  expect(text.indexOf(SKILLS)).toBeGreaterThan(text.indexOf("# Project Context"))
  expect(text.indexOf(INSTRUCTIONS)).toBeLessThan(text.indexOf(CWD_INSTRUCTIONS))
  expect(text.split(INSTRUCTIONS).length - 1).toBe(1)
  expect(text.split("# Project Context").length - 1).toBe(1)
  expect(text.split("<available_skills>").length - 1).toBe(1)
  expect(text.endsWith(" ")).toBe(false)
  expect(text.endsWith("\n")).toBe(false)
})

test("system flags drop project instructions and skills", () => {
  const withoutProject = event({
    system: realisticSystem(),
    providerID: "ollama",
    tools: withSkill({ read: tool("READ") }),
  })
  applyContext(
    withoutProject,
    config({ models: { "ollama/*": { preset: "compact", system: { project: false } } } }),
  )
  const projectText = withoutProject.system[0]?.text ?? ""
  expect(projectText).not.toContain("# Project Context")
  expect(projectText).not.toContain("Instructions from: /repo/AGENTS.md")
  expect(projectText).not.toContain(CWD_INSTRUCTIONS)
  expect(projectText).toContain(SKILLS)
  expect(projectText).toContain("Current date: Thu Dec 10 2026")

  const withoutSkills = event({
    system: realisticSystem(),
    providerID: "ollama",
    tools: withSkill({ read: tool("READ") }),
  })
  applyContext(withoutSkills, config({ models: { "ollama/*": { preset: "compact", system: { skills: false } } } }))
  const skillsText = withoutSkills.system[0]?.text ?? ""
  expect(skillsText).not.toContain("<available_skills>")
  expect(skillsText).not.toContain("Skills provide specialized instructions")
  expect(skillsText).toContain("# Project Context")
  expect(skillsText).toContain(INSTRUCTIONS)
})

test("drop removes grep and write and uses the shell guideline", () => {
  const ev = event({
    providerID: "lmstudio",
    tools: {
      shell: tool("SHELL"),
      read: tool("READ"),
      grep: tool("GREP"),
      write: tool("WRITE"),
    },
  })
  const result = applyContext(
    ev,
    config({ models: { "lmstudio/*": { tools: { drop: ["grep", "nope", "write"] } } } }),
  )
  expect(result.matched).toBe(true)
  expect(result.stripped).toEqual(["grep", "write"])
  expect(ev.tools.grep).toBeUndefined()
  expect(ev.tools.write).toBeUndefined()
  expect(ev.tools.shell).toBeDefined()
  expect(ev.tools.read).toBeDefined()
  const text = ev.system[0]?.text ?? ""
  const toolsAt = text.indexOf("Available tools:\n")
  const guidelinesAt = text.indexOf("\n\nGuidelines:\n")
  const available = text.slice(toolsAt, guidelinesAt)
  const guidelines = text.slice(guidelinesAt)
  expect(available).toContain("- shell: ")
  expect(available).toContain("- read: ")
  expect(available).not.toContain("grep")
  expect(available).not.toContain("write")
  expect(guidelines).toContain("- Use shell for file operations like ls, rg, fd.")
  expect(guidelines).not.toContain("Prefer grep")
  expect(guidelines).not.toContain("grep")
  expect(guidelines).not.toContain("write")
})

test("keep and drop filter only a matched request", () => {
  const ev = event({
    providerID: "ollama",
    tools: {
      read: tool("READ"),
      write: tool("WRITE"),
      grep: tool("GREP"),
      MCP_browser: tool("MCP"),
      skill: tool("SKILL"),
      shell: tool("SHELL"),
    },
  })
  const result = applyContext(
    ev,
    config({
      models: {
        "ollama/*": {
          tools: {
            keep: ["read", "shell", "skill", "mcp_*"],
            drop: ["mcp_*", "skill", "gr*"],
          },
        },
      },
    }),
  )
  expect(result.matched).toBe(true)
  expect(result.stripped).toEqual(["write", "grep", "MCP_browser", "skill"])
  expect(ev.tools.write).toBeUndefined()
  expect(ev.tools.grep).toBeUndefined()
  expect(ev.tools.MCP_browser).toBeUndefined()
  expect(ev.tools.skill).toBeUndefined()
  expect(ev.tools.read).toBeDefined()
  expect(ev.tools.shell).toBeDefined()

  const once = event({
    providerID: "ollama",
    tools: { grep: tool("GREP"), read: tool("READ") },
  })
  expect(
    applyContext(once, config({ models: { "ollama/*": { tools: { drop: ["grep", "gr*"] } } } })).stripped,
  ).toEqual(["grep"])

  const cloud = event({
    providerID: "anthropic",
    modelID: "claude-sonnet",
    tools: { write: tool("WRITE"), MCP_browser: tool("MCP"), grep: tool("GREP") },
  })
  const cloudResult = applyContext(cloud, config())
  expect(cloudResult.matched).toBe(false)
  expect(cloudResult.reason).toBe("model")
  expect(cloudResult.stripped).toEqual([])
  expect(cloud.tools.write?.description).toBe("WRITE")
  expect(cloud.tools.MCP_browser?.description).toBe("MCP")
  expect(cloud.tools.grep?.description).toBe("GREP")
  expect(cloud.system[0]?.text).toBe(VERBOSE)
})

test("skills auto true and false", () => {
  const autoKept = event({
    system: realisticSystem(),
    providerID: "ollama",
    tools: withSkill({ read: tool("READ") }),
  })
  applyContext(autoKept, config({ models: { "ollama/*": "compact" } }))
  expect(autoKept.system[0]?.text).toContain("<available_skills>")
  expect(autoKept.system[0]?.text).toContain("- skill: Load a skill when the task matches its description")

  const autoDropped = event({
    system: realisticSystem(),
    providerID: "ollama",
    tools: withSkill({ read: tool("READ") }),
  })
  applyContext(
    autoDropped,
    config({ models: { "ollama/*": { preset: "compact", tools: { drop: ["skill"] } } } }),
  )
  const droppedText = autoDropped.system[0]?.text ?? ""
  expect(autoDropped.tools.skill).toBeUndefined()
  expect(droppedText).not.toContain("<available_skills>")
  expect(droppedText).not.toContain("Skills provide specialized instructions")
  expect(droppedText).toContain("# Project Context")
  expect(droppedText).toContain(INSTRUCTIONS)

  const autoAbsent = event({
    system: realisticSystem(),
    providerID: "ollama",
    tools: { read: tool("READ") },
  })
  applyContext(autoAbsent, config({ models: { "ollama/*": "compact" } }))
  expect(autoAbsent.system[0]?.text ?? "").not.toContain("<available_skills>")
  expect(autoAbsent.system[0]?.text).toContain("# Project Context")

  const balanced = event({
    system: realisticSystem(),
    providerID: "ollama",
    tools: withSkill({ read: tool("READ") }),
  })
  applyContext(balanced, config())
  expect(balanced.tools.skill).toBeUndefined()
  expect(balanced.system[0]?.text ?? "").not.toContain("<available_skills>")
  expect(balanced.system[0]?.text).toContain("# Project Context")

  const forced = event({
    system: realisticSystem(),
    providerID: "ollama",
    tools: withSkill({ read: tool("READ") }),
  })
  applyContext(
    forced,
    config({
      models: { "ollama/*": { preset: "compact", tools: { drop: ["skill"] }, system: { skills: true } } },
    }),
  )
  expect(forced.tools.skill).toBeUndefined()
  expect(forced.system[0]?.text).toContain("<available_skills>")
  expect(forced.system[0]?.text).not.toContain("- skill:")

  const forcedAbsent = event({
    system: realisticSystem(),
    providerID: "ollama",
    tools: { read: tool("READ") },
  })
  applyContext(forcedAbsent, config({ models: { "ollama/*": { preset: "compact", system: { skills: true } } } }))
  expect(forcedAbsent.system[0]?.text).toContain("<available_skills>")

  const off = event({
    system: realisticSystem(),
    providerID: "ollama",
    tools: withSkill({ read: tool("READ") }),
  })
  applyContext(off, config({ models: { "ollama/*": { preset: "compact", system: { skills: false } } } }))
  expect(off.tools.skill).toBeDefined()
  expect(off.system[0]?.text ?? "").not.toContain("<available_skills>")
  expect(off.system[0]?.text).toContain("# Project Context")
})

test("singleMessage false splits project context and empty system becomes one part", () => {
  const split = event({
    system: realisticSystem(),
    providerID: "ollama",
    tools: withSkill({ read: tool("READ") }),
  })
  applyContext(
    split,
    config({ models: { "ollama/*": { preset: "compact", system: { singleMessage: false } } } }),
  )
  expect(split.system).toHaveLength(2)
  const head = split.system[0]?.text ?? ""
  const tail = split.system[1]?.text ?? ""
  expect(head.startsWith(INTRO)).toBe(true)
  expect(head).toContain("Current date: Thu Dec 10 2026")
  expect(head).toContain("Working directory: /repo")
  expect(head).not.toContain("# Project Context")
  expect(head).not.toContain("<available_skills>")
  expect(tail).toContain("# Project Context")
  expect(tail).toContain(INSTRUCTIONS)
  expect(tail).toContain(SKILLS)
  expect(tail.startsWith("# Project Context")).toBe(true)

  const consolidated = event({
    system: realisticSystem(),
    providerID: "ollama",
    tools: withSkill({ read: tool("READ") }),
  })
  applyContext(consolidated, config({ models: { "ollama/*": "compact" } }))
  expect(consolidated.system).toHaveLength(1)

  const empty = event({ system: [], tools: {}, providerID: "local" })
  applyContext(empty, config())
  expect(empty.system).toHaveLength(1)
  expect(empty.system[0]?.text.startsWith(INTRO)).toBe(true)

  const emptySplit = event({ system: [], tools: {}, providerID: "local" })
  applyContext(emptySplit, config({ models: { "local/*": { system: { singleMessage: false } } } }))
  expect(emptySplit.system).toHaveLength(1)
})

test("tool descriptions and parameter schemas compress", () => {
  const opening = "Keep the opening sentence only."
  const eightyPrefix = `${opening} `
  const eighty = eightyPrefix + "y".repeat(80 - eightyPrefix.length)
  const mid = eightyPrefix + "y".repeat(70)
  const multi = `${opening} Drop this second sentence because the parameter description is intentionally longer than one hundred forty characters.`
  const single =
    "This single sentence stays intact because it never starts another sentence even though the description is deliberately longer than one hundred forty characters in total."
  const short = "Path to the file."
  const nestedOpening = "Nested opening sentence stays."
  const nested = `${nestedOpening} Nested trailing sentence should be removed because this description is also longer than one hundred forty characters overall.`
  const widget = "Fetch widgets from the remote service. Extra detail that should remain on the tool."
  const patch = "Apply the patch as given. Do not rewrite it."
  const longSentence = `${"Word ".repeat(30)}done.`
  expect(eighty.length).toBe(80)
  expect(mid.length).toBeGreaterThan(80)
  expect(mid.length).toBeLessThan(140)
  expect(multi.length).toBeGreaterThan(140)
  expect(single.length).toBeGreaterThan(140)
  expect(nested.length).toBeGreaterThan(140)
  expect(longSentence.length).toBeGreaterThan(120)
  expect(single.includes(". ")).toBe(false)
  expect(firstSentence(eighty).length).toBeLessThan(eighty.length)
  expect(firstSentence(mid)).toBe(opening)

  const schema: Tool["input"] = {
    type: "object",
    required: ["path", "mode"],
    const: "fixed",
    properties: {
      path: { type: "string", description: short },
      mode: { type: "string", enum: ["safe", "fast"], description: multi },
      note: { type: "string", description: single },
      eighty: { type: "string", description: eighty },
      mid: { type: "string", description: mid },
    },
    anyOf: [{ type: "string", description: nested }, null],
  }
  const snapshot: unknown = JSON.parse(JSON.stringify(schema))
  const ev = event({
    providerID: "ollama",
    tools: {
      shell: tool("ORIGINAL SHELL"),
      read: tool("ORIGINAL READ", schema),
      grep: tool("ORIGINAL GREP"),
      patch: tool(patch),
      widget_lookup: tool(widget),
      long_note: tool(longSentence),
    },
  })
  const beforeChars =
    "ORIGINAL SHELL".length +
    "ORIGINAL READ".length +
    "ORIGINAL GREP".length +
    patch.length +
    widget.length +
    longSentence.length
  const result = applyContext(ev, config({ models: { "ollama/*": "compact" } }))
  expect(result.toolDescriptionsBefore.chars).toBe(beforeChars)
  expect(result.toolDescriptionsBefore.chars).toBeLessThan(beforeChars + multi.length)
  expect(result.toolDescriptionsBefore.estTokens).toBe(Math.ceil(beforeChars / 4))
  expect(schema).toEqual(snapshot)
  const updated = ev.tools.read?.input
  expect(updated).toBeDefined()
  expect(updated).not.toBe(schema)
  expect(ev.tools.shell?.description).toBe(NANO_TOOL_DESCRIPTIONS.shell)
  expect(ev.tools.read?.description).toBe(NANO_TOOL_DESCRIPTIONS.read)
  expect(ev.tools.grep?.description).toBe(NANO_TOOL_DESCRIPTIONS.grep)
  expect(ev.tools.patch?.description).toBe(patch)
  expect(ev.tools.widget_lookup?.description).toBe(widget)
  expect(ev.tools.long_note?.description).toBe(longSentence)

  expect(isRecord(updated)).toBe(true)
  if (!isRecord(updated)) return
  const properties = updated.properties
  expect(isRecord(properties)).toBe(true)
  if (!isRecord(properties)) return
  const mode = properties.mode
  const path = properties.path
  const note = properties.note
  const eightyNode = properties.eighty
  const midNode = properties.mid
  expect(isRecord(mode) && isRecord(path) && isRecord(note) && isRecord(eightyNode) && isRecord(midNode)).toBe(true)
  if (!isRecord(mode) || !isRecord(path) || !isRecord(note) || !isRecord(eightyNode) || !isRecord(midNode)) return
  expect(updated.type).toBe("object")
  expect(updated.required).toEqual(["path", "mode"])
  expect(updated.const).toBe("fixed")
  expect(mode.type).toBe("string")
  expect(mode.enum).toEqual(["safe", "fast"])
  expect(mode.description).toBe(opening)
  expect(path.description).toBe(short)
  expect(note.description).toBe(single)
  expect(eightyNode.description).toBe(eighty)
  expect(midNode.description).toBe(opening)
  const anyOf = updated.anyOf
  expect(Array.isArray(anyOf)).toBe(true)
  if (!Array.isArray(anyOf)) return
  const nestedNode = anyOf[0]
  expect(isRecord(nestedNode)).toBe(true)
  if (!isRecord(nestedNode)) return
  expect(nestedNode.description).toBe(nestedOpening)
  expect(anyOf[1]).toBeNull()

  const afterChars =
    (NANO_TOOL_DESCRIPTIONS.shell ?? "").length +
    (NANO_TOOL_DESCRIPTIONS.read ?? "").length +
    (NANO_TOOL_DESCRIPTIONS.grep ?? "").length +
    patch.length +
    widget.length +
    longSentence.length
  expect(result.toolDescriptionsAfter.chars).toBe(afterChars)

  const text = ev.system[0]?.text ?? ""
  expect(text).toContain("- widget_lookup: Fetch widgets from the remote service.")
  expect(text).toContain("- patch: Apply a multi-file patch")
  expect(text).toContain("- Prefer grep over shell for file exploration (faster, respects .gitignore).")
  const longLine = text.split("\n").find((line) => line.startsWith("- long_note: "))
  expect(longLine?.slice("- long_note: ".length)).toBe(longSentence.slice(0, 120))
  expect(longLine?.slice("- long_note: ".length).length).toBe(120)
})

test("unknown tool descriptions compress after the prompt is built", () => {
  const sentence = "First sentence stays."
  const long = `${sentence} ${"tail ".repeat(50)}`
  const huge = "h".repeat(250)
  const exact = "x".repeat(200)
  const knownOriginal = "R".repeat(250)
  expect(long.length).toBeGreaterThan(200)
  expect((NANO_TOOL_DESCRIPTIONS.read ?? "").length).toBeGreaterThan(200)

  const ev = event({
    providerID: "ollama",
    tools: {
      read: tool(knownOriginal),
      custom_tool: tool(long),
      huge_tool: tool(huge),
      short_custom: tool(exact),
    },
  })
  applyContext(ev, config({ models: { "ollama/*": "compact" } }))
  const text = ev.system[0]?.text ?? ""
  expect(ev.tools.read?.description).toBe(NANO_TOOL_DESCRIPTIONS.read)
  expect(ev.tools.custom_tool?.description).toBe(sentence)
  expect(ev.tools.huge_tool?.description).toBe("h".repeat(200))
  expect(ev.tools.short_custom?.description).toBe(exact)
  expect(text).toContain("- custom_tool: First sentence stays.")
  expect(text).toContain(`- huge_tool: ${"h".repeat(120)}`)
  expect(text).toContain("- read: Read file contents or list a directory")

  const kept = event({
    providerID: "ollama",
    tools: { read: tool(knownOriginal), custom_tool: tool(long) },
  })
  applyContext(
    kept,
    config({
      models: { "ollama/*": { preset: "compact", tools: { compress: { known: false } } } },
    }),
  )
  expect(kept.tools.read?.description).toBe(knownOriginal)
  expect(kept.tools.custom_tool?.description).toBe(sentence)
})

test("compressTools skips an unknown tool whose description is missing", () => {
  const sentence = "First sentence stays."
  const long = `${sentence} ${"tail ".repeat(40)}`
  expect(long.length).toBeGreaterThan(200)
  const missing = tool("placeholder")
  Reflect.deleteProperty(missing, "description")
  const tools: SessionContext["tools"] = {
    custom_tool: missing,
    other_tool: tool(long),
  }
  compressTools(tools, { known: true, unknown: true, params: false })
  const description: unknown = tools.custom_tool?.description
  expect(description).toBeUndefined()
  expect(tools.other_tool?.description).toBe(sentence)
})

test("added tool snippets and descriptions are used", () => {
  const names = ["skill", "apply_patch", "lsp", "batch", "plan_enter", "plan_exit"] as const
  const tools: SessionContext["tools"] = {}
  for (const name of names) tools[name] = tool(`ORIGINAL ${name}`)
  const ev = event({ providerID: "ollama", tools })
  applyContext(ev, config({ models: { "ollama/*": "compact" } }))
  const text = ev.system[0]?.text ?? ""
  for (const name of names) {
    expect(text).toContain(`- ${name}: ${NANO_TOOL_SNIPPETS[name]}`)
    expect(ev.tools[name]?.description).toBe(NANO_TOOL_DESCRIPTIONS[name])
  }
})

test("execute tool snippet and description replace the stock text", () => {
  const snippet = "Run JavaScript in Code Mode to script tool calls and HTTP requests"
  const description =
    "Run JavaScript in a confined Code Mode runtime to script tool calls and HTTP requests and compose their results."
  expect(NANO_TOOL_SNIPPETS.execute).toBe(snippet)
  expect(NANO_TOOL_DESCRIPTIONS.execute).toBe(description)

  const ev = event({
    providerID: "ollama",
    tools: { execute: tool("E".repeat(1237)) },
  })
  applyContext(ev, config({ models: { "ollama/*": "compact" } }))
  expect(ev.tools.execute?.description).toBe(description)
  expect(ev.system[0]?.text).toContain(`- execute: ${snippet}`)
})

test("firstSentence keeps abbreviations and version numbers", () => {
  expect(firstSentence("Glob pattern to filter files, e.g. *.ts. Defaults to all.")).toBe(
    "Glob pattern to filter files, e.g. *.ts.",
  )
  expect(firstSentence("Filter files (e.g. *.ts). Defaults to all.")).toBe("Filter files (e.g. *.ts).")
  expect(firstSentence("Supports v2.0 schemas. Uses strict matching.")).toBe("Supports v2.0 schemas.")
  expect(firstSentence("Use the short form, i.e. this one. Ignore the rest.")).toBe("Use the short form, i.e. this one.")
  expect(firstSentence("Compare left vs. right side. Ignore the rest.")).toBe("Compare left vs. right side.")
  expect(firstSentence("Bring the files, etc. before lunch. Ignore the rest.")).toBe(
    "Bring the files, etc. before lunch.",
  )
  expect(firstSentence("Ask Mr. Smith before editing. Ignore the rest.")).toBe("Ask Mr. Smith before editing.")
  expect(firstSentence("Ask Dr. Smith before editing. Ignore the rest.")).toBe("Ask Dr. Smith before editing.")
  expect(firstSentence("No. Keep going anyway. Ignore the rest.")).toBe("No. Keep going anyway.")
  expect(firstSentence("See v2. notes here. Ignore the rest.")).toBe("See v2. notes here.")
  expect(firstSentence("Requires v1. data. Ignore the rest.")).toBe("Requires v1. data.")
})

test("firstSentence keeps parenthesized and quoted abbreviations", () => {
  expect(firstSentence("Filter files (e.g. *.ts or *.tsx). Defaults to all files.")).toBe(
    "Filter files (e.g. *.ts or *.tsx).",
  )
  expect(firstSentence('"(e.g. *.ts)"')).toBe('"(e.g. *.ts)"')
  expect(firstSentence('"(i.e. foo)"')).toBe('"(i.e. foo)"')
  expect(firstSentence('"(v2.0)"')).toBe('"(v2.0)"')
  expect(firstSentence("See (v2. notes). Ignore the rest.")).toBe("See (v2. notes).")
  expect(firstSentence("Keep [e.g. this]. Drop the rest.")).toBe("Keep [e.g. this].")
  expect(firstSentence("Keep {i.e. this}. Drop the rest.")).toBe("Keep {i.e. this}.")
  expect(firstSentence("Keep `e.g. this`. Drop the rest.")).toBe("Keep `e.g. this`.")
})

test("parseConfig fills defaults and drops garbage", () => {
  expect(parseConfig({})).toEqual(DEFAULTS)
  expect(parseConfig(null)).toEqual(DEFAULTS)
  expect(parseConfig("nope")).toEqual(DEFAULTS)
  expect(Object.keys(parseConfig({}).models)).toEqual([
    "ollama/*",
    "lmstudio/*",
    "omlx/*",
    "openai-compatible/*",
    "local/*",
  ])
  expect(BUILTIN_MODELS).toEqual(DEFAULTS.models)

  const garbage = parseConfig({
    enabled: "yes",
    debug: "false",
    defaults: {
      preset: "nope",
      agents: ["plan", 1],
      tools: { compress: "nope" },
      system: { project: "yes", skills: 0, singleMessage: "yes" },
    },
    models: {
      "ollama/*": {
        preset: "minimal",
        extra: 1,
        tools: { keep: ["read", 1], drop: [false, "shell"], extra: 2 },
        system: { project: false, extra: 3 },
      },
      "lmstudio/*": { preset: "nope", agents: ["plan"] },
      "omlx/*": "nope",
      "local/*": false,
      "openai-compatible/*": true,
      "custom/*": 5,
      "other/*": { preset: "nope" },
      "mixed/*": { tools: ["read", 1, "shell", false] },
      "empty-tools/*": { tools: [1, false] },
    },
    extra: true,
  })
  expect(garbage.enabled).toBe(true)
  expect(garbage.debug).toBe(false)
  expect(garbage.defaults.preset).toBe("balanced")
  expect(garbage.defaults.agents).toEqual(["build", "plan"])
  expect(garbage.defaults.tools.compress).toEqual({ known: true, unknown: true, params: true })
  expect(garbage.defaults.system).toEqual({ project: true, skills: "auto", singleMessage: true })
  expect(garbage.models["ollama/*"]).toEqual({
    preset: "minimal",
    tools: { keep: ["read"], drop: ["shell"] },
    system: { project: false },
  })
  expect(garbage.models["lmstudio/*"]).toEqual({ agents: ["plan"] })
  expect(garbage.models["omlx/*"]).toBeUndefined()
  expect(garbage.models["local/*"]).toBe(false)
  expect(garbage.models["openai-compatible/*"]).toBe(true)
  expect(garbage.models["custom/*"]).toBeUndefined()
  expect(garbage.models["other/*"]).toEqual({})
  expect(garbage.models["mixed/*"]).toEqual({ tools: ["read", "shell"] })
  expect(garbage.models["empty-tools/*"]).toEqual({ tools: [] })
  expect(Object.hasOwn(garbage, "extra")).toBe(false)

  const custom = parseConfig({ models: { "openai/*": "compact" } })
  expect(custom.models["openai/*"]).toBe("compact")
  for (const key of ["ollama/*", "lmstudio/*", "omlx/*", "openai-compatible/*", "local/*"]) {
    expect(custom.models[key]).toBeUndefined()
  }
  expect(parseConfig({ models: null }).models).toEqual(BUILTIN_MODELS)
  expect(parseConfig({ models: [] }).models).toEqual(BUILTIN_MODELS)
  expect(parseConfig({ models: "balanced" }).models).toEqual(BUILTIN_MODELS)
  expect(parseConfig({ models: {} }).models).toEqual({})
  expect(parseConfig({ defaults: { agents: [] } }).defaults.agents).toEqual([])
  expect(parseConfig({ defaults: { preset: "compact" } }).defaults.preset).toBe("compact")
  expect(parseConfig({ defaults: { tools: { compress: "known" } } }).defaults.tools.compress).toEqual({
    known: true,
    unknown: false,
    params: true,
  })
  expect(parseConfig({ defaults: { tools: { compress: false } } }).defaults.tools.compress).toEqual({
    known: false,
    unknown: false,
    params: false,
  })
  expect(parseConfig({ defaults: { tools: { compress: { unknown: false } } } }).defaults.tools.compress).toEqual({
    known: true,
    unknown: false,
    params: true,
  })
})

test("loadConfig merges layers and ignores invalid json", () => {
  const root = mkdtempSync(join(tmpdir(), "opencode-nano-config-"))
  const globalPath = join(root, "global.json")
  const projectPath = join(root, "project.json")
  writeFileSync(
    globalPath,
    JSON.stringify({
      enabled: false,
      debug: true,
      defaults: {
        preset: "minimal",
        agents: ["global-agent"],
        tools: { compress: "known" },
        system: { project: false },
      },
      models: {
        "ollama/*": { preset: "minimal", tools: { drop: ["shell"] } },
        "lmstudio/*": "compact",
      },
    }),
  )
  writeFileSync(
    projectPath,
    JSON.stringify({
      enabled: "yes",
      debug: false,
      defaults: {
        preset: "nope",
        agents: "nope",
        tools: { compress: { unknown: true } },
        system: { skills: false },
      },
      models: {
        "ollama/*": { system: { skills: false } },
      },
    }),
  )
  const loaded = loadConfig({ globalPath, projectPath }, { enabled: true, defaults: { agents: ["inline-agent"] } })
  expect(loaded.enabled).toBe(true)
  expect(loaded.debug).toBe(false)
  expect(loaded.defaults.preset).toBe("minimal")
  expect(loaded.defaults.agents).toEqual(["inline-agent"])
  expect(loaded.defaults.tools.compress).toEqual({ known: true, unknown: true, params: true })
  expect(loaded.defaults.system).toEqual({ project: false, skills: false, singleMessage: true })
  expect(loaded.models["ollama/*"]).toEqual({ system: { skills: false } })
  expect(loaded.models["lmstudio/*"]).toBe("compact")
  expect(loaded.models["omlx/*"]).toBeUndefined()
  expect(Object.keys(loaded.models)).toEqual(["lmstudio/*", "ollama/*"])

  writeFileSync(globalPath, "{")
  writeFileSync(projectPath, JSON.stringify({ enabled: false }))
  const skipped = loadConfig({ globalPath, projectPath })
  expect(skipped.enabled).toBe(false)
  expect(Object.keys(skipped.models)).toEqual([
    "ollama/*",
    "lmstudio/*",
    "omlx/*",
    "openai-compatible/*",
    "local/*",
  ])
  expect(skipped.models).toEqual(BUILTIN_MODELS)

  writeFileSync(globalPath, JSON.stringify({ debug: true, models: { "openai/*": "compact" } }))
  writeFileSync(projectPath, "{")
  const kept = loadConfig({ globalPath, projectPath })
  expect(kept.debug).toBe(true)
  expect(kept.enabled).toBe(true)
  expect(kept.models).toEqual({ "openai/*": "compact" })

  writeFileSync(globalPath, JSON.stringify({ debug: true }))
  writeFileSync(projectPath, JSON.stringify({ enabled: true }))
  const injected = loadConfig({ globalPath, projectPath })
  expect(injected.debug).toBe(true)
  expect(injected.models).toEqual(BUILTIN_MODELS)

  const missing = loadConfig({
    globalPath: join(root, "missing-global.json"),
    projectPath: join(root, "missing-project.json"),
  })
  expect(missing).toEqual(DEFAULTS)
})

test("same tier tie break prefers literals then later order", () => {
  const pair = () =>
    event({
      providerID: "omlx",
      modelID: "qwen4",
      tools: { read: tool("R"), shell: tool("S"), grep: tool("G") },
    })

  const more = pair()
  applyContext(
    more,
    config({
      models: {
        "omlx/qwen*": { tools: { keep: ["read"] } },
        "omlx/qw*": { tools: { keep: ["shell"] } },
      },
    }),
  )
  expect(Object.keys(more.tools)).toEqual(["read"])

  const later = pair()
  applyContext(
    later,
    config({
      models: {
        "omlx/qwen*": { tools: { keep: ["read"] } },
        "omlx/*wen4": { tools: { keep: ["shell"] } },
      },
    }),
  )
  expect(Object.keys(later.tools)).toEqual(["shell"])

  const root = mkdtempSync(join(tmpdir(), "opencode-nano-tie-"))
  const globalPath = join(root, "global.json")
  const projectPath = join(root, "project.json")
  writeFileSync(globalPath, JSON.stringify({ models: { "omlx/qwen*": { tools: { keep: ["read"] } } } }))
  writeFileSync(projectPath, JSON.stringify({ models: { "omlx/qw*": { tools: { keep: ["shell"] } } } }))
  const across = pair()
  applyContext(across, loadConfig({ globalPath, projectPath }))
  expect(Object.keys(across.tools)).toEqual(["read"])

  writeFileSync(globalPath, JSON.stringify({ models: { "omlx/qwen*": { tools: { keep: ["read"] } } } }))
  writeFileSync(projectPath, JSON.stringify({ models: { "omlx/*wen4": { tools: { keep: ["shell"] } } } }))
  const laterLayer = pair()
  applyContext(laterLayer, loadConfig({ globalPath, projectPath }))
  expect(Object.keys(laterLayer.tools)).toEqual(["shell"])

  writeFileSync(
    globalPath,
    JSON.stringify({
      models: {
        "omlx/*wen4": { tools: { keep: ["read"] } },
        "omlx/qwen*": { tools: { keep: ["grep"] } },
      },
    }),
  )
  writeFileSync(projectPath, JSON.stringify({ models: { "omlx/*wen4": { tools: { keep: ["shell"] } } } }))
  const moved = pair()
  applyContext(moved, loadConfig({ globalPath, projectPath }))
  expect(Object.keys(moved.tools)).toEqual(["shell"])
})

test("the repo has no legacy plugin names", () => {
  const needles = ["pi" + "-prompt", "opencode" + "-pi"]
  const root = join(import.meta.dir, "..")
  const hits: string[] = []
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        visit(path)
        continue
      }
      if (!entry.isFile()) continue
      const text = readFileSync(path).toString("utf8").toLowerCase()
      for (const needle of needles) {
        if (text.includes(needle)) hits.push(path)
      }
    }
  }
  visit(root)
  expect(hits).toEqual([])
})

test("debug log writes one json line and creates the directory", () => {
  const root = mkdtempSync(join(tmpdir(), "opencode-nano-log-"))
  const logPath = join(root, "missing", "state", "debug.log")
  const ev = event({ providerID: "ollama", modelID: "qwen", agent: "build", system: [textPart(VERBOSE)] })
  const beforeChars = VERBOSE.length
  const result = applyContext(ev, config({ debug: true }), logPath)
  expect(result.matched).toBe(true)
  const lines = logRecords(readFileSync(logPath, "utf8"))
  expect(lines).toHaveLength(1)
  const parsed = lines[0]
  if (parsed === undefined) return
  expect(readString(parsed, "providerID")).toBe("ollama")
  expect(readString(parsed, "modelID")).toBe("qwen")
  expect(readString(parsed, "agent")).toBe("build")
  expect(parsed.matched).toBe(true)
  expect(parsed.reason).toBeUndefined()
  expect(Object.hasOwn(parsed, "reason")).toBe(false)
  expect(parsed.matchedRules).toEqual(["ollama/*"])
  expect(parsed.preset).toBe("balanced")
  expect(parsed.stripped).toEqual([])
  expect(typeof parsed.timestamp).toBe("string")
  expect(readString(parsed, "timestamp")).toContain("T")
  const systemBefore = usageRecord(isRecord(parsed.system) ? parsed.system.before : undefined)
  const systemAfter = usageRecord(isRecord(parsed.system) ? parsed.system.after : undefined)
  expect(systemBefore.chars).toBe(beforeChars)
  expect(systemBefore.estTokens).toBe(Math.ceil(beforeChars / 4))
  expect(systemAfter.chars).toBe(result.systemAfter.chars)
  expect(systemAfter.estTokens).toBe(Math.ceil(systemAfter.chars / 4))

  const cloud = event({ providerID: "anthropic", modelID: "claude-sonnet", agent: "build" })
  applyContext(cloud, config({ debug: true }), logPath)
  const appended = logRecords(readFileSync(logPath, "utf8"))
  expect(appended).toHaveLength(2)
  const second = appended[1]
  if (second === undefined) return
  expect(second.matched).toBe(false)
  expect(second.reason).toBe("model")
  expect(second.modelID).toBe("claude-sonnet")
  expect(second.preset).toBeNull()
  expect(second.matchedRules).toEqual([])

  const silent = join(root, "silent.log")
  applyContext(event(), config({ debug: false }), silent)
  expect(() => readFileSync(silent, "utf8")).toThrow()
})

test("debug record reports sections and tool sizes", () => {
  const root = mkdtempSync(join(tmpdir(), "opencode-nano-sizes-"))
  const logPath = join(root, "sizes.log")
  const longParam = "p".repeat(180)
  const tools = {
    zeta: tool("zz", { type: "object", properties: { note: { type: "string", description: longParam } } }),
    alpha: tool("a".repeat(40)),
    mid: tool("m".repeat(10)),
  }
  const ev = event({ providerID: "ollama", modelID: "qwen", agent: "build", tools, system: [textPart(VERBOSE)] })
  const descBefore = "zz".length + 40 + 10
  const toolsJsonBefore = JSON.stringify(ev.tools).length
  const sizesBefore = Object.fromEntries(
    Object.keys(ev.tools).map((name) => [name, JSON.stringify(ev.tools[name]).length]),
  )
  const result = applyContext(
    ev,
    config({
      debug: true,
      models: { "ollama/*": { preset: "compact", tools: { drop: ["alpha"] } } },
    }),
    logPath,
  )
  const toolsJsonAfter = JSON.stringify(ev.tools).length
  const parsed = logRecords(readFileSync(logPath, "utf8"))[0]
  if (parsed === undefined) throw new Error("missing debug record")
  expect(parsed.matched).toBe(true)
  expect(parsed.preset).toBe("compact")
  expect(parsed.matchedRules).toEqual(["ollama/*"])
  expect(parsed.stripped).toEqual(["alpha"])
  expect(Object.hasOwn(parsed, "reason")).toBe(false)
  const descriptions = parsed.toolDescriptions
  expect(isRecord(descriptions)).toBe(true)
  if (!isRecord(descriptions)) return
  const descriptionsBefore = usageRecord(descriptions.before)
  const descriptionsAfter = usageRecord(descriptions.after)
  expect(descriptionsBefore.chars).toBe(descBefore)
  expect(descriptionsBefore.estTokens).toBe(Math.ceil(descBefore / 4))
  expect(descriptionsAfter.chars).toBe("zz".length + 10)
  expect(descriptionsBefore.chars).toBeLessThan(descBefore + longParam.length)
  expect(parsed.toolsJson).toEqual({ before: toolsJsonBefore, after: toolsJsonAfter })

  const expectedBreakdown = [
    { name: "zeta", charsBefore: sizesBefore.zeta, charsAfter: JSON.stringify(ev.tools.zeta).length },
    { name: "mid", charsBefore: sizesBefore.mid, charsAfter: JSON.stringify(ev.tools.mid).length },
    { name: "alpha", charsBefore: sizesBefore.alpha, charsAfter: 0 },
  ].sort((left, right) => {
    if (left.charsAfter !== right.charsAfter) return right.charsAfter - left.charsAfter
    if (left.charsBefore !== right.charsBefore) return right.charsBefore - left.charsBefore
    if (left.name < right.name) return -1
    if (left.name > right.name) return 1
    return 0
  })
  expect(parsed.toolsBreakdown).toEqual(expectedBreakdown)

  const sections = parsed.sections
  expect(isRecord(sections)).toBe(true)
  if (!isRecord(sections)) return
  const base = usageRecord(sections.base)
  const environment = usageRecord(sections.environment)
  const project = usageRecord(sections.project)
  const skills = usageRecord(sections.skills)
  expect(base.chars).toBe(result.systemAfter.chars)
  expect(base.estTokens).toBe(Math.ceil(base.chars / 4))
  expect(environment).toEqual({ chars: 0, estTokens: 0 })
  expect(project).toEqual({ chars: 0, estTokens: 0 })
  expect(skills).toEqual({ chars: 0, estTokens: 0 })

  const sectionsLog = join(root, "sections.log")
  const realistic = event({
    providerID: "ollama",
    system: realisticSystem(),
    tools: withSkill({ read: tool("READ") }),
  })
  const realisticResult = applyContext(realistic, config({ debug: true, models: { "ollama/*": "compact" } }), sectionsLog)
  const realisticRecord = logRecords(readFileSync(sectionsLog, "utf8"))[0]
  if (realisticRecord === undefined || !isRecord(realisticRecord.sections)) throw new Error("missing section record")
  expect(realisticRecord.preset).toBe("compact")
  expect(realisticRecord.matchedRules).toEqual(["ollama/*"])
  const realisticSections = {
    base: usageRecord(realisticRecord.sections.base),
    environment: usageRecord(realisticRecord.sections.environment),
    project: usageRecord(realisticRecord.sections.project),
    skills: usageRecord(realisticRecord.sections.skills),
  }
  expect(realisticSections.base.chars).toBeGreaterThan(0)
  expect(realisticSections.environment.chars).toBeGreaterThan(0)
  expect(realisticSections.project.chars).toBeGreaterThan(0)
  expect(realisticSections.skills.chars).toBeGreaterThan(0)
  const sectionChars =
    realisticSections.base.chars +
    realisticSections.environment.chars +
    realisticSections.project.chars +
    realisticSections.skills.chars
  expect(realisticResult.systemAfter.chars).toBe(sectionChars + 6)
  for (const section of Object.values(realisticSections)) {
    expect(section.estTokens).toBe(Math.ceil(section.chars / 4))
  }

  const cloudLog = join(root, "cloud.log")
  const cloudTools = { read: tool("READ"), shell: tool("SHELL") }
  const cloud = event({ providerID: "anthropic", modelID: "claude-sonnet", tools: cloudTools })
  const cloudJson = JSON.stringify(cloud.tools).length
  applyContext(cloud, config({ debug: true }), cloudLog)
  const cloudRecord = logRecords(readFileSync(cloudLog, "utf8"))[0]
  if (cloudRecord === undefined || !isRecord(cloudRecord.sections)) throw new Error("missing unmatched record")
  expect(cloudRecord.matched).toBe(false)
  expect(cloudRecord.reason).toBe("model")
  expect(cloudRecord.preset).toBeNull()
  expect(cloudRecord.matchedRules).toEqual([])
  expect(cloudRecord.stripped).toEqual([])
  expect(cloud.tools.read).toBeDefined()
  expect(cloudRecord.toolsJson).toEqual({ before: cloudJson, after: cloudJson })
  for (const key of ["base", "environment", "project", "skills"]) {
    expect(usageRecord(cloudRecord.sections[key])).toEqual({ chars: 0, estTokens: 0 })
  }
})

test("parts without instruction metadata still yield the same pieces", () => {
  const skills = "Skills provide specialized instructions for this run.\n<available_skills>\n<skill>ship</skill>\n</available_skills>"
  const body = [
    VERBOSE,
    "",
    "Today's date is now: Fri Dec 11 2026",
    "",
    "<env>",
    "Working directory: /work",
    "Platform: linux",
    "Is directory a git repo: no",
    "</env>",
    "",
    skills,
    "",
    "Instructions from: /work/AGENTS.md",
    "Prefer small diffs.",
  ].join("\n")
  const ev = event({
    providerID: "local",
    system: [textPart(body)],
    tools: withSkill({ read: tool("READ") }),
  })
  applyContext(ev, config({ models: { "local/*": "compact" } }))
  const text = ev.system[0]?.text ?? ""
  expect(text).not.toContain(VERBOSE)
  expect(text).toContain("Current date: Fri Dec 11 2026")
  expect(text).toContain("Working directory: /work")
  expect(text).toContain("Platform: linux")
  expect(text).toContain("Git repo: no")
  expect(text).toContain("# Project Context")
  expect(text).toContain("Instructions from: /work/AGENTS.md")
  expect(text).toContain("Prefer small diffs.")
  expect(text).toContain("<skill>ship</skill>")
  expect(text).not.toContain("<env>")
  expect(text).not.toContain("Today's date")
})

test("agents metadata stays whole when the file contains section markers", () => {
  const tail = "distinctive-agents-tail-9f3c"
  const agentsBody = [
    "Keep this agents file intact.",
    "<env>",
    "Working directory: /inside-the-agents-file",
    "</env>",
    "<available_skills>",
    "<skill>inside-agents</skill>",
    "</available_skills>",
    "Today's date: mentioned inside the agents file",
    tail,
  ].join("\n")
  const rendered = [DATE, ENVIRONMENT, SKILLS, `Instructions from: /repo/AGENTS.md\n${agentsBody}`].join("\n\n")
  const ev = event({
    providerID: "ollama",
    tools: withSkill({ read: tool("READ") }),
    system: [
      textPart(rendered, {
        experimental: {
          instructions: [
            { key: "core/date", text: DATE },
            { key: "core/environment", text: ENVIRONMENT },
            { key: "core/skill-guidance", text: SKILLS },
            { key: "core/instructions", text: agentsBody },
          ],
        },
      }),
    ],
  })
  applyContext(ev, config({ models: { "ollama/*": "compact" } }))
  const text = ev.system[0]?.text ?? ""
  expect(text.split(tail).length - 1).toBe(1)
  expect(text.split("Keep this agents file intact.").length - 1).toBe(1)
  expect(text.split("Working directory: /inside-the-agents-file").length - 1).toBe(1)
  expect(text.split("Instructions from: /repo/AGENTS.md").length - 1).toBe(0)
  expect(text).toContain("Today's date: mentioned inside the agents file")
  expect(text).toContain("<skill>inside-agents</skill>")
  expect(text.indexOf("Working directory: /inside-the-agents-file")).toBeLessThan(text.indexOf(tail))
  expect(text.indexOf("<env>\nWorking directory: /inside-the-agents-file")).toBeGreaterThan(-1)
})

test("globs escape regex metacharacters and anchor", () => {
  const dot = event({ providerID: "anthropic", modelID: "a.b" })
  const crossed = event({ providerID: "anthropic", modelID: "aXb" })
  const question = event({ providerID: "anthropic", modelID: "abc" })
  const longer = event({ providerID: "anthropic", modelID: "abbc" })
  expect(applyContext(dot, config({ models: { "anthropic/a.b": true } })).matched).toBe(true)
  const missed = applyContext(crossed, config({ models: { "anthropic/a.b": true } }))
  expect(missed.matched).toBe(false)
  expect(missed.reason).toBe("model")
  expect(applyContext(question, config({ models: { "anthropic/a?c": true } })).matched).toBe(true)
  expect(applyContext(longer, config({ models: { "anthropic/a?c": true } })).matched).toBe(false)

  const tools = event({
    providerID: "ollama",
    tools: { "a.b": tool("DOT"), aXb: tool("CROSS"), abc: tool("Q") },
  })
  applyContext(tools, config({ models: { "ollama/*": { tools: { keep: ["a.b", "a?c"] } } } }))
  expect(tools.tools["a.b"]).toBeDefined()
  expect(tools.tools.abc).toBeDefined()
  expect(tools.tools.aXb).toBeUndefined()
})

test("plan agent adds the read-only guideline", () => {
  const ev = event({ agent: "Plan", providerID: "ollama", tools: { read: tool("READ") } })
  const result = applyContext(ev, config())
  expect(result.matched).toBe(true)
  expect(ev.system[0]?.text).toContain(
    "- Plan mode is active: read-only research only; do not modify files or run mutating commands.",
  )
})

test("joined instruction files are kept once", () => {
  const agents = "Instructions from: /repo/AGENTS.md\nFollow the repo rules."
  const claude = "Instructions from: /repo/CLAUDE.md\nAlso this."
  const combined = `${agents}\n\n${claude}`
  const ev = event({
    providerID: "ollama",
    tools: { read: tool("READ") },
    system: [
      textPart(combined, {
        experimental: {
          instructions: [{ key: "core/instructions", text: combined }],
        },
      }),
    ],
  })
  applyContext(ev, config())
  const text = ev.system[0]?.text ?? ""
  expect(text.split("Instructions from: /repo/AGENTS.md").length - 1).toBe(1)
  expect(text.split("Instructions from: /repo/CLAUDE.md").length - 1).toBe(1)
  expect(text.split("# Project Context").length - 1).toBe(1)
})

test("plugin id is opencode-nano", () => {
  expect(plugin.id).toBe("opencode-nano")
})

function runIsolated(body: string): { status: number | null; stdout: string; stderr: string; log: string } {
  const home = mkdtempSync(join(tmpdir(), "opencode-nano-home-"))
  const file = join(home, "case.ts")
  const pluginPath = join(import.meta.dir, "../src/index.ts")
  const source = [
    'import { mkdirSync, writeFileSync } from "node:fs"',
    'import { join } from "node:path"',
    `import plugin from ${JSON.stringify(pluginPath)}`,
    "",
    "const home = process.env.HOME",
    'if (typeof home !== "string" || home.length === 0) throw new Error("HOME missing")',
    'const project = join(home, "project")',
    'mkdirSync(join(project, ".opencode"), { recursive: true })',
    "",
    body,
    "",
  ].join("\n")
  writeFileSync(file, source)
  const result = spawnSync("bun", [file], {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, HOME: home },
    encoding: "utf8",
  })
  const logPath = join(home, ".local", "state", "opencode", "opencode-nano.log")
  let log = ""
  try {
    log = readFileSync(logPath, "utf8")
  } catch {
    log = ""
  }
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    log,
  }
}

test("setup logs the resolved config and reloads files", () => {
  const result = runIsolated(`
let callback = (_event) => {}
const ctx = {
  location: { project: { directory: project } },
  options: { debug: true },
  session: {
    hook: async (_name, cb) => {
      callback = cb
      return { dispose: async () => {} }
    },
  },
}
await plugin.setup(ctx)
writeFileSync(join(project, ".opencode", "opencode-nano.json"), JSON.stringify({ models: { "ollama/*": { tools: { drop: ["grep"] } } } }))
const ev = {
  model: { providerID: "ollama", id: "qwen" },
  system: [{ type: "text", text: "hello" }],
  agent: "build",
  tools: {
    read: { description: "READ", input: { type: "object" } },
    grep: { description: "GREP", input: { type: "object" } },
  },
}
await callback(ev)
console.log(ev.tools.grep === undefined ? "GREP_GONE" : "GREP_KEPT")
`)
  expect(result.status).toBe(0)
  expect(result.stdout).toContain("GREP_GONE")
  const lines = logRecords(result.log)
  const loaded = lines.find((line) => line.phase === "loaded")
  expect(loaded).toBeDefined()
  expect(loaded?.config).toEqual({ ...DEFAULTS, debug: true })
  const request = lines.find((line) => line.matched === true)
  expect(request?.stripped).toEqual(["grep"])
  expect(request?.matchedRules).toEqual(["ollama/*"])
  expect(request?.preset).toBe("balanced")
})

test("context errors are logged when debug is false", () => {
  const result = runIsolated(`
let callback = async (_event) => {}
const ctx = {
  location: { project: { directory: project } },
  options: { debug: false },
  session: {
    hook: async (_name, cb) => {
      callback = cb
      return { dispose: async () => {} }
    },
  },
}
await plugin.setup(ctx)
await callback({})
console.log("CONTEXT_CONTINUED")
`)
  expect(result.status).toBe(0)
  expect(result.stdout).toContain("CONTEXT_CONTINUED")
  const lines = logRecords(result.log)
  expect(lines.some((line) => line.phase === "loaded")).toBe(false)
  const failure = lines.find((line) => line.phase === "context")
  expect(failure).toBeDefined()
  expect(typeof failure?.message).toBe("string")
  expect(String(failure?.message).length).toBeGreaterThan(0)
})

test("setup errors are logged and rejected", () => {
  const result = runIsolated(`
const ctx = {
  location: { project: { directory: project } },
  options: { debug: false },
  session: {
    hook: async () => {
      throw new Error("hook failed")
    },
  },
}
await plugin.setup(ctx)
`)
  expect(result.status).not.toBe(0)
  const lines = logRecords(result.log)
  const failure = lines.find((line) => line.phase === "setup")
  expect(failure?.message).toBe("hook failed")
})

test("setup logs an error when the project directory cannot be read", () => {
  const result = runIsolated(`
const ctx = {
  location: {
    project: {
      get directory() {
        throw new Error("directory failed")
      },
    },
  },
  options: { debug: false },
  session: {
    hook: async () => ({ dispose: async () => {} }),
  },
}
await plugin.setup(ctx)
`)
  expect(result.status).not.toBe(0)
  const lines = logRecords(result.log)
  const failure = lines.find((line) => line.phase === "setup")
  expect(failure?.message).toBe("directory failed")
})
