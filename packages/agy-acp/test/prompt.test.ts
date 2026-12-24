import { test } from "node:test"
import assert from "node:assert/strict"
import { buildHandoff, buildSystemAppend, instructionsFromSystem, lateReplyMessage, readTurnInput, titleFrom } from "../src/prompt.ts"

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] })
const assistant = (text: string) => ({
    role: "assistant",
    content: [
        { type: "reasoning", text: "secret thoughts" },
        { type: "text", text },
        { type: "tool-call", toolCallId: "1", toolName: "read", input: {} },
    ],
})

test("readTurnInput sends only the user messages after the last assistant message", () => {
    const input = readTurnInput([
        { role: "system", content: "SYSTEM PROMPT" },
        user("first"),
        assistant("answer one"),
        { role: "tool", content: [{ type: "tool-result", text: "tool output" }] },
        user("second"),
        user("third"),
    ])
    assert.deepEqual(input.blocks, [
        { type: "text", text: "second" },
        { type: "text", text: "third" },
    ])
    // History excludes system messages and the new input.
    assert.deepEqual(
        input.history.map((message) => message.role),
        ["user", "assistant"],
    )
})

test("readTurnInput keeps agy's own late replies apart from the user's input", () => {
    const late = lateReplyMessage("the build is done")
    const input = readTurnInput([
        { role: "assistant", content: "started" },
        { role: "user", content: [{ type: "text", text: late }] },
        { role: "user", content: [{ type: "text", text: "thanks" }] },
    ])
    assert.deepEqual(input.blocks, [{ type: "text", text: "thanks" }])
    assert.deepEqual(input.lateReplies, ["the build is done"])
    // The assistant message that shows it is in the transcript already.
    const handoff = buildHandoff([user("build it"), user(late), assistant("the build is done")], undefined, 1000)!
    assert.equal(handoff.split("the build is done").length, 2)
    assert.doesNotMatch(handoff, /agy_late_reply/)
})

test("readTurnInput lifts a compaction checkpoint out of the new input", () => {
    const input = readTurnInput([user("<conversation-checkpoint>summary here</conversation-checkpoint>"), user("go on")])
    assert.deepEqual(input.blocks, [{ type: "text", text: "go on" }])
    assert.equal(input.checkpoint, "summary here")
})

test("readTurnInput forwards images and text files, and notes other attachments", () => {
    const input = readTurnInput([
        {
            role: "user",
            content: [
                { type: "file", mediaType: "image/png", data: "aGVsbG8=", filename: "a.png" },
                { type: "file", mediaType: "text/plain", data: new Uint8Array(Buffer.from("notes")), filename: "n.txt" },
                { type: "file", mediaType: "application/pdf", data: "AAAA", filename: "doc.pdf" },
            ],
        },
    ])
    assert.deepEqual(input.blocks[0], { type: "image", data: "aGVsbG8=", mimeType: "image/png" })
    assert.equal((input.blocks[1] as { resource: { text: string } }).resource.text, "notes")
    assert.match((input.blocks[2] as { text: string }).text, /doc\.pdf.*not forwarded/)
})

test("buildHandoff renders user and assistant text only, newest kept when bounded", () => {
    const history = [user("hello there"), assistant("hi, how can I help"), user("fix the bug"), assistant("fixed it")]
    const full = buildHandoff(history, undefined, 10_000)!
    assert.match(full, /\[user\]\nhello there/)
    assert.match(full, /\[assistant\]\nhi, how can I help/)
    assert.doesNotMatch(full, /secret thoughts/)
    assert.doesNotMatch(full, /older messages omitted/)
    const bounded = buildHandoff(history, undefined, 40)!
    assert.match(bounded, /older messages omitted/)
    assert.match(bounded, /fixed it/)
    assert.doesNotMatch(bounded, /hello there/)
    assert.equal(buildHandoff([], undefined, 100), undefined)
    assert.match(buildHandoff([], "the summary", 100)!, /summary of earlier conversation\]\nthe summary/)
})

test("instructionsFromSystem keeps AGENTS.md instructions and drops OpenCode-only entries", () => {
    const system = [
        { text: "agent prompt" },
        {
            text: "combined",
            metadata: {
                experimental: {
                    instructions: [
                        { key: "core/codemode", text: "use execute" },
                        { key: "core/skill-guidance", text: "skills" },
                        { key: "core/instructions", text: "Instructions from: AGENTS.md\nUse pnpm." },
                        { key: "core/date", text: "today" },
                        { key: "my-plugin/notes", text: "plugin note" },
                    ],
                },
            },
        },
    ]
    assert.equal(instructionsFromSystem(system), "Instructions from: AGENTS.md\nUse pnpm.\n\nplugin note")
    assert.equal(instructionsFromSystem([{ text: "x" }]), undefined)
})

test("buildSystemAppend wraps the agent role and instructions, appending only", () => {
    const text = buildSystemAppend({ agent: "worker-neon", agentPrompt: "Say NEON first.", instructions: "Use pnpm." }, 10_000)!
    assert.match(text, /<opencode_agent name="worker-neon">\nSay NEON first\.\n<\/opencode_agent>/)
    assert.match(text, /<opencode_instructions>\nUse pnpm\.\n<\/opencode_instructions>/)
    assert.equal(buildSystemAppend({ agent: "build" }, 10_000), undefined)
    assert.match(buildSystemAppend({ agentPrompt: "x".repeat(500) }, 100)!, /\[truncated\]$/)
})

test("titleFrom takes the first non-empty line, shortened", () => {
    assert.equal(titleFrom("\n  Fix the login bug  \nmore"), "Fix the login bug")
    assert.equal(titleFrom(undefined), "Antigravity session")
    assert.equal(titleFrom("a".repeat(100)).length, 60)
})
