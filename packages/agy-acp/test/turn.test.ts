import { test } from "node:test"
import assert from "node:assert/strict"
import { sumUsage, toUsage, TurnTranslator } from "../src/turn.ts"

test("thoughts stream as reasoning and message chunks as text, in separate blocks", () => {
    const translator = new TurnTranslator()
    const parts = [
        ...translator.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "plan" } }),
        ...translator.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: " more" } }),
        ...translator.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } }),
        ...translator.update({ sessionUpdate: "available_commands_update" }),
        ...translator.finish({ stopReason: "end_turn" }),
    ]
    assert.deepEqual(
        parts.map((part) => part.type),
        ["reasoning-start", "reasoning-delta", "reasoning-delta", "reasoning-end", "text-start", "text-delta", "text-end", "finish"],
    )
    const finish = parts.at(-1) as { finishReason: { unified: string; raw: string } }
    assert.deepEqual(finish.finishReason, { unified: "stop", raw: "end_turn" })
})

test("agy tool calls show as provider-executed calls with results; unfinished ones fail at the end", () => {
    const translator = new TurnTranslator()
    const call = translator.update({
        sessionUpdate: "tool_call",
        toolCallId: "t1",
        name: "read_file",
        title: "File a.txt",
        kind: "read",
        status: "in_progress",
        rawInput: { Path: "/a.txt" },
    })
    assert.equal(call.length, 1)
    // A known agy tool is shown as OpenCode's own `read`, with OpenCode's field names.
    assert.deepEqual({ ...call[0], input: JSON.parse((call[0] as { input: string }).input) }, {
        type: "tool-call",
        toolCallId: "t1",
        toolName: "read",
        input: { path: "/a.txt" },
        providerExecuted: true,
        dynamic: true,
    })
    const done = translator.update({
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "file body" } }],
    })
    // A typed text result: OpenCode JSON-encodes a bare string.
    assert.deepEqual(done, [
        { type: "tool-result", toolCallId: "t1", toolName: "read", result: { type: "text", value: "file body" }, isError: false, dynamic: true },
    ])
    translator.update({ sessionUpdate: "tool_call", toolCallId: "t2", name: "run_command", status: "pending" })
    const end = translator.finish({ stopReason: "cancelled" })
    assert.equal(end[0]!.type, "tool-result")
    assert.equal((end[0] as { isError: boolean }).isError, true)
    assert.deepEqual((end.at(-1) as { finishReason: unknown }).finishReason, { unified: "other", raw: "cancelled" })
})

test("quiet is false while a tool call is unsettled and true again once it completes or fails", () => {
    const translator = new TurnTranslator()
    assert.equal(translator.quiet, true)
    translator.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } })
    assert.equal(translator.quiet, true, "text does not count")
    translator.update({ sessionUpdate: "tool_call", toolCallId: "a", name: "run_command", status: "in_progress" })
    assert.equal(translator.quiet, false)
    translator.update({ sessionUpdate: "tool_call", toolCallId: "b", name: "run_command", status: "in_progress" })
    translator.update({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "pending" })
    assert.equal(translator.quiet, false, "a non-final update does not settle it")
    translator.update({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed" })
    assert.equal(translator.quiet, false, "b is still running")
    translator.update({ sessionUpdate: "tool_call_update", toolCallId: "b", status: "failed" })
    assert.equal(translator.quiet, true)
    // A tool call that reports `completed` in its first update is settled at once.
    translator.update({ sessionUpdate: "tool_call", toolCallId: "c", name: "read_file", status: "completed" })
    assert.equal(translator.quiet, true)
})

test("a message can be handed over only with visible output, no text being written and no tool running", () => {
    const chunk = (sessionUpdate: string, text: string) => ({ sessionUpdate, content: { type: "text", text } })
    const translator = new TurnTranslator()
    assert.equal(translator.canHandOver, false, "empty")
    translator.update(chunk("agent_thought_chunk", "hm"))
    assert.equal(translator.canHandOver, false, "reasoning alone")
    translator.update(chunk("agent_message_chunk", "\n"))
    translator.update(chunk("agent_thought_chunk", "hm"))
    assert.equal(translator.canHandOver, false, "a blank text is not visible")
    translator.update(chunk("agent_message_chunk", "hi"))
    assert.equal(translator.canHandOver, false, "the text may go on")
    translator.update(chunk("agent_thought_chunk", "hm"))
    assert.equal(translator.canHandOver, true)
    translator.update({ sessionUpdate: "tool_call", toolCallId: "a", name: "run_command", status: "in_progress" })
    assert.equal(translator.canHandOver, false, "a tool runs")
    translator.update({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed" })
    assert.equal(translator.canHandOver, true)

    const tool = new TurnTranslator()
    tool.update({ sessionUpdate: "tool_call", toolCallId: "a", name: "read_file", status: "completed" })
    assert.equal(tool.canHandOver, true, "a tool call is visible output")

    const hidden = new TurnTranslator({ showTools: false })
    hidden.update({ sessionUpdate: "tool_call", toolCallId: "a", name: "read_file", status: "completed" })
    assert.equal(hidden.canHandOver, false, "a hidden tool call is not")
    hidden.update(chunk("agent_message_chunk", "hi"))
    assert.deepEqual(hidden.update({ sessionUpdate: "tool_call", toolCallId: "b", name: "read_file", status: "in_progress" }).map((part) => part.type), ["text-end"])
    assert.equal(hidden.canHandOver, true, "but it ends the text before it")
})

test("a handover finishes the message as a normal stop with raw handover and unknown usage", () => {
    const translator = new TurnTranslator()
    translator.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "so far" } })
    const parts = translator.finish({ stopReason: "handover" })
    assert.deepEqual(parts.map((part) => part.type), ["text-end", "finish"])
    const finish = parts.at(-1) as { finishReason: unknown; usage: { inputTokens: { total: unknown }; outputTokens: { total: unknown } } }
    assert.deepEqual(finish.finishReason, { unified: "stop", raw: "handover" })
    assert.equal(finish.usage.inputTokens.total, undefined)
    assert.equal(finish.usage.outputTokens.total, undefined)
})

test("agy's { output } wrapping of rawOutput becomes plain text with \\n line endings", () => {
    const translator = new TurnTranslator()
    translator.update({ sessionUpdate: "tool_call", toolCallId: "c", name: "run_command", status: "in_progress", rawInput: { CommandLine: "ls" } })
    const done = translator.update({
        sessionUpdate: "tool_call_update",
        toolCallId: "c",
        status: "completed",
        rawOutput: { output: "Command exited with code 0.\n\nCommand output:\nsrc\r\nREADME.md\r\n" },
    })
    assert.deepEqual((done[0] as { result: unknown }).result, { type: "text", value: "src\nREADME.md\n" })
    assert.equal((done[0] as { toolName: string }).toolName, "shell")
})

test("a failed tool call keeps a plain string result with agy's header, so OpenCode records an error", () => {
    const settle = (status: string, rawOutput: unknown) => {
        const translator = new TurnTranslator()
        translator.update({ sessionUpdate: "tool_call", toolCallId: "c", name: "run_command", status: "in_progress", rawInput: { CommandLine: "x" } })
        const { result, isError } = translator.update({ sessionUpdate: "tool_call_update", toolCallId: "c", status, rawOutput })[0] as { result: unknown; isError: boolean }
        return { result, isError }
    }
    const output = "Command exited with code 3.\n\nCommand output:\noops\n"
    assert.deepEqual(settle("completed", { output, exit_code: 3 }), { result: output, isError: true })
    assert.deepEqual(settle("failed", { error: "denied" }), { result: "denied", isError: true })
})

test("nativeTools: false keeps agy's header on command output", () => {
    const translator = new TurnTranslator({ nativeTools: false })
    translator.update({ sessionUpdate: "tool_call", toolCallId: "c", name: "run_command", status: "in_progress", rawInput: { CommandLine: "ls" } })
    const output = "Command exited with code 0.\n\nCommand output:\nsrc\n"
    const [done] = translator.update({ sessionUpdate: "tool_call_update", toolCallId: "c", status: "completed", rawOutput: { output, exit_code: 0 } })
    assert.deepEqual((done as { result: unknown }).result, { type: "text", value: output })
})

test("a command with a non-zero exit code is an error although agy reports it as completed", () => {
    const run = (name: string, rawOutput: unknown) => {
        const translator = new TurnTranslator()
        translator.update({ sessionUpdate: "tool_call", toolCallId: "c", name, status: "in_progress" })
        return (translator.update({ sessionUpdate: "tool_call_update", toolCallId: "c", status: "completed", rawOutput })[0] as { isError: boolean }).isError
    }
    assert.equal(run("run_command", { output: "oops", exit_code: 3 }), true)
    assert.equal(run("run_command", { output: "ok", exit_code: 0 }), false)
    assert.equal(run("run_command", { output: "sent to the background" }), false)
    assert.equal(run("read_file", { output: "body", exit_code: 3 }), false, "only commands have an exit code")
})

test("tool calls of agy's own subagents stay out of the conversation", () => {
    const session = "f96afbab-4500-42f7-b875-939ba5cfc2ab"
    const child = "0dad7358-cfc1-434b-9745-8dde060366c3"
    const translator = new TurnTranslator({ sessionId: session })
    assert.deepEqual(translator.update({ sessionUpdate: "tool_call", toolCallId: `${child}:call_1`, name: "run_command", status: "in_progress" }), [])
    assert.equal(translator.quiet, true)
    assert.equal(translator.finish({ stopReason: "end_turn" }).length, 1, "nothing is reported as unfinished")
    for (const id of [`${session}:call_2`, "call:3", "call_4"]) {
        assert.equal(translator.update({ sessionUpdate: "tool_call", toolCallId: id, name: "run_command", status: "in_progress" }).length, 1, id)
    }
})

test("agy's notices show as a reasoning block of their own", () => {
    const translator = new TurnTranslator()
    translator.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "a" } })
    const parts = translator.update({ sessionUpdate: "notice", severity: "warning", title: "Model busy", description: "retrying" })
    assert.deepEqual(parts.map((part) => part.type), ["text-end", "reasoning-start", "reasoning-delta", "reasoning-end"])
    assert.equal((parts[2] as { delta: string }).delta, "agy warning: Model busy: retrying")
})

test("nativeTools: false keeps agy's own tool names and arguments", () => {
    const translator = new TurnTranslator({ nativeTools: false })
    const [call] = translator.update({ sessionUpdate: "tool_call", toolCallId: "t", name: "read_file", title: "File a.txt", rawInput: { Path: "/a.txt" } })
    assert.equal((call as { toolName: string }).toolName, "agy_read_file")
    assert.deepEqual(JSON.parse((call as { input: string }).input), { title: "File a.txt", Path: "/a.txt" })
})

test("tool calls can be hidden", () => {
    const translator = new TurnTranslator({ showTools: false })
    assert.deepEqual(translator.update({ sessionUpdate: "tool_call", toolCallId: "t1", status: "completed" }), [])
})

test("usage: input excludes cache in noCache, output splits reasoning", () => {
    assert.deepEqual(toUsage({ inputTokens: 100, outputTokens: 30, thoughtTokens: 10, cachedReadTokens: 50, cachedWriteTokens: 0 }), {
        inputTokens: { total: 150, noCache: 100, cacheRead: 50, cacheWrite: 0 },
        outputTokens: { total: 30, text: 20, reasoning: 10 },
        raw: { inputTokens: 100, outputTokens: 30, thoughtTokens: 10, cachedReadTokens: 50, cachedWriteTokens: 0 },
    })
})

test("usage: a multi-step turn's sums are reported as they are, far beyond any context window", () => {
    // Like a real 71-call agy turn: mostly cache reads, many times the context.
    const usage = toUsage({ inputTokens: 430_504, cachedReadTokens: 17_554_076, outputTokens: 122_084, thoughtTokens: 60_000 })
    assert.deepEqual(usage.inputTokens, { total: 17_984_580, noCache: 430_504, cacheRead: 17_554_076, cacheWrite: undefined })
    assert.deepEqual(usage.outputTokens, { total: 122_084, text: 62_084, reasoning: 60_000 })
})

test("usage: missing counts stay unknown and nothing stands in for them", () => {
    assert.deepEqual(toUsage(undefined).inputTokens, { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined })
    assert.deepEqual(toUsage(undefined).outputTokens, { total: undefined, text: undefined, reasoning: undefined })
    // Only cache reads known: the total is the cache reads.
    assert.deepEqual(toUsage({ cachedReadTokens: 70 }).inputTokens, { total: 70, noCache: undefined, cacheRead: 70, cacheWrite: undefined })
})

test("sumUsage adds counts key by key and keeps missing ones missing", () => {
    assert.deepEqual(sumUsage({ inputTokens: 1, cachedReadTokens: 2, outputTokens: 3 }, { inputTokens: 10, thoughtTokens: 4, other: 99 }), {
        inputTokens: 11,
        outputTokens: 3,
        thoughtTokens: 4,
        cachedReadTokens: 2,
    })
    assert.equal(sumUsage(undefined, {}), undefined)
    assert.deepEqual(sumUsage(undefined, { outputTokens: 5 }), { outputTokens: 5 })
})
