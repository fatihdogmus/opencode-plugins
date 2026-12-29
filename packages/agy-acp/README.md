# OpenCode agy-acp

Use Google's Antigravity CLI (`agy`) as an OpenCode V2 model provider. The plugin adds an `agy` provider whose models
run each turn through `agy acp`, the Agent Client Protocol server that ships with the unmodified Antigravity CLI. The
main use is a subagent that runs on Gemini 4 Neon (or any other model agy offers) while your orchestrator runs on a
different provider:

```yaml
model: agy/gemini-4-neon#high
```

agy keeps its own agent loop: it runs its own file, search and shell tools. OpenCode decides every permission agy asks
for, using the rules of the session and agent that made the request. For what only OpenCode can do (subagents, Code Mode,
questions to you, skills), agy calls [OpenCode's own tools](#opencodes-tools-in-agy), so an `agy` model also works as the
main session's model or as an orchestrator.

## Terms of service

This plugin is only an ACP client of the `agy` binary you installed and signed in to yourself. It does not read, copy
or forward agy's credentials, does not call Google endpoints or private APIs, and does not modify agy. Your use of
Antigravity and its models is governed by Google's Antigravity terms and your plan's quotas; check them before you use
agy through OpenCode, especially for automated or high-volume work. The plugin reads agy's local session databases (it
never writes them) to tell failed turns from successful ones. Every turn you send counts against your agy quota.

## Requirements

- OpenCode V2 (tested with 2.7.0).
- The Antigravity CLI on `PATH` as `agy` (tested with 1.6.5), or set the `agyPath` option or `AGY_BIN`.
- agy signed in once: run `agy` in a terminal and sign in with Google, or `agy acp --login`. `agy models` must list
  models.

## Models and variants

`opencode models` lists every model agy offers, as base models with agy's effort levels as variants:

| OpenCode model | Variants | agy model |
| --- | --- | --- |
| `agy/gemini-4-neon` | `low`, `medium`, `high`, `xhigh` | `gemini-4-neon-<variant>` |
| `agy/gemini-4-hydrogen` | `low`, `medium`, `high`, `xhigh` | `gemini-4-hydrogen-<variant>` |
| `agy/gemini-4-carbon` | `low`, `medium`, `high` | `gemini-4-carbon-<variant>` |
| `agy/claude-opus-5-5`, `agy/claude-sonnet-5-5` | `low`, `medium`, `high` | `claude-…-<variant>` |
| `agy/gemini-pro-orchestrator`, `-neon`, `-argon` | none | same ID |

`agy/gemini-4-neon#high` runs `gemini-4-neon-high`. Without a variant a model runs on `high`, or on agy's first level
when it has no `high`. The list comes from `agy models` (refreshed in the background at most once a day and saved in
plugin storage), from each new agy session, and falls back to a built-in copy of agy 1.5.29's list. Usage is reported
in tokens; cost is 0 because agy is a subscription. See [Usage](#usage).

## Usage

Each OpenCode message from an `agy` model is one whole agy turn, and the plugin records agy's own usage for it as it is.
agy runs many model calls inside one turn (one per tool step), each re-reading the conversation, so the usage is the sum
over those calls: uncached input, cache reads, cache writes, and output (thoughts included). A long turn's input is
mostly cache reads and can be many times the context window, for example 17.5M cache reads over 71 calls. The usage of
a `/compact` that `compactAt` runs before a turn is added to that turn.

OpenCode also reads a message's tokens as the context occupancy, for its context meter and for automatic compaction.
The plugin therefore declares no context window (`0`, unknown) for `agy` models: OpenCode does not compact on these
sums, and its context meter shows the last turn's tokens without a percentage. agy's real occupancy is not shown in
OpenCode; agy bounds it itself (see [Compaction](#compaction)).

## Use it as a subagent

Define the subagent like any other, for example `~/.config/opencode/agents/worker-neon.md`:

```markdown
---
description: Implementation worker on Gemini 4 Neon through Antigravity
mode: subagent
model: agy/gemini-4-neon#high
---
You are worker-neon, an implementation worker. Follow the brief exactly, edit only the paths it allows, run the checks
it names, and finish with a short report of what you changed and what you verified.
```

When OpenCode starts the subagent, the plugin creates a new agy session for the child and appends the agent's prompt
and OpenCode's instructions (AGENTS.md and configured instruction files) to agy's system prompt through agy's supported
`_meta.antigravity.systemPrompt.append` channel. agy keeps its own identity prompt; the plugin only adds to it. OpenCode's
own text about a tool (the Code Mode catalog, MCP guidance, the skill list) is included only if agy gets that tool.

### Work outside the session directory

A child session works in its parent's directory, but a brief often says "work only in" a worktree elsewhere. agy treats
paths outside its workspace as external and asks permission even to read them, so the plugin gives each agy session
extra workspace roots (ACP `additionalDirectories`):

- the project's OpenCode worktrees (`worktrees` option, on by default);
- directories granted by `external_directory` allow rules of the agent and session, such as
  `{ "action": "external_directory", "resource": "~/reference/*", "effect": "allow" }`;
- the `additionalDirectories` option.

Only existing directories outside the session directory are added. Writes there still ask OpenCode.

## OpenCode's tools in agy

agy can call these tools of OpenCode, as far as OpenCode offers them to the session's agent:

- `subagent` starts and continues OpenCode subagents, on any model;
- `execute` runs Code Mode: worktrees, sessions, automations, your MCP servers and OpenCode's API;
- `question` asks you something and waits for the answer;
- `skill` loads a skill.

There is nothing to set up. The plugin runs a small MCP server inside OpenCode, on a free port of `127.0.0.1`, and gives
each agy session its address with a secret of its own. The server runs nothing itself: a call ends the current OpenCode
message as a normal tool call, OpenCode runs the tool with the agent's permission rules and shows its usual card, and
the result continues the same agy turn. An agent whose rules deny `subagent` does not get the tool.

agy gives up on an MCP call after 3 minutes. If a tool takes longer, such as a question you answer later, agy is told
shortly before that the call is still running, and gets the result as a message once it is there.

`openCodeTools` changes the list; `[]` turns this off. File, search and shell tools are not worth adding, since agy
has its own.

## How a turn runs

- **One agy session per OpenCode session.** Each OpenCode session gets its own `agy acp` process and ACP session.
  Follow-up turns send only the new user input. An idle process stops after `idleTimeout`, but not while an
  OpenCode tool that agy called still runs; the next turn resumes the same agy conversation with `session/resume`.
  Deleting the OpenCode session stops its process at once.
- **Handoff.** If the agy session is gone (the process died, the resume failed, or OpenCode restarted), the next turn
  starts a new agy session, appends the instructions again, and sends a bounded plain-text transcript of the earlier
  user and assistant messages (`handoffLimit`; no tool calls, tool results or reasoning) before the new message.
- **Proactive compaction.** When the conversation's last known context occupancy (the last `usage_update.used` of a
  normal turn) is at or above `compactAt`, agy's own `/compact` runs as a turn of its own before the user's prompt is
  sent. It shows as a short reasoning block ("Compacting agy's context: 412k tokens ≥ compactAt 400k… done in 3.1s.").
  See [Compaction](#compaction).
- **Streaming.** agy's thoughts stream as reasoning and its message chunks as text. agy's own tool calls appear as
  tool parts (`showTools`): running when agy starts the tool, completed when agy reports its result. Known agy tools
  are shown as OpenCode's own tools, so OpenCode renders its usual cards (`nativeTools`): `read_file`, `view_file` and
  `list_dir` as `read` (with `offset`/`limit` from agy's line range), `edit_file` as `edit` (several replacements in
  one card, the gaps between them elided as `…`), `write_file` as `write`, `run_command` as `shell` (agy's summary as
  the description), `grep_search` as `grep`, `find_by_name` as `glob`, `read_url_content` as `webfetch` and
  `search_web` as `websearch`. Other tools, and calls whose arguments do not map cleanly (such as a `write_file` that
  appends), stay `agy_<tool>` with agy's own arguments. agy still runs every one of them; OpenCode only shows them. Results are plain text: agy's
  `{"output": "…"}` wrapping is removed and line endings are normalized. In a `shell` card, agy's header (`Command
  exited with code 0.` and the duration of long commands) is removed too. A command with a non-zero exit code shows as
  failed and keeps the header. Tool calls of agy's own subagents are not shown; the call that launched them is.
- **Session ID.** agy's commands have the OpenCode session's ID in `OPENCODE_SESSION_ID`, as in OpenCode's own shell, so
  scripts that call OpenCode's API for the current session work.
- **Startup.** The plugin introduces itself to agy as `opencode-agy-acp`, selects the `authMethod` sign-in, and sends the
  chosen model before every turn, because agy can name a model as current that it has not loaded.
- **Permissions.** agy's `session/request_permission` is checked with `ctx.permission.assert` for the calling session and
  its agent, so a subagent's own rules apply. Commands are checked as `shell` (the command), edits, deletes and moves as
  `edit` (the path, relative inside the session directory), reads as `read`, searches as `grep`, fetches as `webfetch`,
  and anything else as `agy` (the tool name). A path outside the session directory and the project's worktrees is
  checked against `external_directory` first. Allowed requests get agy's allow-once option; denied or rejected ones
  get its reject option. The plugin never answers "always", and never starts agy with
  `--dangerously-skip-permissions`. If agy asks the plugin to read a file for it (`fs/read_text_file`), the same `read`
  and `external_directory` rules decide.
- **Messages sent during a turn.** A message sent to a session whose agy turn is running (a follow-up to a running
  subagent, or a steering message typed in the session) reaches agy during the turn instead of after it, also when it was
  sent while agy was starting. Once the message has waited a moment, the plugin ends the current OpenCode message at the
  next point where it has visible output (a text or a tool call), agy is not writing a text and no agy tool call is in
  flight. OpenCode then delivers the message and starts the next one, which continues the same agy turn: agy is not
  cancelled and reads the message at its next model call. A message that arrives while agy writes its final text is
  delivered after it, so a report is never cut in two. A message sent as `queue` still waits for the turn's end. The
  message that was ended early reports no usage, and the one that continues the turn reports the usage of both. If the
  session stops or is interrupted before OpenCode continues the turn, the agy turn is cancelled at once; 60 seconds
  without a continuation is the backstop.
- **Failed turns.** agy reports some failures (an exhausted quota, a network problem, a model it could not load) as an
  ordinary message and a normal end of the turn. After each turn the plugin therefore looks at the last step in agy's
  session database (`~/.gemini/antigravity-cli/conversations`, opened read-only) and reports such a turn as an error,
  with the reason and, for a quota, the reset time when agy recorded it. When the error is in agy's saved conversation
  itself, the next message starts a new agy session with the handoff. If the database cannot be read, agy's answer stands.
- **Silent turns.** A turn in which agy sends nothing for `inactivityTimeout` (15 minutes) is stopped with an error, unless
  a tool call, a background command or a permission question is still open. If agy's database shows a complete reply,
  the turn ends normally instead. agy gets 90 seconds for each startup request.
- **Late replies.** Text agy sends when no turn is running appears as a message of its own in the session, without an agy
  turn; a subagent's parent gets it like any other result. So does the text of a turn that agy finished after its message
  had ended early, if no other message continues it (after an interrupt, only the next message shows it).
- **Cancellation.** Interrupting a turn in OpenCode sends ACP `session/cancel`. Once agy has ended the turn, or after 10
  seconds, its process is stopped, together with commands it left running; the next message resumes the conversation in
  a new process. Unloading the plugin stops every process: stdin is closed, then SIGTERM, then SIGKILL,
  sent to agy's whole process group.
- **No hidden agy turns.** Session titles are the first line of the first user message. OpenCode's compaction records a
  plain-text transcript checkpoint without calling agy (see [Compaction](#compaction)). Background generation requests
  and non-streaming calls are refused with an error, and OpenCode's automatic retries are off for `agy` models, because
  a retry would send the turn to agy again after agy may already have run tools.

## Compaction

agy keeps the conversation in its own session, so agy's context is what grows and what each turn is billed for.

- **agy compacts on its own at about 512K tokens.** `agy acp` compacts near 512,000 tokens, although it reports a
  1,048,576-token window, and ignores `AGY_CLI_AUTO_COMPACT_OVERRIDE`
  ([antigravity-cli#1812](https://github.com/google-antigravity/antigravity-cli/issues/1812), reproduced through
  1.5.28; the 1.5.29 changelog does not mention a fix). `compactAt` must stay below 512,000.
- **`compactAt` compacts earlier, between turns.** Long conversations, such as a worker's follow-up rounds, would
  otherwise sit just below that ceiling and send a huge context with every turn. When the last normal turn reported an
  occupancy at or above `compactAt` (default 400K), the next turn first sends agy's own `/compact`, then the prompt.
  agy keeps its memory of the conversation across the compaction. The `/compact` call's usage is added to the turn's
  usage, but its `usage_update` is not taken as the occupancy, which stays unknown until the next normal turn reports it. A new agy
  session starts with an unknown occupancy; a session resumed after an idle stop keeps the last known one, since agy
  keeps its context. If `/compact` fails, the user's turn runs anyway. Interrupting during the compaction cancels it and
  ends the turn without sending the prompt. `compactAt: 0` turns this off.
- **It cannot act inside one long turn.** `/compact` only runs between turns; within a single turn with many tool calls,
  agy's own 512K compaction is the only one.
- **OpenCode's `/compact` stays local.** OpenCode's compaction records a plain-text transcript checkpoint in OpenCode and
  does not call agy, so it does not shrink agy's context. OpenCode never compacts `agy` sessions automatically, since
  they declare no context window (see [Usage](#usage)); a manual `/compact` still works.

## Options

Pass options with the object form of the plugin entry:

```jsonc
{
  "plugins": [{ "package": "@fatihdogmus/opencode-agy-acp", "options": { "idleTimeout": 300000 } }]
}
```

| Option | Default | Purpose |
| --- | --- | --- |
| `agyPath` | `AGY_BIN`, else `agy` | The agy executable. |
| `args` | `[]` | Extra flags for `agy acp`, such as `["--sandbox"]`. `--dangerously-skip-permissions` and `--login` are rejected. |
| `idleTimeout` | `600000` | Milliseconds before an idle agy process stops; `0` keeps processes until the session or plugin goes away. |
| `worktrees` | `true` | Add the project's OpenCode worktrees as agy workspace roots. |
| `additionalDirectories` | `[]` | More workspace roots for every agy session. A relative path starts at the session's directory. |
| `handoffLimit` | `24000` | Longest handoff transcript, in characters. |
| `appendLimit` | `120000` | Longest text appended to agy's system prompt, in characters. OpenCode's text about its tools comes last and is cut first. |
| `openCodeTools` | `["subagent", "execute", "question", "skill"]` | The OpenCode tools agy can call; `[]` for none. See [OpenCode's tools in agy](#opencodes-tools-in-agy). |
| `showTools` | `true` | Show agy's tool calls as tool parts. |
| `nativeTools` | `true` | Show known agy tools as OpenCode's own tools (`read`, `edit`, `shell`, …); `false` keeps `agy_<tool>` with agy's arguments. |
| `compactAt` | `400000` | Context occupancy in tokens at which agy's `/compact` runs before the next turn: a number or a string such as `"400K"` or `"0.4M"`, below 512,000. `0` turns it off. |
| `inactivityTimeout` | `900000` | Milliseconds without a sign of life from agy after which a turn is stopped; `0` turns it off. |
| `authMethod` | `"oauth-personal"` | The agy sign-in method to select at startup, such as `"gemini-api-key"`; `false` leaves the choice to agy. |
| `logFile` | unset | Append session starts, compactions, permission decisions, interrupts and turn ends to this file as JSON lines. |

agy is started as `agy acp --disable-telemetry`.

## Limitations

- The message that ends with a call of an OpenCode tool reports no usage; the one that ends the turn reports it. An agy
  command that is still running at that point shows as "Still running", and again with its result in a later message.
- An agy session keeps the tool list and the text about the tools it started with: a change of the agent's rules or of
  the skills reaches it with the next new agy session. Calls to a tool the agent has lost are refused at once.
- agy moves a command to the background after about 10 seconds and may write its reply before the command has finished,
  then again after it. Both are in the same message.
- Reads inside agy's workspace roots do not ask for permission, so OpenCode `read` rules apply only to reads agy asks
  about (outside its roots). The same holds for anything agy's own settings allow without asking.
- Attachments other than text and images are not forwarded.
- OpenCode's compaction does not compact agy's session; `compactAt` and agy's own 512K compaction do (see
  [Compaction](#compaction)).
- agy runs its own commands, so they are not in OpenCode's shell registry. A running agy command shows as a running
  `shell` card in the transcript but not in the session's Shell tab or shell count, cannot be moved to the background or
  stopped from there, and has no live output (agy reports a command's output only when it finishes).
- The agy session ID is kept in memory: after OpenCode restarts, a conversation continues through the handoff rather
  than `session/resume`.

## For agents

Follow these steps when a user asks you to install this plugin.

1. **Check agy.** `agy --version` must work, and `agy models` must list models. If agy is missing, ask the user to install
   the Antigravity CLI. If `agy models` fails or lists nothing, ask the user to run `agy` (or `agy acp --login`) in a
   terminal and sign in; don't start the sign-in yourself, and never read or copy agy's credentials. If the user signs
   in to agy with something other than a Google account, set the `authMethod` option (see [Options](#options)).
2. **Point out the terms.** Tell the user that turns run on their own Antigravity account under Google's Antigravity
   terms and count against its quota (see [Terms of service](#terms-of-service)).
3. **Install it** with OpenCode's plugin command; don't run `npm install` yourself:

   ```sh
   opencode plugin add @fatihdogmus/opencode-agy-acp
   ```

4. **Verify** that `opencode plugin list` has a row with the ID `agy-acp`, and that `opencode models` lists `agy/`
   models such as `agy/gemini-4-neon`. Config changes reload on their own; don't restart OpenCode or its service.
5. **Add a subagent only if asked.** The `worker-neon` definition in [Use it as a subagent](#use-it-as-a-subagent) is
   the pattern. Don't change the user's default model or other agents.
6. **Don't change** the user's permission rules to make agy work, and never add `--dangerously-skip-permissions` to
   `args`.

To remove it: `opencode plugin remove @fatihdogmus/opencode-agy-acp`.

## Development

This package lives in the [opencode-plugins](https://github.com/fatihdogmus/opencode-plugins) monorepo. From the
repository root:

```sh
pnpm install
pnpm --filter @fatihdogmus/opencode-agy-acp check
pnpm package agy-acp
```

The tests run against `test/fixtures/fake-agy.mjs`, a stand-in for `agy acp`, so they spend no quota.
[`docs/verified-facts.md`](docs/verified-facts.md) lists what was checked against the real agy and OpenCode.

## Credits

The design draws on the documented findings and structure of
[JoseGalRe/opencode-plugin-antigravity-acp](https://github.com/JoseGalRe/opencode-plugin-antigravity-acp) (MIT), notably
the `aisdk:` provider route, the AI SDK usage mapping, and keeping titles, compactions and retries away from agy. The
subagent instruction delivery follows the approach of
[bukanpeneliti/opencode-agy-client](https://github.com/bukanpeneliti/opencode-agy-client) (MIT), and process teardown
the pattern in [alvinunreal/oh-my-opencode-slim](https://github.com/alvinunreal/oh-my-opencode-slim)'s `acp-run` (MIT).
The code here is written for this package, except `src/turn-outcome.ts`: its approach and error patterns are adapted from
[T3 Code](https://github.com/pingdotgg/t3code)'s Antigravity adapter (MIT, Copyright (c) 2026 T3 Tools Inc.), which also
inspired the restart after a stop, the inactivity check, the late replies and the startup sequence.

## License

[MIT](LICENSE) © Muhammed Fatih Doğmuş.
