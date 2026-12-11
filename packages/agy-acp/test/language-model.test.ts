import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { liveProcessCount } from "../src/agy-process.ts"
import { FALLBACK_MODELS, groupCatalog } from "../src/catalog.ts"
import { createLanguageModel, HEADERS, type ModelDependencies, type PermissionAssert, type SessionContext } from "../src/language-model.ts"
import { SessionManager } from "../src/session-manager.ts"
import { collect, fakeLaunch, keepAlive, pidAlive, readLog, received, tempDir, textOf, waitFor } from "./helpers.ts"

const catalog = new Map(groupCatalog(FALLBACK_MODELS).map((model) => [model.id, model]))

interface Harness {
    readonly deps: ModelDependencies
    readonly manager: SessionManager
    readonly log: string
    readonly cwd: string
    readonly asserts: Parameters<PermissionAssert>[0][]
}

function harness(
    t: TestContext,
    options: {
        env?: Record<string, string>
        idleTimeout?: number
        context?: Partial<SessionContext>
        assert?: PermissionAssert
    } = {},
): Harness {
    const dir = tempDir()
    const log = join(dir, "agy.log")
    const cwd = join(dir, "project")
    mkdirSync(cwd)
    const manager = new SessionManager({ idleTimeout: options.idleTimeout ?? 0 })
    const asserts: Parameters<PermissionAssert>[0][] = []
    const deps: ModelDependencies = {
        manager,
        launch: fakeLaunch(log, cwd, options.env),
        clientVersion: "test",
        handoffLimit: 10_000,
        showTools: true,
        stopTimings: { graceful: 300, terminate: 300 },
        cancelGrace: 300,
        model: (id) => catalog.get(id),
        resolveContext: async () => ({ cwd, additionalDirectories: [], paths: { directory: cwd, internal: [cwd] }, ...options.context }),
        assert: async (input) => {
            asserts.push(input)
            await options.assert?.(input)
        },
    }
    const release = keepAlive()
    t.after(async () => {
        await manager.closeAll()
        release()
    })
    return { deps, manager, log, cwd, asserts }
}

const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] })
const assistant = (text: string) => ({ role: "assistant" as const, content: [{ type: "text" as const, text }] })

function call(prompt: unknown[], headers: Record<string, string>, abortSignal?: AbortSignal): LanguageModelV3CallOptions {
    return { prompt, headers, ...(abortSignal ? { abortSignal } : {}) } as unknown as LanguageModelV3CallOptions
}

const headers = (session: string, extra: Record<string, string> = {}) => ({
    [HEADERS.session]: session,
    [HEADERS.kind]: "primary",
    [HEADERS.agent]: "build",
    ...extra,
})

test("a turn starts agy, selects the model and variant, and streams thoughts as reasoning and chunks as text", async (t) => {
    const h = harness(t)
    const model = createLanguageModel("gemini-4-neon", h.deps)
    const { stream } = await model.doStream(call([{ role: "system", content: "ignored" }, user("hello agy")], headers("ses_1", { [HEADERS.variant]: "low" })))
    const parts = await collect(stream)
    assert.equal(textOf(parts as never), "echo: hello agy")
    assert.equal(textOf(parts as never, "reasoning-delta"), "thinking")
    const finish = parts.at(-1) as unknown as { type: string; finishReason: { unified: string }; usage: { inputTokens: { noCache: number } } }
    assert.equal(finish.type, "finish")
    assert.equal(finish.finishReason.unified, "stop")
    assert.equal(finish.usage.inputTokens.noCache, 100)

    const init = received(h.log, "initialize")[0]!
    assert.equal(init.params.protocolVersion, 1)
    assert.equal(init.params.clientCapabilities.terminal, false)
    const created = received(h.log, "session/new")[0]!
    assert.equal(created.params.cwd, h.cwd)
    assert.equal(created.params._meta, undefined, "no agent prompt or instructions: nothing appended")
    const config = received(h.log, "session/set_config_option").map((entry) => [entry.params.configId, entry.params.value])
    // The fake starts on gemini-4-neon, so only the effort changes.
    assert.deepEqual(config, [["thought_level", "low"]])
    const prompt = received(h.log, "session/prompt")[0]!
    assert.deepEqual(prompt.params.prompt, [{ type: "text", text: "hello agy" }])
    // The process runs `agy acp`, never with --dangerously-skip-permissions.
    const start = readLog(h.log).find((entry) => entry.event === "start")!
    assert.deepEqual(start.argv, ["acp", "--disable-telemetry"])
})

test("without a variant the model runs on high; another base model switches the model option", async (t) => {
    const h = harness(t)
    await collect((await createLanguageModel("gemini-4-carbon", h.deps).doStream(call([user("one")], headers("ses_a")))).stream)
    await collect((await createLanguageModel("gemini-4-neon", h.deps).doStream(call([user("two")], headers("ses_b", { [HEADERS.variant]: "default" })))).stream)
    const bySession = received(h.log, "session/set_config_option").map((entry) => `${entry.params.configId}=${entry.params.value}`)
    // ses_a: carbon is selected; no variant means high, which the fake session already runs on.
    assert.deepEqual(bySession, ["model=gemini-4-carbon"])
    // ses_b: neon is the fake's default model and high its default level: nothing to change.
    assert.equal(received(h.log, "session/new").length, 2)
})

test("the session is reused across turns and only the new user input is sent", async (t) => {
    const h = harness(t)
    const model = createLanguageModel("gemini-4-neon", h.deps)
    await collect((await model.doStream(call([user("first")], headers("ses_r", { [HEADERS.variant]: "low" })))).stream)
    const pid = h.manager.get("ses_r")!.process.pid
    await collect(
        (await model.doStream(call([user("first"), assistant("echo: first"), user("second")], headers("ses_r", { [HEADERS.variant]: "low" })))).stream,
    )
    assert.equal(received(h.log, "initialize").length, 1)
    assert.equal(received(h.log, "session/new").length, 1)
    assert.equal(h.manager.get("ses_r")!.process.pid, pid)
    const prompts = received(h.log, "session/prompt").map((entry) => entry.params.prompt)
    assert.deepEqual(prompts[1], [{ type: "text", text: "second" }])
    // The effort was already low: not set again.
    assert.equal(received(h.log, "session/set_config_option").length, 1)
})

test("a subagent's role prompt and instructions reach agy through systemPrompt.append, with extra roots", async (t) => {
    const append = '<opencode_agent name="worker-neon">\nReply with [NEON-OK].\n</opencode_agent>'
    const h = harness(t, { context: { systemAppend: append, additionalDirectories: ["/elsewhere/worktree"] } })
    const parts = await collect(
        (await createLanguageModel("gemini-4-neon", h.deps).doStream(call([user("do the task")], headers("ses_child", { [HEADERS.agent]: "worker-neon" }))))
            .stream,
    )
    assert.equal(textOf(parts as never), "echo: do the task")
    const created = received(h.log, "session/new")[0]!
    assert.deepEqual(created.params._meta, { antigravity: { systemPrompt: { append } } })
    assert.deepEqual(created.params.additionalDirectories, ["/elsewhere/worktree"])
    // The role prompt is not repeated in the user prompt.
    assert.deepEqual(received(h.log, "session/prompt")[0]!.params.prompt, [{ type: "text", text: "do the task" }])
})

test("a permission request is checked against the calling session and agent, and allowed once", async (t) => {
    const h = harness(t)
    const target = join(h.cwd, "src", "a.ts")
    const parts = await collect(
        (await createLanguageModel("gemini-4-neon", h.deps).doStream(call([user(`PERMISSION edit ${target}`)], headers("ses_p", { [HEADERS.agent]: "worker-neon" }))))
            .stream,
    )
    assert.deepEqual(
        h.asserts.map(({ sessionID, agent, action, resources }) => ({ sessionID, agent, action, resources })),
        [{ sessionID: "ses_p", agent: "worker-neon", action: "edit", resources: ["src/a.ts"] }],
    )
    assert.equal(textOf(parts as never), "permission: allow")
    // The agy tool call shows as a completed provider-executed tool.
    const result = parts.find((part) => part.type === "tool-result") as unknown as { isError: boolean; result: { output: string } }
    assert.deepEqual(result.result, { output: "answer=allow" })
    const answers = readLog(h.log).filter((entry) => entry.event === "receive" && entry.message?.method === undefined && entry.message?.result?.outcome)
    assert.deepEqual(answers.map((entry) => entry.message!.result.outcome), [{ outcome: "selected", optionId: "allow" }])
})

test("a denied permission selects agy's reject option, never allow-always", async (t) => {
    const h = harness(t, {
        assert: async (input) => {
            if (input.action === "shell") throw new Error("denied by rule")
        },
    })
    const parts = await collect(
        (await createLanguageModel("gemini-4-neon", h.deps).doStream(call([user("PERMISSION execute rm -rf build")], headers("ses_d")))).stream,
    )
    assert.deepEqual(h.asserts.map(({ action, resources }) => ({ action, resources })), [{ action: "shell", resources: ["rm -rf build"] }])
    assert.equal(textOf(parts as never), "permission: deny")
})

test("paths outside the project are checked as external_directory before the edit itself", async (t) => {
    const h = harness(t, {
        assert: async (input) => {
            if (input.action === "external_directory") throw new Error("outside")
        },
    })
    const parts = await collect(
        (await createLanguageModel("gemini-4-neon", h.deps).doStream(call([user("PERMISSION edit /somewhere/else/x.txt")], headers("ses_x")))).stream,
    )
    assert.deepEqual(h.asserts.map(({ action, resources }) => ({ action, resources })), [{ action: "external_directory", resources: ["/somewhere/else/*"] }])
    assert.equal(textOf(parts as never), "permission: deny")
})

test("aborting a turn sends session/cancel, ends the stream, and keeps the session usable", async (t) => {
    const h = harness(t)
    const model = createLanguageModel("gemini-4-neon", h.deps)
    const abort = new AbortController()
    const { stream } = await model.doStream(call([user("SLOW")], headers("ses_c"), abort.signal))
    const reader = stream.getReader()
    const seen: string[] = []
    for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        seen.push(value.type)
        if (value.type === "text-delta") abort.abort()
    }
    assert.equal(seen.at(-1), "finish")
    assert.equal(received(h.log, "session/cancel").length, 1)
    assert.ok(h.manager.get("ses_c"), "the process survives a cancelled turn")
    const next = await collect((await model.doStream(call([user("SLOW"), assistant("working"), user("after")], headers("ses_c")))).stream)
    assert.equal(textOf(next as never), "echo: after")
})

test("a turn agy does not end after cancel stops its process", async (t) => {
    const h = harness(t)
    const model = createLanguageModel("gemini-4-neon", h.deps)
    const abort = new AbortController()
    const { stream } = await model.doStream(call([user("HANG")], headers("ses_h"), abort.signal))
    const reader = stream.getReader()
    for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value.type === "text-delta") abort.abort()
    }
    await waitFor(() => !h.manager.get("ses_h"), 3000, "the hung process to stop")
    const pids = readLog(h.log).filter((entry) => entry.event === "start").map((entry) => entry.pid)
    await waitFor(() => !pidAlive(pids[0]!), 3000, "agy to exit")
})

test("a lost session starts fresh with a bounded plain-text handoff of the conversation", async (t) => {
    const h = harness(t, { env: { FAKE_AGY_RESUME: "fail" }, context: { systemAppend: "ROLE" } })
    const model = createLanguageModel("gemini-4-neon", h.deps)
    await collect((await model.doStream(call([user("remember PLUM")], headers("ses_f")))).stream)
    const first = h.manager.get("ses_f")!
    await first.process.stop() // The process dies between turns.
    const history = [user("remember PLUM"), { role: "assistant", content: [{ type: "reasoning", text: "hidden" }, { type: "text", text: "noted PLUM" }] }]
    const parts = await collect((await model.doStream(call([...history, user("what word?")], headers("ses_f")))).stream)
    assert.equal(textOf(parts as never), "echo: what word?")
    // Resume was tried with the old ACP session, failed, and a new session was created with the role prompt again.
    const resume = received(h.log, "session/resume")
    assert.equal(resume.length, 1)
    assert.equal(resume[0]!.params.sessionId, first.id)
    assert.equal(received(h.log, "session/new").length, 2)
    assert.deepEqual(received(h.log, "session/new")[1]!.params._meta, { antigravity: { systemPrompt: { append: "ROLE" } } })
    const blocks = received(h.log, "session/prompt")[1]!.params.prompt as { type: string; text: string }[]
    assert.equal(blocks.length, 2)
    assert.match(blocks[0]!.text, /^<conversation_handoff>/)
    assert.match(blocks[0]!.text, /\[user\]\nremember PLUM/)
    assert.match(blocks[0]!.text, /\[assistant\]\nnoted PLUM/)
    assert.doesNotMatch(blocks[0]!.text, /hidden/)
    assert.deepEqual(blocks[1], { type: "text", text: "what word?" })
})

test("an idle process stops and the next turn resumes its session without a handoff", async (t) => {
    const h = harness(t, { idleTimeout: 100, context: { systemAppend: "ROLE" } })
    const model = createLanguageModel("gemini-4-neon", h.deps)
    await collect((await model.doStream(call([user("one")], headers("ses_i")))).stream)
    const first = h.manager.get("ses_i")!
    await waitFor(() => !first.alive, 3000, "the idle process to stop")
    await collect((await model.doStream(call([user("one"), assistant("echo: one"), user("two")], headers("ses_i")))).stream)
    const resume = received(h.log, "session/resume")
    assert.equal(resume.length, 1)
    assert.equal(resume[0]!.params.sessionId, first.id)
    assert.equal(resume[0]!.params._meta, undefined, "the appended prompt is not sent twice")
    assert.equal(received(h.log, "session/new").length, 1)
    assert.deepEqual(received(h.log, "session/prompt")[1]!.params.prompt, [{ type: "text", text: "two" }])
    assert.equal(new Set(received(h.log, "session/prompt").map((entry) => entry.pid)).size, 2)
})

test("closing stops every process, including what agy started, with SIGTERM then SIGKILL", async (t) => {
    const h = harness(t, { env: { FAKE_AGY_IGNORE_EOF: "1", FAKE_AGY_CHILD: "1" } })
    const model = createLanguageModel("gemini-4-neon", h.deps)
    await collect((await model.doStream(call([user("hi")], headers("ses_t1")))).stream)
    const stubborn = harness(t, { env: { FAKE_AGY_IGNORE_EOF: "1", FAKE_AGY_IGNORE_TERM: "1" } })
    await collect((await createLanguageModel("gemini-4-neon", stubborn.deps).doStream(call([user("hi")], headers("ses_t2")))).stream)
    const grandchild = readLog(h.log).find((entry) => entry.event === "grandchild")!.childPid!
    const pids = [...readLog(h.log), ...readLog(stubborn.log)].filter((entry) => entry.event === "start").map((entry) => entry.pid)
    assert.ok(pids.every(pidAlive) && pidAlive(grandchild))
    await Promise.all([h.manager.closeAll(), stubborn.manager.closeAll()])
    await waitFor(() => !pids.some(pidAlive) && !pidAlive(grandchild), 3000, "every process to exit")
    assert.ok(readLog(stubborn.log).some((entry) => entry.event === "sigterm-ignored"), "SIGTERM was tried before SIGKILL")
    assert.equal(liveProcessCount(), 0)
})

test("non-turn requests and requests without new input are refused without starting agy", async (t) => {
    const h = harness(t)
    const model = createLanguageModel("gemini-4-neon", h.deps)
    await assert.rejects(Promise.resolve(model.doStream(call([user("x")], headers("ses_k", { [HEADERS.kind]: "generate" })))), /agent turns only/)
    await assert.rejects(Promise.resolve(model.doStream(call([user("x"), assistant("y")], headers("ses_k")))), /new user input, and this request has none/)
    await assert.rejects(Promise.resolve(model.doStream(call([user("x")], {}))), /session header is missing/)
    await assert.rejects(Promise.resolve(model.doGenerate(call([user("x")], headers("ses_k")))), /streams agent turns only/)
    assert.equal(readLog(h.log).length, 0)
})

test("a sign-in problem surfaces as a clear error", async (t) => {
    const h = harness(t, { env: { FAKE_AGY_AUTH: "fail" } })
    await assert.rejects(Promise.resolve(createLanguageModel("gemini-4-neon", h.deps).doStream(call([user("x")], headers("ses_auth")))), /not signed in/)
    // The failed start left no process behind.
    const pid = readLog(h.log).find((entry) => entry.event === "start")!.pid
    await waitFor(() => !pidAlive(pid), 3000, "the failed agy to exit")
    assert.equal(h.manager.get("ses_auth"), undefined)
})
