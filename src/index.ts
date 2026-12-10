import { Plugin } from "@opencode/plugin"
import { appendDebugRecord, applyContext } from "./apply.js"
import { configLocations, loadConfig, type NanoConfig } from "./config.js"

interface ErrorRecord {
  timestamp: string
  phase: "setup" | "context"
  message: string
  stack?: string
}

function errorRecord(phase: "setup" | "context", error: unknown): ErrorRecord {
  const record: ErrorRecord = {
    timestamp: new Date().toISOString(),
    phase,
    message: error instanceof Error ? error.message : String(error),
  }
  if (error instanceof Error && typeof error.stack === "string" && error.stack.length > 0) {
    record.stack = error.stack
  }
  return record
}

function logLoaded(config: NanoConfig): void {
  appendDebugRecord({
    timestamp: new Date().toISOString(),
    phase: "loaded",
    config,
  })
}

export default Plugin.define({
  id: "opencode-nano",
  setup: async (ctx) => {
    try {
      const locations = configLocations(ctx.location.project.directory)
      const config = loadConfig(locations, ctx.options)
      if (config.debug) logLoaded(config)
      await ctx.session.hook("context", (event) => {
        try {
          const fresh = loadConfig(locations, ctx.options)
          applyContext(event, fresh)
        } catch (error) {
          appendDebugRecord(errorRecord("context", error))
        }
      })
    } catch (error) {
      appendDebugRecord(errorRecord("setup", error))
      throw error
    }
  },
})
