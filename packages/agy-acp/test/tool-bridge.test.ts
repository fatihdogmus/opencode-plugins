// OpenCode's own tools in agy: agy's MCP calls become tool calls of the OpenCode message, and the results go back.
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { FALLBACK_MODELS, groupCatalog } from "../src/catalog.ts"
import { createLanguageModel, HEADERS, type ModelDependencies } from "../src/language-model.ts"
import { SessionManager } from "../src/session-manager.ts"
import { SteerWatch } from "../src/steer.ts"
import { ToolServer } from "../src/tool-bridge.ts"
import { collect, fakeLaunch, keepAlive, readLog, received, stepsSeen, tempDir, textOf, waitFor } from "./helpers.ts"

type Part = Record<string, any>
type Message = { role: string; content: unknown[] }

const catalog = new Map(groupCatalog(FALLBACK_MODELS).map((model) => [model.id, model]))
const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] })
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const TOOLS = ["subagent", "execute", "read"].map((name) => ({
    type: "function",
    name,
    description: `OpenCode's ${name}`,
    inputSchema: { type: "object", properties: {} },
}))

function harness(t: TestContext, options: { env?: Record<string, string>; answerWithin?: number; idleTimeout?: number } = {}) {
    const dir = tempDir()
    const log = join(dir, "agy.log")
    const cwd = join(dir, "project")
    const gates = join(dir, "gates")
    mkdirSync(cwd)
    mkdirSync(gates)
    const manager = new SessionManager({ idleTimeout: options.idleTimeout ?? 0 })
    const toolServer = new ToolServer(options.answerWithin === undefined ? {} : { answerWithin: options.answerWithin })
    const steers = new SteerWatch({ confirmDelay: 30 })
    const asserts: string[] = []
    const deps: ModelDependencies = {
        manager,
        toolServer,
        steers,
        openCodeTools: ["subagent", "execute", "question"],
        launch: fakeLaunch(log, cwd, { FAKE_AGY_GATES: gates, ...options.env }),
        clientVersion: "test",
        handoffLimit: 10_000,
        showTools: true,
        stopTimings: { graceful: 300, terminate: 300 },
        cancelGrace: 300,
        handoverGrace: 100,
        model: (id) => catalog.get(id),
        resolveContext: async (_session, _agent, tools) => ({
            cwd,
            additionalDirectories: [],
            systemAppend: "no tools",
            systemAppendWithTools: `tools: ${tools.join(",")}`,
            paths: { directory: cwd, internal: [cwd] },
        }),
        assert: async (input) => void asserts.push(input.action),
    }
    const release = keepAlive()
    t.after(async () => {
        await manager.closeAll()
        await toolServer.close()
        release()
    })
    const model = createLanguageModel("gemini-4-neon", deps)
    const stream = async (prompt: Message[], tools: unknown[] = TOOLS) =>
        (await model.doStream({ prompt, tools, headers: { [HEADERS.session]: "ses_t", [HEADERS.kind]: "primary" } } as unknown as LanguageModelV3CallOptions)).stream
    const turn = async (prompt: Message[], tools?: unknown[]) => (await collect(await stream(prompt, tools))) as Part[]
    return { manager, steers, asserts, log, stream, turn, release: (name: string) => writeFileSync(join(gates, name), "") }
}

const callsOf = (parts: Part[]) => parts.filter((part) => part.type === "tool-call" && !part.providerExecuted)
/** The messages OpenCode adds after it ran the calls of a message. */
const ran = (calls: Part[], result: (call: Part) => unknown): Message[] => [
    { role: "assistant", content: calls.map((call) => ({ type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) })) },
    { role: "tool", content: calls.map((call) => ({ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output: result(call) })) },
]
const ok = (value: string) => () => ({ type: "text", value })

test("a call to an OpenCode tool ends the message with that call, and its result continues the same agy turn", async (t) => {
    const h = harness(t)
    const script = user('STEPS text:before call:subagent={"agent":"explore"} results text:after')
    const first = await h.turn([script])
    assert.equal(textOf(first as never), "before")
    const calls = callsOf(first)
    assert.deepEqual(calls.map(({ toolName, input }) => [toolName, input]), [["subagent", '{"agent":"explore"}']])
    assert.deepEqual(first.at(-1)!.finishReason, { unified: "tool-calls", raw: "tool-calls" })
    assert.ok(!first.some((part) => part.providerExecuted), "agy's own step for the call is not shown")

    // Longer than the handover grace: a tool may take its time.
    await pause(200)
    const second = await h.turn([script, ...ran(calls, ok("started"))])
    assert.equal(textOf(second as never), "[started]aftersteered: no steering")
    assert.equal(second.at(-1)!.finishReason.raw, "end_turn")
    assert.equal(second.at(-1)!.usage.inputTokens.noCache, 100)
    assert.equal(received(h.log, "session/prompt").length, 1, "nothing is sent as a prompt")
    assert.equal(received(h.log, "session/cancel").length, 0)
    assert.deepEqual(h.asserts, [], "OpenCode checks its own tools itself")
})

test("agy gets only the offered tools that are configured, and is told about them", async (t) => {
    const h = harness(t)
    await h.turn([user("hi")])
    const created = received(h.log, "session/new")[0]!.params
    const [server] = created.mcpServers
    assert.deepEqual([server.type, created.mcpServers.length], ["http", 1])
    assert.match(server.name, /^opencode_[0-9a-f]{8}$/)
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    assert.equal(created._meta.antigravity.systemPrompt.append, "tools: subagent,execute")

    const headers = Object.fromEntries(server.headers.map((header: { name: string; value: string }) => [header.name, header.value]))
    const rpc = (method: string, params: unknown = {}, auth: Record<string, string> = headers) =>
        fetch(server.url, { method: "POST", headers: auth, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })
    const listed = (await (await rpc("tools/list")).json()) as { result: { tools: { name: string }[] } }
    assert.deepEqual(listed.result.tools.map((tool) => tool.name), ["subagent", "execute"])
    assert.equal((await rpc("tools/list", {}, {})).status, 401)
    assert.equal((await rpc("tools/list", {}, { Authorization: "Bearer wrong" })).status, 401)
    assert.equal(((await (await rpc("server/discover")).json()) as Part).error.code, -32601)
    // Tools that are not offered, and calls outside a turn, are refused at once.
    assert.match(await (await rpc("tools/call", { name: "read" })).text(), /offers no tool \\"read\\"[\s\S]*"isError":true/)
    assert.match(await (await rpc("tools/call", { name: "execute" })).text(), /only be called during a turn/)
    await h.manager.closeAll()
    assert.equal((await rpc("tools/list")).status, 401, "the session's token ends with it")
})

test("the server's name depends on its tools: agy shares the schema folder of a name between sessions", async (t) => {
    const server = new ToolServer()
    t.after(() => server.close())
    const name = async (tools: string[]) => (await server.open(tools.map((tool) => ({ name: tool, inputSchema: {} })))).entry.name
    assert.equal(await name(["subagent", "execute"]), await name(["subagent", "execute"]))
    assert.notEqual(await name(["subagent", "execute"]), await name(["execute"]))
})

test("calls agy makes together are run together, and an error result stays one", async (t) => {
    const h = harness(t)
    const script = user('STEPS call:subagent={"n":1} call:execute={"n":2} results')
    const calls = callsOf(await h.turn([script]))
    assert.deepEqual(calls.map((call) => call.toolName).sort(), ["execute", "subagent"])
    const second = await h.turn([
        script,
        ...ran(calls, (call) => (call.toolName === "execute" ? { type: "error-text", value: "denied" } : { type: "text", value: "fine" })),
    ])
    assert.equal(textOf(second as never), "[fine][!denied]steered: no steering")
})

test("several calls in a row each get a message of their own", async (t) => {
    const h = harness(t)
    const script = user("STEPS call:execute={} results call:execute={} results")
    const first = callsOf(await h.turn([script]))
    const parts = await h.turn([script, ...ran(first, ok("one"))])
    assert.equal(textOf(parts as never), "[one]")
    const second = callsOf(parts)
    assert.equal(second.length, 1)
    assert.notEqual(second[0]!.toolCallId, first[0]!.toolCallId)
    assert.equal(textOf((await h.turn([script, ...ran(first, ok("one")), ...ran(second, ok("two"))])) as never), "[two]steered: no steering")
})

test("a command of agy that still runs is not reported as failed, and does not hold the call back for long", async (t) => {
    const h = harness(t)
    const script = user("STEPS tool:t1 call:execute={} results wait:g1 done:t1")
    const first = await h.turn([script])
    const pending = first.find((part) => part.type === "tool-result" && part.toolCallId === "t1")!
    assert.equal(pending.isError, false)
    assert.match(pending.result.value, /Still running/)
    h.release("g1")
    const second = await h.turn([script, ...ran(callsOf(first), ok("x"))])
    // Its result shows later, in the same card, although agy's last update does not name the tool.
    const card = (parts: Part[]) => parts.filter((part) => part.type === "tool-call" && part.toolCallId === "t1").map(({ toolName, input }) => [toolName, input])
    assert.deepEqual(card(first), [["shell", '{"command":"sleep 1"}']])
    assert.deepEqual(card(second), card(first))
    assert.deepEqual(second.find((part) => part.type === "tool-result" && part.toolCallId === "t1")!.result, { type: "text", value: "ok" })
})

test("a command that fails after its message has ended shows as failed", async (t) => {
    const h = harness(t)
    const script = user("STEPS tool:t1 call:execute={} results wait:g1 exit3:t1")
    const first = await h.turn([script])
    h.release("g1")
    const second = await h.turn([script, ...ran(callsOf(first), ok("x"))])
    assert.equal(second.find((part) => part.type === "tool-result" && part.toolCallId === "t1")!.isError, true)
})

test("while a tool runs the process stays, and what agy wrote meanwhile comes with the next message", async (t) => {
    const h = harness(t, { answerWithin: 500, idleTimeout: 300 })
    const script = user("STEPS call:execute={} results text:REPORT")
    const calls = callsOf(await h.turn([script]))
    await waitFor(() => readLog(h.log).some((entry) => entry.event === "turn-end"), 3000, "agy to end its turn")
    await pause(900)
    const second = await h.turn([script, ...ran(calls, ok("done"))])
    assert.match(textOf(second as never), /REPORT[\s\S]*echo: <\/opencode_tool_result>$/)
    assert.equal(received(h.log, "initialize").length, 1)
    await waitFor(() => !h.manager.get("ses_t"), 3000, "the idle process to stop")
})

test("a message sent while the tool ran reaches the same agy turn together with the result", async (t) => {
    const h = harness(t)
    const script = user("STEPS call:execute={} results wait:g1")
    const calls = callsOf(await h.turn([script]))
    const second = h.turn([script, ...ran(calls, ok("done")), user("also this")])
    await waitFor(() => stepsSeen(h.log).includes("results"), 3000, "the result")
    h.release("g1")
    assert.equal(textOf((await second) as never), "[done]steered: also this")
})

test("a tool that takes longer than agy waits: agy is told so in time, and the result arrives as a message", async (t) => {
    const h = harness(t, { answerWithin: 500 })
    const script = user("STEPS call:execute={} results")
    const calls = callsOf(await h.turn([script]))
    await waitFor(() => readLog(h.log).some((entry) => entry.event === "turn-end"), 3000, "agy to end its turn")
    const parts = await h.turn([script, ...ran(calls, ok("late result"))])
    assert.match(textOf(parts as never), /^\[OpenCode is still running this call\. Do not repeat it[\s\S]*echo: <\/opencode_tool_result>$/)
    assert.deepEqual(received(h.log, "session/prompt")[1]!.params.prompt.map((block: Part) => block.text), [
        '<opencode_tool_result tool="execute">',
        "late result",
        "</opencode_tool_result>",
    ])
})

test("a result whose agy process is gone reaches the resumed conversation as a message", async (t) => {
    const h = harness(t)
    const script = user("STEPS call:execute={} results")
    const calls = callsOf(await h.turn([script]))
    await h.manager.get("ses_t")!.process.stop()
    await h.turn([script, ...ran(calls, ok("kept"))])
    assert.equal(received(h.log, "session/resume").length, 1)
    assert.equal(received(h.log, "session/resume")[0]!.params.mcpServers.length, 1, "the new process gets the tools too")
    assert.equal(received(h.log, "session/prompt")[1]!.params.prompt[1].text, "kept")
})

test("cancelling the turn while OpenCode runs the tool ends agy's call and turn", async (t) => {
    const h = harness(t)
    await h.turn([user("STEPS call:execute={} results wait:never")])
    assert.equal(h.manager.get("ses_t")!.cancelCarried(), true)
    await waitFor(() => readLog(h.log).some((entry) => entry.event === "mcp-result"), 3000, "the call to end")
    const { result } = readLog(h.log).find((entry) => entry.event === "mcp-result") as unknown as Part
    assert.deepEqual([result.isError, result.content[0].text], [true, "The turn was cancelled."])
    assert.equal(received(h.log, "session/cancel").length, 1)
})

test("without tools to offer, or an agy that cannot take them, agy works with its own", async (t) => {
    const none = harness(t)
    assert.equal(textOf((await none.turn([user("hi")], [])) as never), "echo: hi")
    assert.deepEqual(received(none.log, "session/new")[0]!.params.mcpServers, [])
    const old = harness(t, { env: { FAKE_AGY_MCP: "off" } })
    assert.equal(textOf((await old.turn([user("hi")])) as never), "echo: hi")
    const created = received(old.log, "session/new")[0]!.params
    assert.deepEqual(created.mcpServers, [])
    assert.equal(created._meta.antigravity.systemPrompt.append, "no tools")
})
