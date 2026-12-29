// A stand-in for `agy acp`: stdio JSON-RPC with the shapes agy 1.5.29 uses. Every message it receives is appended to
// FAKE_AGY_LOG as a JSON line, so tests can assert what the client sent. Prompts steer it:
//   PERMISSION <kind> <target>  asks session/request_permission for a tool of that kind, then reports the answer
//   SLOW                        streams one chunk and waits for session/cancel, then ends `cancelled`
//   HANG                        streams one chunk and never ends (ignores session/cancel)
//   CRASH                       exits in the middle of the turn
//   /compact                    (alone) compacts: a large usage_update (FAKE_AGY_COMPACT_USED, default 600000), no text
//   STEPS <step> <step> ...     a multi-step turn the test can pace; steps run in order, separated by spaces:
//                                 text:<word>   an agent_message_chunk
//                                 think:<word>  an agent_thought_chunk
//                                 used:<n>      a usage_update with that context occupancy
//                                 tool:<id>     a run_command tool_call (in_progress) with that toolCallId
//                                 done:<id>     its tool_call_update: completed, rawOutput { output, exit_code: 0 }
//                                 exit3:<id>    the same with exit_code 3
//                                 call:<tool>=<json>  calls a tool of the session's first MCP server, without waiting
//                                 results       waits for the open calls and streams each result as `[<text>]` (`[!<text>]`
//                                               for an error), in call order
//                                 wait:<name>   waits until the file $FAKE_AGY_GATES/<name> exists (a cancel ends the turn)
//                                 sleep:<ms>    waits that long
//                               and logs {event: "step", step} after each step and {event: "turn-end"} when the turn ends
//                               then it adds a chunk `steered: <texts>` (`no steering` if none arrived) and ends `end_turn`
//                               with usage (inputTokens 100, outputTokens 20) under the turn's current request ID.
// A session/prompt that arrives while a STEPS turn of that session runs steers it, like agy 1.5.32: the running request is
// answered at once with `end_turn` and the usage so far (inputTokens 40, outputTokens 4), the new request's last line is
// recorded as steering text, and the turn goes on under the new request ID. FAKE_AGY_STEER=silent never answers the
// running request. With no turn running the prompt simply starts one. FAKE_AGY_CANCEL_DELAY=<ms> delays the `cancelled`
// answer of a cancelled STEPS turn (the turn stops being steerable at once).
//   FAIL <error>                like agy when the model call fails: a warning chunk, `end_turn`, and an error step with that
//                               text in the session database (in FAKE_AGY_DB; without it no database is written)
//   SILENT                      streams one chunk, then sends nothing until session/cancel; `SILENT DONE` first records a
//                               finished reply in the session database
//   LATE <text>                 ends the turn with `ended`, then streams the text 100 ms later with no prompt open
//   READ <path>                 asks fs/read_text_file for the file and reports the content or the error
// Anything else is echoed back as `echo: <text>` after a thought chunk; `USED=<n>` in it sets the turn's
// usage_update.used (default 120), and `NOUSAGE` in it sends no usage_update at all.
// Env: FAKE_AGY_RESUME=fail rejects session/resume; FAKE_AGY_IGNORE_EOF=1 keeps running after stdin closes;
// FAKE_AGY_IGNORE_TERM=1 ignores SIGTERM; FAKE_AGY_CHILD=1 starts a grandchild process and logs its pid;
// FAKE_AGY_HANG=<method> never answers that request; FAKE_AGY_AUTHENTICATE=fail fails authenticate;
// FAKE_AGY_MCP=off does not advertise HTTP MCP servers;
// FAKE_AGY_AUTH=fail fails session/new with agy's auth error; FAKE_AGY_COMPACT=error|refuse|slow makes /compact fail
// with an RPC error, end with `refusal`, or wait for session/cancel.
import { spawn } from "node:child_process"
import { appendFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"

const LOG = process.env.FAKE_AGY_LOG
const record = (entry) => {
    if (LOG) appendFileSync(LOG, `${JSON.stringify({ pid: process.pid, ...entry })}\n`)
}
record({ event: "start", argv: process.argv.slice(2), cwd: process.cwd(), opencodeSession: process.env.OPENCODE_SESSION_ID })

if (process.env.FAKE_AGY_IGNORE_TERM === "1") process.on("SIGTERM", () => record({ event: "sigterm-ignored" }))
if (process.env.FAKE_AGY_IGNORE_EOF === "1") setInterval(() => {}, 1000)
if (process.env.FAKE_AGY_CHILD === "1") {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
    record({ event: "grandchild", childPid: child.pid })
}

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
const update = (sessionId, value) => send({ method: "session/update", params: { sessionId, update: value } })

let nextOwnId = 1000
const waiting = new Map()
const ask = (method, params) =>
    new Promise((resolve) => {
        const id = nextOwnId++
        waiting.set(id, resolve)
        send({ id, method, params })
    })

/** Appends a step to the session database, in the columns the plugin reads. */
function recordStep(sessionId, type, payload) {
    if (!process.env.FAKE_AGY_DB) return
    const database = new DatabaseSync(join(process.env.FAKE_AGY_DB, `${sessionId}.db`))
    database.exec("PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, step_format INTEGER)")
    database.prepare("INSERT INTO steps (step_type, status, step_payload, step_format) VALUES (?, 3, ?, 0)").run(type, payload)
    database.close()
}

const MODELS = [
    ["gemini-4-neon-high", "Gemini 4 Neon (High)"],
    ["gemini-4-neon-low", "Gemini 4 Neon (Low)"],
    ["gemini-4-carbon-medium", "Gemini 4 Carbon (Medium)"],
    ["gemini-4-carbon-low", "Gemini 4 Carbon (Low)"],
    ["gemini-pro-orchestrator", "Orchestrator (Carbon)"],
    ["claude-opus-5-5-high", "Claude Opus 5.5 (High)"],
]
const state = new Map()
let sessions = 0
const configOptions = (sessionId) => {
    const config = state.get(sessionId)
    return [
        {
            id: "model",
            type: "select",
            currentValue: config.model,
            options: [
                { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
                { value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
                { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
            ],
        },
        {
            id: "thought_level",
            type: "select",
            currentValue: config.thought_level,
            options: ["low", "medium", "high", "xhigh"].map((value) => ({ value, name: value })),
        },
    ]
}
const cancelled = new Set()
const cancelWaiters = new Map()
/** The STEPS turns that are running, by session: the current request ID and the steering texts received. */
const steerable = new Map()

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** The MCP servers of `session/new` or `session/resume`, by session. */
const mcpServers = new Map()
let mcpCalls = 0

/** Calls an MCP tool as agy does: the permission request and tool_call updates around a `tools/call` over HTTP. */
async function callTool(sessionId, name, args) {
    const server = mcpServers.get(sessionId)[0]
    const id = ++mcpCalls
    const call = {
        toolCallId: `mcp-${id}`,
        name: "call_mcp_tool",
        title: `MCP Tool ${name}`,
        kind: "execute",
        rawInput: { Arguments: args, ServerName: server.name, ToolName: name },
    }
    update(sessionId, { sessionUpdate: "tool_call", ...call, status: "in_progress" })
    const answer = await ask("session/request_permission", {
        sessionId,
        toolCall: { ...call, status: "pending" },
        options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
    })
    if (answer.outcome?.optionId !== "allow") return "!not permitted"
    const response = await fetch(server.url, {
        method: "POST",
        headers: { "content-type": "application/json", ...Object.fromEntries(server.headers.map((header) => [header.name, header.value])) },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
    })
    const data = (await response.text()).split("\n").find((line) => line.startsWith("data: "))
    const { result } = JSON.parse(data.slice("data: ".length))
    record({ event: "mcp-result", name, result })
    update(sessionId, { sessionUpdate: "tool_call_update", ...call, status: result.isError ? "failed" : "completed", rawOutput: "raw" })
    return `${result.isError ? "!" : ""}${result.content.map((part) => part.text ?? part.type).join(",")}`
}

async function steps(id, sessionId, script) {
    let open = []
    const turn = { id, steered: [] }
    steerable.set(sessionId, turn)
    for (const step of script.split(" ").filter(Boolean)) {
        const [kind, ...rest] = step.split(":")
        const value = rest.join(":")
        if (kind === "text") update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } })
        else if (kind === "think") update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: value } })
        else if (kind === "used") update(sessionId, { sessionUpdate: "usage_update", used: Number(value), size: 1048576 })
        else if (kind === "tool") {
            update(sessionId, {
                sessionUpdate: "tool_call",
                toolCallId: value,
                name: "run_command",
                title: "sleep 1",
                kind: "other",
                status: "in_progress",
                rawInput: { CommandLine: "sleep 1" },
            })
        } else if (kind === "done" || kind === "exit3") {
            const rawOutput = { output: "ok", exit_code: kind === "done" ? 0 : 3 }
            update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: value, status: "completed", rawOutput })
        } else if (kind === "call") {
            const at = value.indexOf("=")
            open.push(callTool(sessionId, value.slice(0, at), JSON.parse(value.slice(at + 1))))
        } else if (kind === "results") {
            for (const text of await Promise.all(open)) {
                update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `[${text}]` } })
            }
            open = []
        } else if (kind === "wait" || kind === "sleep") {
            const gate = kind === "wait" ? join(process.env.FAKE_AGY_GATES ?? ".", value) : undefined
            const until = kind === "sleep" ? Date.now() + Number(value) : undefined
            while (!cancelled.has(sessionId) && (gate ? !existsSync(gate) : Date.now() < until)) await sleep(10)
        }
        // Tests wait for these log lines to know which updates agy has sent.
        record({ event: "step", step })
        if (cancelled.has(sessionId)) {
            cancelled.delete(sessionId)
            steerable.delete(sessionId)
            // FAKE_AGY_CANCEL_DELAY=<ms>: agy takes that long to answer the cancelled request; a prompt that arrives
            // meanwhile starts a new turn.
            if (process.env.FAKE_AGY_CANCEL_DELAY) await sleep(Number(process.env.FAKE_AGY_CANCEL_DELAY))
            send({ id: turn.id, result: { stopReason: "cancelled" } })
            return
        }
    }
    update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `steered: ${turn.steered.length > 0 ? turn.steered.join(" | ") : "no steering"}` },
    })
    update(sessionId, { sessionUpdate: "usage_update", used: 150, size: 1048576 })
    steerable.delete(sessionId)
    record({ event: "turn-end", sessionId })
    send({
        id: turn.id,
        result: {
            stopReason: "end_turn",
            usage: { inputTokens: 100, outputTokens: 20, thoughtTokens: 5, cachedReadTokens: 10, cachedWriteTokens: 0, totalTokens: 130 },
        },
    })
}

async function prompt(id, params) {
    const sessionId = params.sessionId
    const text = params.prompt.filter((block) => block.type === "text").map((block) => block.text).join("\n")
    const last = text.split("\n").filter(Boolean).at(-1) ?? ""
    const running = steerable.get(sessionId)
    if (running) {
        // Steering: the running request is answered at once and the turn goes on under this one.
        record({ event: "steer", sessionId, text: last })
        running.steered.push(last)
        if (process.env.FAKE_AGY_STEER !== "silent") {
            send({
                id: running.id,
                result: {
                    stopReason: "end_turn",
                    usage: { inputTokens: 40, outputTokens: 4, thoughtTokens: 1, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 44 },
                },
            })
        }
        running.id = id
        return
    }
    if (last.startsWith("STEPS ")) {
        await steps(id, sessionId, last.slice("STEPS ".length))
        return
    }
    const noUsage = last.includes("NOUSAGE")
    if (!noUsage) update(sessionId, { sessionUpdate: "usage_update", used: 0, size: 1048576 })
    if (params.prompt.length === 1 && text === "/compact") {
        // Like agy 1.5.29: one model call, no message chunks, one usage_update counting the compaction call itself.
        record({ event: "compact", sessionId })
        const mode = process.env.FAKE_AGY_COMPACT
        if (mode === "error") {
            send({ id, error: { code: -32603, message: "compaction failed" } })
            return
        }
        if (mode === "slow") {
            await new Promise((resolve) => (cancelled.has(sessionId) ? resolve() : cancelWaiters.set(sessionId, resolve)))
            cancelled.delete(sessionId)
            send({ id, result: { stopReason: "cancelled" } })
            return
        }
        update(sessionId, { sessionUpdate: "usage_update", used: Number(process.env.FAKE_AGY_COMPACT_USED ?? 600000), size: 1048576 })
        send({
            id,
            result: {
                stopReason: mode === "refuse" ? "refusal" : "end_turn",
                usage: { inputTokens: 1000, outputTokens: 300, thoughtTokens: 50, cachedReadTokens: 9000, cachedWriteTokens: 0, totalTokens: 10300 },
            },
        })
        return
    }
    if (last.startsWith("PERMISSION ")) {
        const [, kind, ...rest] = last.split(" ")
        const target = rest.join(" ")
        const toolCall = {
            toolCallId: "call-1",
            name: kind === "execute" ? "run_command" : kind === "edit" ? "write_file" : "tool",
            kind,
            title: `${kind} ${target}`,
            status: "pending",
            rawInput: kind === "execute" ? { CommandLine: target } : { Path: target },
            locations: kind === "execute" ? [] : [{ path: target }],
        }
        update(sessionId, { sessionUpdate: "tool_call", ...toolCall, status: "in_progress" })
        const answer = await ask("session/request_permission", {
            sessionId,
            toolCall,
            options: [
                { optionId: "allow", name: "Allow", kind: "allow_once" },
                { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
                { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
        })
        const chosen = answer.outcome?.optionId ?? answer.outcome?.outcome
        update(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: "call-1",
            status: chosen === "allow" ? "completed" : "failed",
            content: [{ type: "content", content: { type: "text", text: `answer=${chosen}` } }],
        })
        update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `permission: ${chosen}` } })
        send({ id, result: { stopReason: "end_turn" } })
        return
    }
    if (last === "TOOLS") {
        // Tool calls shaped like agy 1.5.29's (rawInput keys and the `{ output }` wrapping of rawOutput).
        const calls = [
            ["read_file", "File src/a.ts", { Path: "/w/src/a.ts", StartLine: "3", EndLine: "4" }, { output: "Showing lines 3-4 of 9\r\n3: one\r\n4: two" }],
            ["run_command", "ls -la", { CommandLine: "ls -la", WaitMsBeforeAsync: 5000, toolSummary: "List files" }, { output: "Command exited with code 0.\n\nCommand output:\nsrc\r\n" }],
            ["edit_file", "File src/a.ts", { Path: "/w/src/a.ts", Edits: [{ Target: "one", Replacement: "uno" }, { Target: "two", Replacement: "dos" }] }, { output: "Edited /w/src/a.ts" }],
            ["write_file", "File src/b.ts", { Path: "/w/src/b.ts", Content: "export {}\n", Overwrite: true }, { output: "Created /w/src/b.ts" }],
            ["search_web", "\"zip crate\" on Web", { query: "zip crate", domain: "docs.rs" }, { output: "" }],
            ["manage_task", "Run manage_task", { Action: "status", TaskId: "t-1" }, { output: "running" }],
        ]
        for (const [index, [name, title, rawInput, rawOutput]] of calls.entries()) {
            const toolCallId = `tool-${index}`
            update(sessionId, { sessionUpdate: "tool_call", toolCallId, name, title, kind: "other", status: "in_progress", rawInput })
            update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "completed", rawOutput })
        }
        update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "tools done" } })
        send({ id, result: { stopReason: "end_turn" } })
        return
    }
    const say = (value) => update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } })
    if (last.startsWith("FAIL ")) {
        recordStep(sessionId, 14, Buffer.from("user"))
        recordStep(sessionId, 17, Buffer.from(last.slice("FAIL ".length)))
        say("⚠ failed")
        send({ id, result: { stopReason: "end_turn" } })
        return
    }
    if (last.startsWith("LATE ")) {
        say("ended")
        send({ id, result: { stopReason: "end_turn" } })
        await sleep(100)
        for (const word of last.slice("LATE ".length).split(/(?= )/)) say(word)
        record({ event: "late-sent" })
        return
    }
    if (last.startsWith("READ ")) {
        const answer = await ask("fs/read_text_file", { sessionId, path: last.slice("READ ".length) })
        say(answer.content === undefined ? `error: ${answer.error?.message}` : `content: ${answer.content}`)
        send({ id, result: { stopReason: "end_turn" } })
        return
    }
    // A finished model reply: PLANNER_RESPONSE (field 20) with a text (field 1) and no tool call.
    if (last === "SILENT DONE") recordStep(sessionId, 15, Buffer.from([0xa2, 0x01, 4, 0x0a, 2, 0x6f, 0x6b]))
    if (last === "SLOW" || last === "HANG" || last.startsWith("SILENT")) {
        update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } })
        if (last === "HANG") return
        await new Promise((resolve) => (cancelled.has(sessionId) ? resolve() : cancelWaiters.set(sessionId, resolve)))
        cancelled.delete(sessionId)
        send({ id, result: { stopReason: "cancelled" } })
        return
    }
    if (last === "CRASH") {
        update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "about to crash" } })
        setTimeout(() => process.exit(3), 20)
        return
    }
    update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } })
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "echo: " } })
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: last } })
    // `USED=<n>` in the prompt scripts the context occupancy this turn reports.
    const used = /\bUSED=(\d+)\b/.exec(last)
    if (!noUsage) update(sessionId, { sessionUpdate: "usage_update", used: used ? Number(used[1]) : 120, size: 1048576 })
    send({
        id,
        result: {
            stopReason: "end_turn",
            usage: { inputTokens: 100, outputTokens: 20, thoughtTokens: 5, cachedReadTokens: 10, cachedWriteTokens: 0, totalTokens: 130 },
        },
    })
}

const lines = createInterface({ input: process.stdin })
lines.on("line", (line) => {
    const message = JSON.parse(line)
    record({ event: "receive", message })
    if (message.method === undefined) {
        waiting.get(message.id)?.(message.result ?? { error: message.error })
        waiting.delete(message.id)
        return
    }
    const { id, method, params } = message
    if (method === process.env.FAKE_AGY_HANG) return
    switch (method) {
        case "authenticate":
            if (process.env.FAKE_AGY_AUTHENTICATE === "fail") send({ id, error: { code: -32603, message: "sign-in expired" } })
            else send({ id, result: {} })
            return
        case "initialize":
            send({
                id,
                result: {
                    protocolVersion: 1,
                    agentCapabilities: {
                        loadSession: true,
                        ...(process.env.FAKE_AGY_MCP === "off" ? {} : { mcpCapabilities: { http: true } }),
                        sessionCapabilities: { resume: {}, close: {}, additionalDirectories: {} },
                        _meta: { antigravity: { systemPrompt: { append: true } } },
                    },
                    agentInfo: { name: "Fake Antigravity ACP Server", version: "0.0.0" },
                    authMethods: [{ id: "oauth-personal", name: "Continue with Google" }],
                },
            })
            return
        case "session/new": {
            if (process.env.FAKE_AGY_AUTH === "fail") {
                send({ id, error: { code: -32000, message: "Authentication required" } })
                return
            }
            const sessionId = `fake-${process.pid}-${++sessions}`
            mcpServers.set(sessionId, params.mcpServers)
            state.set(sessionId, { model: "gemini-4-neon", thought_level: "high" })
            send({
                id,
                result: {
                    sessionId,
                    models: { availableModels: MODELS.map(([modelId, name]) => ({ modelId, name })), currentModelId: "gemini-4-neon-high" },
                    configOptions: configOptions(sessionId),
                },
            })
            return
        }
        case "session/resume": {
            if (process.env.FAKE_AGY_RESUME === "fail") {
                send({ id, error: { code: -32002, message: "Session not found" } })
                return
            }
            state.set(params.sessionId, { model: "gemini-4-neon", thought_level: "high" })
            mcpServers.set(params.sessionId, params.mcpServers)
            send({ id, result: { configOptions: configOptions(params.sessionId) } })
            return
        }
        case "session/set_config_option": {
            const config = state.get(params.sessionId)
            config[params.configId] = params.value
            send({ id, result: { configOptions: configOptions(params.sessionId) } })
            return
        }
        case "session/prompt":
            void prompt(id, params)
            return
        case "session/cancel": {
            const waiter = cancelWaiters.get(params.sessionId)
            if (waiter) {
                cancelWaiters.delete(params.sessionId)
                waiter()
            } else cancelled.add(params.sessionId)
            return
        }
        default:
            if (id !== undefined) send({ id, error: { code: -32601, message: `unknown method ${method}` } })
    }
})
lines.on("close", () => {
    record({ event: "stdin-closed" })
    if (process.env.FAKE_AGY_IGNORE_EOF !== "1") process.exit(0)
})
