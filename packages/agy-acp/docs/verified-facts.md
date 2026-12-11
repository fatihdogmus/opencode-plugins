# Verified facts

What this plugin relies on, checked against the real binaries on 2026-12-11 with `agy` 1.5.29 and OpenCode 2.5.1
(Linux). Recheck after upgrading either. Probes used `gemini-4-neon` at `low`.

## `agy acp`

- `initialize` (protocol 1) answers `agentInfo.name` `Antigravity ACP Server` 1.5.29 with `sessionCapabilities`
  `resume`, `close`, `load`, `list`, `additionalDirectories`, `fork`, and `_meta.antigravity.systemPrompt.append: true`.
  `authMethods`: `oauth-personal`, `gemini-api-key`, `agent-platform`. With a signed-in agy, no `authenticate` call is
  needed.
- `session/new` returns `models.availableModels` (full IDs such as `gemini-4-neon-low`) and `configOptions` `model`
  (base IDs: `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, three `gemini-pro-orchestrator*`,
  `claude-opus-5-5`, `claude-sonnet-5-5`), `thought_level` (`low`, `medium`, `high`, `xhigh`; starts at `high`) and
  `mode` (`default`, `accept-edits`, `plan`). `session/set_config_option` `model` then `thought_level` selects
  `gemini-4-neon` + `low`, and the response echoes the new `currentValue`s.
- `agy models` prints the same full IDs as `<id>\t<name>` lines after a `Fetching available models...` line, in about 2 s,
  without opening a conversation. Gemini 4 Neon and Hydrogen have `low`/`medium`/`high`/`xhigh`, Carbon and both Claude
  models `low`/`medium`/`high`, the orchestrators no effort suffix.
- `session/new` `_meta.antigravity.systemPrompt.append` reaches the model: an append that demanded a marker made the
  reply start with it.
- Workspace roots: `cwd` plus `additionalDirectories`. With the second directory in `additionalDirectories`, agy read a
  file there with no permission request and asked only for the write. Without it, agy asked permission for the read too
  (`kind: read`) and for the write. Writes inside the workspace also ask in the `default` mode.
- `session/request_permission` offers `[{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind:
  "reject_once" }]`; `toolCall` carries `name` (`read_file`, `write_file`, `edit_file`), `kind` (`read`, `edit`),
  `title`, `rawInput` (`Path`, `Content`), and `locations[].path` (absolute). Selecting `deny` makes the tool fail with
  `user denied permission for write_file(<path>)`, and the turn ends.
- `session/prompt` answers `{ stopReason: "end_turn", usage: { inputTokens, outputTokens, cachedReadTokens,
  cachedWriteTokens, thoughtTokens, totalTokens } }`; `usage_update` notifications carry `used` and `size` (1,048,576).
  Thoughts arrive as `agent_thought_chunk`, the reply as `agent_message_chunk`, tools as `tool_call` /
  `tool_call_update`.
- Closing stdin ends `agy acp` with exit code 0.

### Context window and compaction (raw ACP probe, agy 1.5.29)

- `agy acp` compacts on its own at about 512,000 tokens, although `usage_update.size` still reports 1,048,576. It ignores
  `AGY_CLI_AUTO_COMPACT_OVERRIDE` (open bug
  [google-antigravity/antigravity-cli#1812](https://github.com/google-antigravity/antigravity-cli/issues/1812),
  reproduced through 1.5.28 with binary analysis; the 1.5.29 changelog does not mention it). No ACP config option sets
  the threshold: `configOptions` are only `model`, `thought_level` and `mode`. The plugin declares 512,000 as the
  context window.
- `compact` is in `available_commands_update`. A prompt that is the single text block `/compact` runs agy's compaction:
  one model call, stop reason `end_turn`, no message chunks, and one `usage_update` whose `used` is the compaction
  call's own total (10,589 in the probe, larger than the turn before). It does not reflect the shrunken context; the
  real occupancy after a compaction shows only in the next normal turn's `usage_update`.
- Memory survives `/compact`: a code word from before it was recalled after it.
- `/compact` belongs between turns: sent during a turn, it would end the running turn.

## OpenCode

- A provider whose `package` starts with `aisdk:` is served by the `aisdk` `sdk`/`language` hooks of a plugin, and its
  models are listed by `opencode models` (as `agy/<model>`). Agent definitions resolve `agy/gemini-4-neon#low` to
  `{ id: "gemini-4-neon", providerID: "agy", variant: "low" }`.
- A subagent child session on such a model works: the parent's `subagent` tool starts the child, the child's requests
  reach the plugin with `parentID` set, and the child's result returns to the parent.
- The `context` hook's `system[0]` is the agent's own prompt for a custom agent; AGENTS.md arrives in an instruction
  entry with key `core/instructions` (other `core/*` keys describe OpenCode's tools and environment). `ctx.agent.get`
  returns the agent's `system` and its resolved `permissions` (project rules included).
- `model.request` hook headers reach `doStream`; `event.kind` is `title` for title requests even when the `title` hook
  set a result, so only `generate` is refused there.
- The child session's directory is its parent's location; `ctx.worktree.list({ projectID })` lists the project's
  OpenCode worktrees (absolute paths outside the checkout).
- Usage (OpenCode 2.5.1, read from its bundled code): an AI SDK provider's finish usage is stored on the message as is
  (`inputTokens.noCache` → input, `cacheRead`/`cacheWrite` → cache, `outputTokens.text`/`reasoning`); it carries no
  separate context count. The context meter and automatic compaction both take the last message's input + cache +
  output + reasoning as the occupancy. Compaction's threshold comes from `limit.context`/`limit.input`; with both `0`
  it is infinite, so automatic compaction never runs, and the meter shows no percentage. The `compaction` hook can set
  the summary but cannot skip a compaction.
- With the earlier 512,000 window, an automatic compaction that OpenCode ran when a new user message arrived folded
  that message into the compacted part, and the request after it held only the checkpoint; the plugin refused it as
  having no new input (seen 2026-12-11).

## End to end (this plugin, built, loaded from a project `.opencode/opencode.jsonc`, `opencode run --standalone`)

- `agy/gemini-4-neon#low` answered a one-turn prompt; the session ran in the project directory on `thought_level` `low`.
- A primary agent on another provider delegated to a subagent on `agy/gemini-4-neon#low`. The child got its role prompt
  through `systemPrompt.append` (its reply started with the required marker), and got the granted outside directory as
  an `additionalDirectories` root. It read a file there and appended to it after OpenCode allowed the
  `external_directory` and `edit` checks. Its reply reached the parent.
- An OpenCode `edit` deny rule (`blocked/*`) turned agy's `write_file` request into agy's `deny` option, and no file was
  written.
- After each run, `pgrep -af '^\S*agy acp'` found no process.
