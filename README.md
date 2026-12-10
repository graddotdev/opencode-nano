# opencode-nano

opencode-nano cuts OpenCode V2 system-prompt and tool-schema overhead for local and cloud models with per-model rules.

## Install

Add the package to the `plugins` array in `opencode.json`.

```json
{
  "plugins": [
    {
      "package": "opencode-nano",
      "options": {
        "models": {
          "omlx/*": "balanced"
        }
      }
    }
  ]
}
```

That `models` object replaces the built-in patterns. Omit `models` to keep `ollama/*`, `lmstudio/*`, `omlx/*`, `openai-compatible/*`, and `local/*` on the `balanced` preset.

## Presets

The default preset is `balanced`. A preset replaces the tool allowlist and the drop list, and it sets compression back to `defaults.tools.compress`. `compact` uses an empty allowlist, so every tool stays.

On Qwen4, stock OpenCode V2 is about 5.0K tokens. `balanced` is about 1.5K tokens. `minimal` is about 1.1K tokens.

| Preset | Tools kept |
| --- | --- |
| `minimal` | `read`, `edit`, `write`, `shell` |
| `balanced` | `read`, `edit`, `write`, `shell`, `grep`, `glob` |
| `compact` | Every tool |

## Config

Copy `opencode-nano.example.json` to a path below. The plugin does not read the example file.

Config merges in this order. Each later layer overrides the earlier one.

1. `~/.config/opencode/opencode-nano.json`
2. `<project>/.opencode/opencode-nano.json`
3. Inline `options` on the plugin entry

`enabled`, `debug`, and `defaults` merge field by field. `enabled` defaults to true. `debug` defaults to false. A missing file is ignored. Invalid JSON is ignored.

A `models` object on any layer turns off the five built-in patterns. Layers then merge by pattern key. A later layer replaces the entry for the same key. An empty object still counts as a `models` object.

### Patterns

A pattern matches the provider and the model id. Matching ignores case. `*` matches any text. `?` matches one character. A pattern with no slash matches that provider, and every model id on that provider matches.

Broader patterns run first. A more specific pattern overrides them. At the same specificity, the pattern with more characters other than `*` and `?` wins. If that count matches, the later pattern wins.

| Pattern | What it matches |
| --- | --- |
| `*` | Any provider and any model |
| `provider/*` | Every model on that provider |
| `provider/model*` | Model ids with that prefix |
| `provider/model` | One exact id |

`false` on the most specific match leaves the request unchanged. `false` on a broader match clears the broader rules. Later matches then start from defaults.

`true` applies `defaults.preset`. A preset name applies that preset. An object can set `preset`, `agents`, `tools`, and `system`.

### Defaults

`defaults.preset` is `balanced`. `defaults.agents` is `build` and `plan`. The comparison ignores case. The plugin does not rewrite `compaction`, `title`, or `summary`.

### Tools

`tools` is a list of names, or an object with `keep`, `drop`, and `compress`.

A list sets the allowlist and clears the drop list. A non-empty `keep` removes each tool whose name matches no pattern. An empty `keep` keeps every tool. `drop` then removes each remaining match. Name patterns ignore case.

`compress` accepts `true`, `false`, `all`, `known`, or an object with `known`, `unknown`, and `params`.

`false` turns compression off. `true` and `all` shorten known tool text, unknown tool text, and parameter text. `known` shortens known tool text and parameter text, and leaves unknown tool text as it arrived. An object replaces only the flags it sets.

Unknown tool text longer than 200 characters is cut to its first sentence, then to 200 characters. Parameter text longer than 80 characters is cut to its first sentence when that sentence is shorter than the original text.

### System text

`system.project` keeps the project instructions when true. The default is true.

`system.skills` accepts `auto`, `true`, and `false`. `auto` keeps the skills section only when the `skill` tool is still present. `true` keeps the section when that tool is absent. `false` removes the section while the tool is still there.

`system.singleMessage` puts the prompt in one system message when true. The default is true. When false, project text and skills text go in a second message when either one is present.

### Debug log

Set `debug` to true. The plugin appends one JSON line per request to `~/.local/state/opencode/opencode-nano.log`. It also appends one startup line with the resolved config.

If that home path cannot be written, the same line goes to `opencode-nano.log` in the system temp directory.

A setup failure and a request failure are appended to the same log for either value of `debug`.

## Develop

From this repository, install dependencies, then check and build.

```sh
bun install
bun run typecheck
bun test
bun run build
```
