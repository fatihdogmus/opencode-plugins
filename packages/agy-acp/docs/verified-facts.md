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
  the threshold: `configOptions` are only `model`, `thought_level` and `mode`. The plugin declares no
  context window (`0`): see the usage notes under "OpenCode" below.
- `compact` is in `available_commands_update`. A prompt that is the single text block `/compact` runs agy's compaction:
  one model call, stop reason `end_turn`, no message chunks, and one `usage_update` whose `used` is the compaction
  call's own total (10,589 in the probe, larger than the turn before). It does not reflect the shrunken context; the
  real occupancy after a compaction shows only in the next normal turn's `usage_update`.
- Memory survives `/compact`: a code word from before it was recalled after it.
- `/compact` belongs between turns: sent during a turn, it would end the running turn.

### Steering and `run_command` (raw ACP probe, 2026-12-16, agy 1.5.32)

- agy steers natively. A second `session/prompt` for a session whose turn is running does not fail and does not cancel.
  The first request is answered at once with `{ stopReason: "end_turn", usage: <usage so far> }`; the turn keeps running
  (tool calls in flight continue and `session/update` notifications keep flowing); the model sees the new prompt at its
  next model invocation; and the second request is answered when the turn ends, with the usage of the rest. With no turn
  running, the same `session/prompt` simply starts a new turn.
- `run_command` sends a `tool_call` (`in_progress`) when the tool starts, then `tool_call_update` `pending` and
  `in_progress` around the permission request, and one `tool_call_update` `completed` with
  `rawOutput: { output, exit_code }` when it finishes (also for a non-zero exit code). There is no partial output in
  between, so a running command has no live output.

### Startup, failures and late work (2026-12-24, agy 1.6.4, macOS)

- `initialize` with `protocolVersion: 2` is answered with `protocolVersion: 1`. `authenticate` with `oauth-personal`
  returns in about 1.3 s with a saved sign-in. Without one it was not tried; the plugin gives up after 90 s.
- A failed turn can look successful: with the model backend unreachable (`--cloud_code_endpoint` pointed at a local
  server answering 429) and the model not sent again, agy sent one message chunk (`⚠ failed to construct executor: plan
  model not specified…`) and `stopReason: "end_turn"` without `usage`. In the same setup `session/set_config_option`
  `model` fails with `Unknown model ID`, so sending the model before each turn shows that failure first. A quota that
  runs out during a turn was not reproduced; its patterns come from T3 Code.
- Session databases: `~/.gemini/antigravity-cli/conversations/<ACP session ID>.db` (SQLite, WAL), table `steps` (`idx`,
  `step_type`, `status`, `step_payload`, `step_format`, …). `step_type` 14 is user input, 15 a model reply, 17 an error;
  `status` 3 is done. The failed turn above ended on a step 17 with the error in its payload; successful turns end on a
  step 15 without a tool call.
- `run_command` with `exit 3` arrives as `status: "completed"`, `rawOutput: { output, exit_code: 3 }`.
- A background command (12 s) and a `schedule` timer (15 s) kept their tool call `in_progress` and the `session/prompt`
  open until agy had sent the reply to them. A reply with no prompt open, which T3 Code handles, was not seen.
- With `fs.readTextFile: true` offered, agy still read files with its own `read_file`; no `fs/read_text_file` arrived.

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
- Messages sent to a running session (2026-12-16, OpenCode 2.5.1): a message sent to a running session, such as the
  `subagent` tool's follow-up to a running child, is admitted to the session inbox with delivery `steer`. The agent loop
  promotes steer prompts only at a step boundary, after the current model call's stream has finished; nothing aborts a
  streaming model call. If a model call finishes with unified finish reason `stop` (and no client-side tool calls) while
  a steer prompt is pending, the loop promotes it and makes another model call whose messages end with `[..., the
  assistant message of the call that just finished, the new user message]`. If nothing is pending, the session goes idle
  (a subagent child then reports its last assistant message to its parent).
- Finish reasons and tool results (2026-12-16, OpenCode 2.5.1): unified finish reason `other` is treated as an invalid
  provider output failure, a stream without a `finish` part is a failure, and a provider-executed `tool-call` without a
  `tool-result` at the end of the stream fails as "Provider did not return a tool result". OpenCode passes no abort
  signal to `doStream`: an interrupt reaches the plugin as the stream's `cancel()`.
- Tool result text (2026-12-25, OpenCode 2.6.6, bundled code, source and stored sessions): a successful AI SDK
  `tool-result` is labelled `json`, and since anomalyco/opencode#70408 such a result is stored as `JSON.stringify(result)`,
  so a plain string shows with quotes and `\n` escapes. A result that already has the shape `{ type: "text", value }` is
  used as is, also when `isError` is set, so a failure must stay a plain string to be stored as an error.
- Inbox events (2026-12-16, OpenCode 2.5.1): `ctx.event.subscribe({ types, signal })` carries every location's events,
  including `session.inbox.enqueued` (`data: { sessionID, inboxID, item: { type: "user" | "synthetic" | "compaction" |
  "move", payload, delivery: "steer" | "queue" } }`) at admission, `session.inbox.delivered` (`data: { sessionID,
  inboxID }`) at promotion, `session.inbox.cancelled` (same data) and `session.inbox.delivery.changed` (`data: {
  sessionID, inboxID, delivery }`). An execution spans all the model calls of a run and has its own events,
  `session.execution.started|succeeded|failed|interrupted`, with `data: { sessionID }` (`interrupted` also has
  `reason`); the plugin treats `succeeded`, `failed` and `interrupted` as "no further model call will take over a turn
  that was handed over".

## End to end (this plugin, built, loaded from a project `.opencode/opencode.jsonc`, `opencode run --standalone`)

- `agy/gemini-4-neon#low` answered a one-turn prompt; the session ran in the project directory on `thought_level` `low`.
- A primary agent on another provider delegated to a subagent on `agy/gemini-4-neon#low`. The child got its role prompt
  through `systemPrompt.append` (its reply started with the required marker), and got the granted outside directory as
  an `additionalDirectories` root. It read a file there and appended to it after OpenCode allowed the
  `external_directory` and `edit` checks. Its reply reached the parent.
- An OpenCode `edit` deny rule (`blocked/*`) turned agy's `write_file` request into agy's `deny` option, and no file was
  written.
- After each run, `pgrep -af '^\S*agy acp'` found no process.
- Steering (2026-12-16, agy 1.5.32, OpenCode 2.5.1; a private `opencode serve` with its own config and data
  directories, the built plugin loaded by directory path, one session on `agy/gemini-4-neon#low`): the turn ran
  `sleep 12` three times. A message sent through `POST /api/session/<id>/prompt` 4.5 s into the first command stayed in
  the session inbox as `steer` until that command finished 7.6 s later. The step then ended with finish `stop` (raw
  `handover`), OpenCode delivered the message in the same instant and started the next step 2 to 3 s later, and the
  same agy session (one `session/new`, no `session/cancel`) ran the second and third command in the next message and
  ended with the word the message asked for. The first message reported no tokens; the second reported the turn's
  usage.
- Before this change (plugin 1.1.0, same versions): a follow-up sent to a running subagent 20 s into a turn of two
  `sleep 20` commands stayed in the inbox for 39 s, until the whole agy turn had ended without it, and was answered by
  a second agy turn.
- Shell registry (same run): while agy's `sleep 12` ran, `GET /api/shell` listed no shell and no `shell.created` or
  `shell.exited` event was published; the command existed only as a `shell` tool part (`executed: true`, state
  `running`, then `completed`, no metadata).
- Restart after a stop (2026-12-24, agy 1.6.4, OpenCode 2.6.7, private `opencode serve`, `agy/gemini-4-neon#low`): a turn
  that ran `sleep 47` was interrupted through `POST /api/session/<id>/interrupt`. OpenCode cancels the message stream only
  when the next part arrives: relying on that, agy was cancelled 35 s later, when the command had finished. The
  `session.execution.interrupted` event arrives at once: with it the turn ended 25 ms after the interrupt, no `sleep 47`
  process was left, and the next message resumed the same ACP session in a new process and recalled a word from before.
- Late replies (same versions, the fake agy in the real OpenCode): a synthetic message with `resume: false` stays in the
  inbox unseen and starts a model call of its own after the next turn. Queued without it, it starts a model call at
  once, and the plugin answers that call with agy's text.
- agy's own subagents (same versions): agy asked OpenCode for permission for the child's command, the conversation showed
  only the `agy_invoke_subagent` call, and the parent's reply had the child's result.
- `node:sqlite` works in OpenCode's runtime: `turn.end` in the log file had `verified: true` for successful turns.

### Neon as main session, orchestrator and worker (2026-12-29, agy 1.6.5, OpenCode 2.6.7, `agy/gemini-4-neon#low`)

- OpenCode counts a message as visible output only with a tool part or a text that is not blank. After a message with
  reasoning alone it adds the synthetic prompt "Your previous response had no visible output…" and does not deliver a
  waiting steer message: with plugin 1.1.2, a message sent 2 s into a turn was delivered only after the whole turn.
- With plugin 1.1.2, a message sent 1 s after the first prompt of a session, while agy was starting, waited 26 s for the
  turn's end. With the watch covering earlier messages it was delivered after the first command, at 13.6 s.
- agy passes its environment on to `run_command`. `initialize` advertises `mcpCapabilities: { http: true }` (see below).
- `POST /api/session` with `parentID` makes a child like the `subagent` tool's: its result reaches the parent as a
  `<background-result>` message. A main session, an orchestrator and a worker, all on Neon, ran a whole delegation this
  way, with a question to the main session and a follow-up to the worker.
- `run_command` waits about 10 s for a command and then leaves it in the background; its tool call stays `in_progress`.
- `write_file` with `Append: true` adds to the file; `Overwrite: true` replaces it.

### OpenCode's tools in agy (2026-12-29, agy 1.6.5, OpenCode 2.7.0, `agy/gemini-4-neon#low`)

- An HTTP MCP server in `mcpServers` of `session/new` or `session/resume` (`{ type: "http", name, url, headers }`) is
  connected before the session's first turn, and its headers are sent with every request. agy first sends
  `server/discover`, which may fail with "Method not found", then `initialize` and `tools/list`.
- A call arrives as the agy tool `call_mcp_tool` (`rawInput: { ServerName, ToolName, Arguments }`, kind `execute`) with a
  permission request. Before the first call the model reads the tool's schema with `read_file` from
  `~/.gemini/antigravity-cli/mcp/<server>/<tool>.json`.
- That folder is shared by all sessions that use the server name, stays after agy exits, and is rewritten when a session
  starts: a session without `subagent` deleted the `subagent.json` of the others.
- agy gives up on a call after exactly 3 minutes (`timed out after 3m0s: context deadline exceeded`) and sends
  `notifications/cancelled`. Neither a response stream with comments nor `notifications/progress` extends that.
- OpenCode offers the model of an `aisdk:` provider its normal tools in `doStream`'s `tools` (`execute` included, although
  `ctx.tool.list()` does not have it). A `tool-call` part without `providerExecuted` and finish reason `tool-calls` make
  OpenCode run the tool; the next request ends with a `tool` message that has the result.
- The instruction entries about these tools have the keys `core/codemode`, `core/mcp-guidance` and `core/skill-guidance`.
- After a plugin reload OpenCode goes on calling the language model it cached from the disposed instance: with plugin
  1.2.0 every later turn failed with "agy-acp is shutting down" until OpenCode was restarted. The model now passes its
  calls to the instance that replaced it (`src/instances.ts`), checked with a reload between two turns of a session.
- A `sleep 14` command that agy had left in the background when it called `execute` showed as "Still running" in the
  message that ended with the call, and with its output, as the same `shell` call, in the next one.
- End to end on a private server: a Code Mode call reached OpenCode's API. A main session asked a question, got the
  answer after 206 s in the same conversation, and delegated to an orchestrator, which delegated to a worker; each
  result came back as `<background-result>`, also from two subagents at once and after a follow-up. The worker, whose
  rules deny `subagent`, was not offered it. A question that was interrupted ended the agy turn; the next message resumed
  the conversation in a new process, which called `execute` and `skill`.
