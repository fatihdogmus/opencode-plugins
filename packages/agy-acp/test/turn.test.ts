import { test } from "node:test"
import assert from "node:assert/strict"
import { toUsage, TurnTranslator } from "../src/turn.ts"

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
    assert.deepEqual({ ...call[0], input: JSON.parse((call[0] as { input: string }).input) }, {
        type: "tool-call",
        toolCallId: "t1",
        toolName: "agy_read_file",
        input: { title: "File a.txt", Path: "/a.txt" },
        providerExecuted: true,
        dynamic: true,
    })
    const done = translator.update({
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "file body" } }],
    })
    assert.deepEqual(done, [{ type: "tool-result", toolCallId: "t1", toolName: "agy_read_file", result: { output: "file body" }, isError: false, dynamic: true }])
    translator.update({ sessionUpdate: "tool_call", toolCallId: "t2", name: "run_command", status: "pending" })
    const end = translator.finish({ stopReason: "cancelled" })
    assert.equal(end[0]!.type, "tool-result")
    assert.equal((end[0] as { isError: boolean }).isError, true)
    assert.deepEqual((end.at(-1) as { finishReason: unknown }).finishReason, { unified: "other", raw: "cancelled" })
})

test("tool calls can be hidden", () => {
    const translator = new TurnTranslator({ showTools: false })
    assert.deepEqual(translator.update({ sessionUpdate: "tool_call", toolCallId: "t1", status: "completed" }), [])
})

test("usage: input excludes cache in noCache, output splits reasoning, and context occupancy caps sums", () => {
    assert.deepEqual(toUsage({ inputTokens: 100, outputTokens: 30, thoughtTokens: 10, cachedReadTokens: 50, cachedWriteTokens: 0 }, 1000), {
        inputTokens: { total: 150, noCache: 100, cacheRead: 50, cacheWrite: 0 },
        outputTokens: { total: 30, text: 20, reasoning: 10 },
        raw: { inputTokens: 100, outputTokens: 30, thoughtTokens: 10, cachedReadTokens: 50, cachedWriteTokens: 0 },
    })
    // A multi-step turn whose summed input exceeds what the context holds.
    const capped = toUsage({ inputTokens: 900_000, outputTokens: 10 }, 40_000)
    assert.deepEqual(capped.inputTokens, { total: 40_000, noCache: 40_000, cacheRead: undefined, cacheWrite: undefined })
    // No counts: the context occupancy stands in for the input.
    assert.deepEqual(toUsage(undefined, 500).inputTokens, { total: 500, noCache: 500, cacheRead: undefined, cacheWrite: undefined })
})
