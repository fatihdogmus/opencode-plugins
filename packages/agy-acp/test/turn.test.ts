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
    assert.deepEqual(done, [{ type: "tool-result", toolCallId: "t1", toolName: "read", result: "file body", isError: false, dynamic: true }])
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
    assert.equal((done[0] as { result: unknown }).result, "Command exited with code 0.\n\nCommand output:\nsrc\nREADME.md\n")
    assert.equal((done[0] as { toolName: string }).toolName, "shell")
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
