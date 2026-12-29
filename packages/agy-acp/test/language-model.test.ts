import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { liveProcessCount } from "../src/agy-process.ts"
import { FALLBACK_MODELS, groupCatalog } from "../src/catalog.ts"
import { createLanguageModel, HEADERS, type ModelDependencies, type PermissionAssert, type SessionContext } from "../src/language-model.ts"
import { lateReplyMessage } from "../src/prompt.ts"
import { SessionManager } from "../src/session-manager.ts"
import { SteerWatch } from "../src/steer.ts"
import { collect, fakeLaunch, keepAlive, pidAlive, readLog, received, stepsSeen, steersSeen, tempDir, textOf, waitFor } from "./helpers.ts"

const catalog = new Map(groupCatalog(FALLBACK_MODELS).map((model) => [model.id, model]))

interface Harness {
    readonly deps: ModelDependencies
    readonly manager: SessionManager
    readonly log: string
    readonly cwd: string
    readonly asserts: Parameters<PermissionAssert>[0][]
    readonly traces: { event: string; data: Record<string, unknown> }[]
    /** The watch the deps use; set with the `steer` option. */
    readonly steers: SteerWatch | undefined
    /** Lets the fake's `wait:<name>` step go on. */
    release(name: string): void
}

function harness(
    t: TestContext,
    options: {
        env?: Record<string, string>
        idleTimeout?: number
        context?: Partial<SessionContext>
        assert?: PermissionAssert
        /** Gives the model a `SteerWatch` with this confirmation delay (ms). */
        steer?: { confirmDelay: number; handoverGrace?: number }
        compactAt?: number
    } = {},
): Harness {
    const dir = tempDir()
    const log = join(dir, "agy.log")
    const cwd = join(dir, "project")
    const gates = join(dir, "gates")
    mkdirSync(cwd)
    mkdirSync(gates)
    const manager = new SessionManager({ idleTimeout: options.idleTimeout ?? 0 })
    const asserts: Parameters<PermissionAssert>[0][] = []
    const traces: Harness["traces"] = []
    const steers = options.steer ? new SteerWatch({ confirmDelay: options.steer.confirmDelay }) : undefined
    const deps: ModelDependencies = {
        manager,
        launch: fakeLaunch(log, cwd, { FAKE_AGY_GATES: gates, ...options.env }),
        clientVersion: "test",
        handoffLimit: 10_000,
        showTools: true,
        stopTimings: { graceful: 300, terminate: 300 },
        cancelGrace: 300,
        ...(steers ? { steers } : {}),
        ...(options.steer?.handoverGrace !== undefined ? { handoverGrace: options.steer.handoverGrace } : {}),
        ...(options.compactAt !== undefined ? { compactAt: options.compactAt } : {}),
        trace: (event, data) => void traces.push({ event, data }),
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
    return { deps, manager, log, cwd, asserts, traces, steers, release: (name) => writeFileSync(join(gates, name), "") }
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
    assert.equal(init.params.protocolVersion, 2)
    assert.equal(init.params.clientInfo.name, "opencode-agy-acp")
    assert.equal(init.params.clientCapabilities.terminal, false)
    assert.deepEqual(init.params.clientCapabilities.fs, { readTextFile: true, writeTextFile: false })
    const created = received(h.log, "session/new")[0]!
    assert.equal(created.params.cwd, h.cwd)
    assert.equal(created.params._meta, undefined, "no agent prompt or instructions: nothing appended")
    const config = received(h.log, "session/set_config_option").map((entry) => [entry.params.configId, entry.params.value])
    // The fake starts on gemini-4-neon: the model is sent all the same.
    assert.deepEqual(config, [["model", "gemini-4-neon"], ["thought_level", "low"]])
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
    // ses_b: neon is the fake's default model and high its default level: only the model is sent, as always.
    assert.deepEqual(bySession, ["model=gemini-4-carbon", "model=gemini-4-neon"])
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
    // The model is sent for every turn; the effort was already low and is not set again.
    assert.deepEqual(received(h.log, "session/set_config_option").map((entry) => entry.params.configId), ["model", "thought_level", "model"])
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
    const result = parts.find((part) => part.type === "tool-result") as unknown as { isError: boolean; result: unknown }
    assert.deepEqual(result.result, { type: "text", value: "answer=allow" })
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

test("aborting a turn sends session/cancel, ends the stream, and restarts agy; the next turn resumes the conversation", async (t) => {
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
    // Without waiting for another turn, so nothing of the stopped turn runs on.
    await waitFor(() => !h.manager.get("ses_c"), 3000, "the process of the cancelled turn to stop")
    const next = await collect((await model.doStream(call([user("SLOW"), assistant("working"), user("after")], headers("ses_c")))).stream)
    assert.equal(textOf(next as never), "echo: after")
    const [first, second] = received(h.log, "session/prompt")
    assert.notEqual(first!.pid, second!.pid)
    assert.deepEqual(received(h.log, "session/resume").map((entry) => entry.params.sessionId), [first!.params.sessionId])
    assert.equal(second!.params.prompt.length, 1, "no handoff: agy still has the conversation")
})

/** Runs one turn and returns its parts, with the error part's error if there is one. */
async function turn(h: Harness, session: string, prompt: unknown[], deps: Partial<ModelDependencies> = {}) {
    const { stream } = await createLanguageModel("gemini-4-neon", { ...h.deps, ...deps }).doStream(call(prompt, headers(session)))
    const parts = (await collect(stream)) as Part[]
    return { parts, text: textOf(parts as never), error: parts.find((part) => part.type === "error")?.error as (Error & { code?: string }) | undefined }
}

test("a turn agy ends normally although the model call failed is reported as an error", async (t) => {
    const db = tempDir()
    const h = harness(t, { env: { FAKE_AGY_DB: db } })
    const quota = 'RESOURCE_EXHAUSTED (code 429): out of quota\n{"reason": "QUOTA_EXHAUSTED", "quotaResetDelay": "2h0m0s"}'
    const failed = await turn(h, "ses_q", [user(`FAIL ${quota.replace("\n", " ")}`)], { conversations: db })
    assert.equal(failed.error?.name, "AgyTurnError")
    assert.equal(failed.error?.code, "QUOTA_EXHAUSTED")
    assert.match(failed.error!.message, /quota reached; it resets at /)
    assert.ok(!failed.parts.some((part) => part.type === "finish"), "the turn does not finish as a success")
    // The error step of the earlier turn does not fail the next one, and the conversation goes on in the same process.
    const next = await turn(h, "ses_q", [user("x"), assistant("⚠ failed"), user("again")], { conversations: db })
    assert.equal(next.error, undefined)
    assert.equal(next.text, "echo: again")
    assert.equal(received(h.log, "initialize").length, 1)
})

test("a failure in agy's saved history starts a new agy session with a handoff", async (t) => {
    const db = tempDir()
    const h = harness(t, { env: { FAKE_AGY_DB: db } })
    const failed = await turn(h, "ses_b", [user("FAIL mediaresolve: request inline media budget exceeded")], { conversations: db })
    assert.equal(failed.error?.code, "BROKEN_HISTORY")
    const next = await turn(h, "ses_b", [user("remember PLUM"), assistant("ok"), user("again")], { conversations: db })
    assert.equal(next.text, "echo: again")
    assert.equal(received(h.log, "session/resume").length, 0)
    assert.equal(received(h.log, "session/new").length, 2)
    assert.match(received(h.log, "session/prompt")[1]!.params.prompt[0].text, /^<conversation_handoff>[\s\S]*remember PLUM/)
})

test("without a session database a turn is judged by agy's answer alone", async (t) => {
    const h = harness(t)
    const result = await turn(h, "ses_nodb", [user("FAIL anything")], { conversations: tempDir() })
    assert.equal(result.error, undefined)
    assert.equal(result.parts.at(-1)!.finishReason.unified, "stop")
})

test("a silent turn is stopped with an error, and agy restarts", async (t) => {
    const h = harness(t)
    const silent = await turn(h, "ses_s", [user("SILENT")], { inactivityTimeout: 200 })
    assert.equal(silent.error?.name, "AgyInactiveError")
    assert.match(silent.error!.message, /sent nothing for 1 minute/)
    assert.equal(received(h.log, "session/cancel").length, 1)
    const next = await turn(h, "ses_s", [user("SILENT"), assistant("working"), user("after")])
    assert.equal(next.text, "echo: after")
    assert.equal(received(h.log, "initialize").length, 2)
})

test("a silent turn whose reply is complete in the session database ends normally", async (t) => {
    const db = tempDir()
    const h = harness(t, { env: { FAKE_AGY_DB: db } })
    const result = await turn(h, "ses_sd", [user("SILENT DONE")], { inactivityTimeout: 200, conversations: db })
    assert.equal(result.error, undefined)
    assert.deepEqual(result.parts.at(-1)!.finishReason, { unified: "stop", raw: "end_turn" })
})

test("a running tool or an open permission question is not silence", async (t) => {
    const h = harness(t, { assert: async () => void (await pause(600)) })
    const tool = await turn(h, "ses_w1", [user("STEPS tool:t1 sleep:600 done:t1")], { inactivityTimeout: 200 })
    assert.equal(tool.error, undefined)
    const question = await turn(h, "ses_w2", [user("PERMISSION execute ls")], { inactivityTimeout: 200 })
    assert.equal(question.text, "permission: allow")
    assert.equal(received(h.log, "session/cancel").length, 0)
})

test("text agy sends after its turn is delivered on its own, or starts the next turn's reply", async (t) => {
    const late: [string, string][] = []
    const h = harness(t)
    const deps = { onLateReply: (sessionID: string, text: string) => void late.push([sessionID, text]) }
    assert.equal((await turn(h, "ses_l", [user("LATE the build is done")], deps)).text, "ended")
    await waitFor(() => late.length > 0, 5000, "the late reply")
    assert.deepEqual(late, [["ses_l", "the build is done"]])

    // The user writes before the late reply was delivered.
    await turn(h, "ses_l", [user("a"), assistant("ended"), user("LATE second one")], deps)
    await waitFor(() => readLog(h.log).filter((entry) => entry.event === "late-sent").length === 2, 3000, "the second late reply")
    await pause(50)
    assert.equal((await turn(h, "ses_l", [user("a"), assistant("ended"), user("next")], deps)).text, "second one\n\necho: next")
    await pause(2200)
    assert.equal(late.length, 1, "it is shown once")

    // OpenCode delivers the late reply together with a new message.
    const both = await turn(h, "ses_l", [assistant("ended"), user(lateReplyMessage("third one")), user("more")], deps)
    assert.equal(both.text, "third one\n\necho: more")
    assert.deepEqual(received(h.log, "session/prompt").at(-1)!.params.prompt, [{ type: "text", text: "more" }])
})

test("agy's file reads are served after OpenCode's read rules allow them", async (t) => {
    const h = harness(t, {
        assert: async (input) => {
            if (input.resources.includes("secret.txt")) throw new Error("denied by rule")
        },
    })
    writeFileSync(join(h.cwd, "note.txt"), "PLUM")
    writeFileSync(join(h.cwd, "secret.txt"), "hidden")
    assert.equal((await turn(h, "ses_r1", [user(`READ ${join(h.cwd, "note.txt")}`)])).text, "content: PLUM")
    assert.match((await turn(h, "ses_r2", [user(`READ ${join(h.cwd, "secret.txt")}`)])).text, /^error: Reading .*secret\.txt was not permitted$/)
    assert.deepEqual(h.asserts.map(({ sessionID, action, resources }) => ({ sessionID, action, resources })), [
        { sessionID: "ses_r1", action: "read", resources: ["note.txt"] },
        { sessionID: "ses_r2", action: "read", resources: ["secret.txt"] },
    ])
})

test("agy that does not answer at startup is stopped after the startup timeout", async (t) => {
    for (const method of ["initialize", "authenticate", "session/new"]) {
        const h = harness(t, { env: { FAKE_AGY_HANG: method } })
        await assert.rejects(turn(h, "ses_hang", [user("x")], { startupTimeout: 400, authMethod: "oauth-personal" }), new RegExp(`did not answer ${method}`))
        const pid = readLog(h.log).find((entry) => entry.event === "start")!.pid
        await waitFor(() => !pidAlive(pid), 3000, "agy to exit")
    }
})

test("the configured sign-in method is selected before the session opens, if agy offers it", async (t) => {
    const h = harness(t)
    await turn(h, "ses_a1", [user("x")], { authMethod: "oauth-personal" })
    assert.deepEqual(received(h.log).slice(0, 3).map((entry) => entry.method), ["initialize", "authenticate", "session/new"])
    assert.deepEqual(received(h.log, "authenticate")[0]!.params, { methodId: "oauth-personal" })
    await turn(h, "ses_a2", [user("x")], { authMethod: "not-offered" })
    await turn(h, "ses_a3", [user("x")], { authMethod: false })
    assert.equal(received(h.log, "authenticate").length, 1)
    const failing = harness(t, { env: { FAKE_AGY_AUTHENTICATE: "fail" } })
    await assert.rejects(turn(failing, "ses_a4", [user("x")], { authMethod: "oauth-personal" }), /not signed in \(sign-in expired\)/)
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

test("an agy session that was opened but got no prompt still gets the handoff", async (t) => {
    const history = [user("remember PLUM"), assistant("noted PLUM"), user("what word?")]
    const handoff = (h: Harness) => received(h.log, "session/prompt")[0]!.params.prompt[0].text
    // The first turn asks for a model agy does not offer.
    const unknown = harness(t)
    await assert.rejects(Promise.resolve(createLanguageModel("no-such-model", unknown.deps).doStream(call(history, headers("ses_e1")))), /does not offer/)
    await turn(unknown, "ses_e1", history)
    assert.match(handoff(unknown), /^<conversation_handoff>[\s\S]*remember PLUM/)
    assert.equal(received(unknown.log, "session/new").length, 1, "in the same agy session")

    // The first turn is interrupted while agy starts, and its process has stopped by the next one.
    const aborted = harness(t, { idleTimeout: 100 })
    const model = createLanguageModel("gemini-4-neon", aborted.deps)
    await collect((await model.doStream(call(history, headers("ses_e2"), AbortSignal.abort()))).stream)
    assert.equal(received(aborted.log, "session/prompt").length, 0)
    await waitFor(() => !aborted.manager.get("ses_e2"), 3000, "the idle process to stop")
    await turn(aborted, "ses_e2", history)
    assert.match(handoff(aborted), /^<conversation_handoff>[\s\S]*remember PLUM/)
    // From then on agy has the conversation.
    await turn(aborted, "ses_e2", [...history, assistant("PLUM"), user("thanks")])
    assert.deepEqual(received(aborted.log, "session/prompt")[1]!.params.prompt, [{ type: "text", text: "thanks" }])
})

test("closing, or deleting the session, also stops an agy that is still starting", async (t) => {
    for (const [stop, reason] of [["closeAll", /shutting down/], ["forget", /session was deleted/]] as const) {
        const h = harness(t, { env: { FAKE_AGY_HANG: "initialize" } })
        const failed = assert.rejects(turn(h, "ses_z", [user("x")]), reason)
        // A second turn that waits for the first must not start another one afterwards.
        const queued = assert.rejects(turn(h, "ses_z", [user("y")]), reason)
        await waitFor(() => readLog(h.log).some((entry) => entry.event === "start"), 3000, "agy to start")
        const { pid } = readLog(h.log)[0]!
        await (stop === "closeAll" ? h.manager.closeAll() : h.manager.forget("ses_z"))
        assert.equal(pidAlive(pid), false, stop)
        await Promise.all([failed, queued])
        assert.equal(readLog(h.log).filter((entry) => entry.event === "start").length, 1)
    }
})

test("an agy that does not start is stopped with the configured timings", async (t) => {
    const h = harness(t, { env: { FAKE_AGY_HANG: "initialize", FAKE_AGY_IGNORE_EOF: "1", FAKE_AGY_IGNORE_TERM: "1" } })
    const started = Date.now()
    await assert.rejects(turn(h, "ses_y", [user("x")], { startupTimeout: 300 }), /did not answer initialize/)
    // 300 ms startup, 300 ms after EOF and 300 ms after SIGTERM; the defaults take 3.5 s.
    assert.ok(Date.now() - started < 2500, `took ${Date.now() - started} ms`)
})

test("a handed-over turn that ends after the idle timeout does not keep its process", async (t) => {
    const h = harness(t, { idleTimeout: 100, steer: { confirmDelay: 30, handoverGrace: 600 } })
    const model = createLanguageModel("gemini-4-neon", h.deps)
    const first = drain((await model.doStream(call([user("STEPS text:a think:t wait:g1 text:b")], headers("ses_x")))).stream)
    await waitFor(() => stepsSeen(h.log).includes("think:t"), 3000, "the thought")
    h.steers!.observe(inbox("inb_1", "steer", "ses_x"))
    assert.equal((await first.parts).at(-1)!.finishReason.raw, "handover")
    await pause(250)
    assert.ok(h.manager.get("ses_x"), "the turn still runs")
    h.release("g1")
    await waitFor(() => !h.manager.get("ses_x"), 3000, "the idle process to stop")
    assert.equal(received(h.log, "session/cancel").length, 0)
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

// --- A message sent while the turn runs: the handover ---

const inbox = (inboxID: string, delivery: string, sessionID: string, type = "user") => ({
    type: "session.inbox.enqueued",
    data: { sessionID, inboxID, item: { type, payload: {}, delivery } },
})
const promoted = (inboxID: string, sessionID: string) => ({ type: "session.inbox.delivered", data: { sessionID, inboxID } })
const withdrawn = (inboxID: string, sessionID: string) => ({ type: "session.inbox.cancelled", data: { sessionID, inboxID } })
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

type Part = Record<string, any>

/** Reads a stream to its end in the background and says whether it has ended. */
function drain(stream: ReadableStream<unknown>): { state: { ended: boolean }; parts: Promise<Part[]> } {
    const state = { ended: false }
    const parts = collect(stream).then((all) => {
        state.ended = true
        return all as Part[]
    })
    return { state, parts }
}

const toolIds = (parts: readonly Part[], type: "tool-call" | "tool-result") => parts.filter((part) => part.type === type).map((part) => part.toolCallId)

test("a steer message due while a tool runs hands the turn over once the tool settles, and the next call continues the same agy turn", async (t) => {
    const h = harness(t, { steer: { confirmDelay: 30 } })
    const model = createLanguageModel("gemini-4-neon", h.deps)
    const script = "STEPS text:a tool:t1 wait:g1 done:t1 text:b wait:g2 text:c"
    const first = drain((await model.doStream(call([user(script)], headers("ses_h")))).stream)
    await waitFor(() => stepsSeen(h.log).includes("tool:t1"), 3000, "the tool call")
    h.steers!.observe(inbox("inb_1", "steer", "ses_h"))
    await pause(150)
    assert.equal(first.state.ended, false, "a tool call is in flight: the message cannot end yet")
    h.release("g1")
    const parts1 = await first.parts

    // Stream 1 ends cleanly: a normal stop, nothing reported as unfinished, the tool call and its result both in it.
    assert.deepEqual(parts1.at(-1)!.finishReason, { unified: "stop", raw: "handover" })
    assert.equal(parts1.at(-1)!.usage.inputTokens.total, undefined, "no usage is reported for the handed-over message")
    assert.deepEqual(toolIds(parts1, "tool-call"), ["t1"])
    assert.deepEqual(toolIds(parts1, "tool-result"), ["t1"])
    assert.ok(!parts1.some((part) => part.type === "tool-result" && /Not finished/.test(String(part.result))))
    assert.equal(textOf(parts1 as never), "a")
    const session = h.manager.get("ses_h")!
    assert.deepEqual(
        h.traces.filter((entry) => entry.event === "turn.handover").map((entry) => entry.data),
        [{ sessionID: "ses_h", acpSessionId: session.id }],
    )
    assert.equal(received(h.log, "session/cancel").length, 0, "agy was not cancelled")

    // OpenCode promotes the message and calls again: only the new text goes to agy, and it steers the running turn.
    h.steers!.observe(promoted("inb_1", "ses_h"))
    const second = drain((await model.doStream(call([user(script), assistant("a"), user("steer text")], headers("ses_h")))).stream)
    await waitFor(() => steersSeen(h.log) === 1, 3000, "agy to take the steering")
    h.release("g2")
    const parts2 = await second.parts
    assert.deepEqual(parts2.at(-1)!.finishReason, { unified: "stop", raw: "end_turn" })
    // The usage of the whole turn: the answer to the first request (40/4) and the end of the turn (100/20).
    assert.equal(parts2.at(-1)!.usage.inputTokens.noCache, 140)
    assert.equal(parts2.at(-1)!.usage.outputTokens.total, 24)

    const prompts = received(h.log, "session/prompt")
    assert.deepEqual(prompts.map((entry) => entry.params.prompt), [[{ type: "text", text: script }], [{ type: "text", text: "steer text" }]])
    assert.equal(received(h.log, "session/cancel").length, 0)
    assert.equal(received(h.log, "session/new").length, 1)
    assert.equal(h.manager.get("ses_h"), session, "the same agy session")
    assert.ok(readLog(h.log).some((entry) => (entry as { event: string; text?: string }).event === "steer" && (entry as { text?: string }).text === "steer text"))

    // Nothing lost or repeated across the two messages.
    const emitted = script.split(" ").filter((step) => step.startsWith("text:")).map((step) => step.slice(5)).join("") + "steered: steer text"
    assert.equal(textOf(parts1 as never) + textOf(parts2 as never), emitted)
    assert.deepEqual([...toolIds(parts1, "tool-call"), ...toolIds(parts2, "tool-call")], ["t1"])
    assert.deepEqual([...toolIds(parts1, "tool-result"), ...toolIds(parts2, "tool-result")], ["t1"])
})

test("a steer message due while nothing runs ends the message at once", async (t) => {
    const h = harness(t, { steer: { confirmDelay: 30 } })
    const model = createLanguageModel("gemini-4-neon", h.deps)
    const first = drain((await model.doStream(call([user("STEPS text:a think:t wait:g1 text:b")], headers("ses_q")))).stream)
    await waitFor(() => stepsSeen(h.log).includes("think:t"), 3000, "the thought")
    await pause(50)
    h.steers!.observe(inbox("inb_1", "steer", "ses_q", "synthetic"))
    const parts1 = await first.parts
    assert.equal(parts1.at(-1)!.finishReason.raw, "handover")
    // A turn that ends by itself meanwhile is picked up by the next call.
    h.release("g1")
    await waitFor(() => readLog(h.log).some((entry) => entry.event === "turn-end"), 3000, "the turn to end")
    h.steers!.observe(promoted("inb_1", "ses_q"))
    const parts2 = await collect((await model.doStream(call([user("STEPS text:a think:t wait:g1 text:b"), assistant("a"), user("more")], headers("ses_q")))).stream)
    assert.equal(textOf(parts2 as never), "bsteered: no steeringecho: more")
    assert.equal((parts2.at(-1) as Part).usage.inputTokens.noCache, 200)
})

test("a steer message sent while agy starts hands the turn over like a later one", async (t) => {
    const h = harness(t, { steer: { confirmDelay: 30 } })
    // The message arrives before the agy session exists, and with it before the turn's watch.
    const resolveContext: ModelDependencies["resolveContext"] = async (...args) => {
        h.steers!.observe(inbox("inb_1", "steer", "ses_early"))
        await pause(100)
        return h.deps.resolveContext(...args)
    }
    const model = createLanguageModel("gemini-4-neon", { ...h.deps, resolveContext })
    const parts = (await drain((await model.doStream(call([user("STEPS tool:t1 done:t1 wait:g1 text:b")], headers("ses_early")))).stream).parts) as Part[]
    assert.equal(parts.at(-1)!.finishReason.raw, "handover")
    assert.deepEqual(toolIds(parts, "tool-result"), ["t1"])
})

test("a message with reasoning alone is not handed over: OpenCode would take it for an empty reply", async (t) => {
    const h = harness(t, { steer: { confirmDelay: 30 } })
    const model = createLanguageModel("gemini-4-neon", h.deps)
    const first = drain((await model.doStream(call([user("STEPS think:t wait:g1 tool:t1 done:t1 wait:g2")], headers("ses_v")))).stream)
    await waitFor(() => stepsSeen(h.log).includes("think:t"), 3000, "the thought")
    h.steers!.observe(inbox("inb_1", "steer", "ses_v"))
    await pause(150)
    assert.equal(first.state.ended, false, "nothing visible yet")
    h.release("g1")
    const parts = await first.parts
    assert.equal(parts.at(-1)!.finishReason.raw, "handover")
    assert.deepEqual(toolIds(parts, "tool-result"), ["t1"])
})

test("a text agy is writing is not cut in two: a final report stays in one message", async (t) => {
    const h = harness(t, { steer: { confirmDelay: 30 } })
    const model = createLanguageModel("gemini-4-neon", h.deps)
    const first = drain((await model.doStream(call([user("STEPS text:re wait:g1 text:port")], headers("ses_t")))).stream)
    await waitFor(() => stepsSeen(h.log).includes("text:re"), 3000, "the start of the report")
    h.steers!.observe(inbox("inb_1", "steer", "ses_t"))
    await pause(150)
    assert.equal(first.state.ended, false)
    h.release("g1")
    const parts = await first.parts
    assert.equal(parts.at(-1)!.finishReason.raw, "end_turn")
    assert.equal(textOf(parts as never), "reportsteered: no steering")
})

test("agy's commands know their OpenCode session", async (t) => {
    const h = harness(t, { env: { OPENCODE_SESSION_ID: "ses_of_the_service" } })
    await turn(h, "ses_env1", [user("x")])
    await turn(h, "ses_env2", [user("x")])
    const starts = readLog(h.log).filter((entry) => entry.event === "start")
    assert.deepEqual(starts.map((entry) => entry.opencodeSession), ["ses_env1", "ses_env2"])
})

test("without a due steer message the turn runs as before, in one message", async (t) => {
    const h = harness(t, { steer: { confirmDelay: 30 } })
    const model = createLanguageModel("gemini-4-neon", h.deps)
    const first = drain((await model.doStream(call([user("STEPS text:a tool:t1 wait:g1 done:t1 text:b")], headers("ses_n")))).stream)
    await waitFor(() => stepsSeen(h.log).includes("tool:t1"), 3000, "the tool call")
    // A queued message waits for the turn's end; a compaction or a move is not a message.
    h.steers!.observe(inbox("inb_q", "queue", "ses_n"))
    h.steers!.observe(inbox("inb_c", "steer", "ses_n", "compaction"))
    await pause(150)
    assert.equal(first.state.ended, false)
    h.release("g1")
    const parts = await first.parts
    assert.deepEqual(parts.at(-1)!.finishReason, { unified: "stop", raw: "end_turn" })
    assert.equal(textOf(parts as never), "absteered: no steering")
    assert.deepEqual(toolIds(parts, "tool-result"), ["t1"])
    assert.equal(received(h.log, "session/prompt").length, 1)
    assert.equal(h.traces.filter((entry) => entry.event === "turn.handover").length, 0)
})

test("a steer message delivered or cancelled before the confirmation delay causes no handover", async (t) => {
    const h = harness(t, { steer: { confirmDelay: 150 } })
    const model = createLanguageModel("gemini-4-neon", h.deps)
    const first = drain((await model.doStream(call([user("STEPS text:a think:t wait:g1 text:b")], headers("ses_d")))).stream)
    await waitFor(() => stepsSeen(h.log).includes("think:t"), 3000, "the thought")
    h.steers!.observe(inbox("inb_1", "steer", "ses_d"))
    h.steers!.observe(inbox("inb_2", "steer", "ses_d"))
    await pause(20)
    h.steers!.observe(promoted("inb_1", "ses_d"))
    h.steers!.observe(withdrawn("inb_2", "ses_d"))
    await pause(300)
    assert.equal(first.state.ended, false)
    h.release("g1")
    const parts = await first.parts
    assert.deepEqual(parts.at(-1)!.finishReason, { unified: "stop", raw: "end_turn" })
    assert.equal(textOf(parts as never), "absteered: no steering")
    assert.equal(received(h.log, "session/prompt").length, 1)
})

test("a steer message of another session does not hand over this turn", async (t) => {
    const h = harness(t, { steer: { confirmDelay: 30 } })
    const model = createLanguageModel("gemini-4-neon", h.deps)
    const first = drain((await model.doStream(call([user("STEPS text:a think:t wait:g1 text:b")], headers("ses_o")))).stream)
    await waitFor(() => stepsSeen(h.log).includes("think:t"), 3000, "the thought")
    h.steers!.observe(inbox("inb_1", "steer", "ses_other"))
    await pause(120)
    assert.equal(first.state.ended, false)
    h.release("g1")
    assert.equal((await first.parts).at(-1)!.finishReason.raw, "end_turn")
})

test("/compact is not sent while a handed-over turn is carried", async (t) => {
    const h = harness(t, { steer: { confirmDelay: 30 }, compactAt: 1000 })
    const model = createLanguageModel("gemini-4-neon", h.deps)
    const script = "STEPS used:5000 text:a think:t wait:g1 text:b"
    const first = drain((await model.doStream(call([user(script)], headers("ses_k")))).stream)
    await waitFor(() => stepsSeen(h.log).includes("think:t"), 3000, "the thought")
    await pause(50)
    h.steers!.observe(inbox("inb_1", "steer", "ses_k"))
    assert.equal((await first.parts).at(-1)!.finishReason.raw, "handover")
    h.steers!.observe(promoted("inb_1", "ses_k"))

    // The conversation is over the threshold, but the turn is still running in agy.
    const second = drain((await model.doStream(call([user(script), assistant("a"), user("steer text")], headers("ses_k")))).stream)
    await waitFor(() => steersSeen(h.log) === 1, 3000, "agy to take the steering")
    h.release("g1")
    const parts2 = await second.parts
    assert.equal(textOf(parts2 as never), "bsteered: steer text")
    assert.deepEqual(received(h.log, "session/prompt").map((entry) => entry.params.prompt[0].text), [script, "steer text"])
    assert.equal(h.traces.filter((entry) => entry.event === "compact").length, 0)
})

test("an interrupt before the next message sends its prompt cancels the carried agy turn at once", async (t) => {
    // The handover grace is far away: only the interrupt can cancel in time.
    const h = harness(t, { steer: { confirmDelay: 30, handoverGrace: 30_000 } })
    const model = createLanguageModel("gemini-4-neon", h.deps)
    const script = "STEPS text:a think:t wait:never"
    const first = drain((await model.doStream(call([user(script)], headers("ses_i")))).stream)
    await waitFor(() => stepsSeen(h.log).includes("think:t"), 3000, "the thought")
    await pause(50)
    h.steers!.observe(inbox("inb_1", "steer", "ses_i"))
    assert.equal((await first.parts).at(-1)!.finishReason.raw, "handover")
    assert.equal(received(h.log, "session/cancel").length, 0)

    // OpenCode starts the next call, but the user interrupts before the prompt can be sent.
    h.steers!.observe(promoted("inb_1", "ses_i"))
    const abort = new AbortController()
    abort.abort()
    const second = await model.doStream(call([user(script), assistant("a"), user("steer text")], headers("ses_i"), abort.signal))
    await collect(second.stream)
    await waitFor(() => received(h.log, "session/cancel").length === 1, 2000, "session/cancel")
    assert.equal(received(h.log, "session/prompt").length, 1, "agy never received the second prompt")
})

test("the steer watch is stopped when the stream ends, fails to start, or is cancelled", async (t) => {
    const h = harness(t)
    let started = 0
    let stopped = 0
    const spy = {
        watch: () => {
            started += 1
            return { due: false, stop: () => void (stopped += 1) }
        },
    } as unknown as SteerWatch
    const model = createLanguageModel("gemini-4-neon", { ...h.deps, steers: spy })

    await collect((await model.doStream(call([user("hi")], headers("ses_w1")))).stream)
    assert.deepEqual([started, stopped], [1, 1])

    // A model agy does not offer: configuring the session fails after the watch started.
    const unknown = createLanguageModel("no-such-model", { ...h.deps, steers: spy })
    await assert.rejects(Promise.resolve(unknown.doStream(call([user("hi")], headers("ses_w2")))), /does not offer/)
    assert.deepEqual([started, stopped], [2, 2])

    const { stream } = await model.doStream(call([user("SLOW")], headers("ses_w3")))
    const reader = stream.getReader()
    for (;;) {
        const { value } = await reader.read()
        if (value?.type === "text-delta") break
    }
    await reader.cancel()
    // Stopped at once, not only when agy ends the cancelled turn.
    assert.deepEqual([started, stopped], [3, 3])
})
