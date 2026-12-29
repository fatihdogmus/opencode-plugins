import { test } from "node:test"
import assert from "node:assert/strict"
import { buildHandoff, buildSystemAppend, instructionsFromSystem, lateReplyMessage, readTurnInput, titleFrom, toToolOutput } from "../src/prompt.ts"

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

test("a user's message that only looks like one of the markers is sent like any other", () => {
    for (const text of [
        "<agy_late_reply>\nhello\n</agy_late_reply>",
        lateReplyMessage("hello").replace("hello", "changed"),
        "<conversation-checkpoint> is a tag in your prompt; what is it for?",
    ]) {
        const input = readTurnInput([user(text)])
        assert.deepEqual([input.blocks, input.lateReplies, input.checkpoint], [[{ type: "text", text }], [], undefined], text)
    }
    const both = readTurnInput([user("<conversation-checkpoint>summary</conversation-checkpoint>\n\ngo on")])
    assert.deepEqual([both.checkpoint, both.blocks], ["summary", [{ type: "text", text: "go on" }]])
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
    assert.deepEqual(instructionsFromSystem(system), {
        project: "Instructions from: AGENTS.md\nUse pnpm.\n\nplugin note",
        // OpenCode's text about tools is kept apart: agy gets it only with the tool.
        tools: { execute: "use execute", skill: "skills" },
    })
    assert.deepEqual(instructionsFromSystem([{ text: "x" }]), { tools: {} })
})

test("buildSystemAppend names the OpenCode tools agy was given, with OpenCode's text about those only", () => {
    const toolGuidance = { execute: "THE CATALOG", skill: "THE SKILLS" }
    const text = buildSystemAppend({ agentPrompt: "ROLE", tools: ["execute", "subagent"], toolGuidance }, 10_000)!
    assert.match(text, /MCP server whose name starts with `opencode_`: execute, subagent\./)
    assert.match(text, /<background-result>/)
    assert.match(text, /ROLE[\s\S]*<opencode_tool_guidance tool="execute">\nTHE CATALOG\n/)
    assert.doesNotMatch(text, /THE SKILLS|SKILL\.md/)
    // Without a role or instructions agy still has to know about the tools.
    assert.match(buildSystemAppend({ tools: ["skill"], toolGuidance }, 10_000)!, /THE SKILLS/)
    assert.match(buildSystemAppend({ agentPrompt: "ROLE", toolGuidance }, 10_000)!, /not available to you\. Instead of loading a skill/)
})

test("toToolOutput turns every kind of tool result into MCP content", () => {
    const text = (value: string) => [{ type: "text", text: value }]
    assert.deepEqual(toToolOutput({ type: "text", value: "a" }), { content: text("a"), isError: false })
    assert.deepEqual(toToolOutput({ type: "json", value: { a: 1 } }), { content: text('{"a":1}'), isError: false })
    assert.deepEqual(toToolOutput({ type: "error-text", value: "bad" }), { content: text("bad"), isError: true })
    assert.deepEqual(toToolOutput({ type: "execution-denied" }), { content: text("The call was not permitted."), isError: true })
    const parts = [{ type: "text", text: "a" }, { type: "image-data", data: "QUJD", mediaType: "image/png" }, { type: "file-data", data: "QUJD", mediaType: "audio/wav" }]
    assert.deepEqual(toToolOutput({ type: "content", value: parts }).content, [
        ...text("a"),
        { type: "image", data: "QUJD", mimeType: "image/png" },
        ...text("[A audio/wav result was not forwarded: agy-acp passes text and images only.]"),
    ])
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
