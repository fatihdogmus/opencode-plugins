import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import plugin from "../index.ts"
import { liveProcessCount } from "../src/agy-process.ts"
import type { AgyModel } from "../src/catalog.ts"
import { HEADERS } from "../src/language-model.ts"
import { PROVIDER_NAME, PROVIDER_PACKAGE, setup } from "../src/plugin.ts"
import { collect, FAKE_AGY, keepAlive, pidAlive, readLog, received, stepsSeen, tempDir, textOf, waitFor } from "./helpers.ts"

type Callback = (input: any) => unknown

interface FakeContext {
    readonly ctx: Plugin.Context
    readonly hooks: Map<string, { callback: Callback; options?: { providerID?: string } }>
    readonly providers: { info: any; models: any[] }[]
    readonly storage: Map<string, unknown>
    readonly asserts: any[]
    /** The messages the plugin added to sessions. */
    readonly synthetic: any[]
    /** The options of every `event.subscribe` call. */
    readonly subscriptions: { types?: string[]; signal?: AbortSignal }[]
    /** Sends an event to the open subscriptions. */
    push(event: unknown): void
    /** Number of subscription loops that have finished. */
    ended: number
    reloads: number
    disposed: number
}

function fakeContext(input: {
    directory: string
    options?: Record<string, unknown>
    session?: Record<string, unknown>
    agent?: Record<string, unknown>
    worktrees?: string[]
    messages?: unknown[]
    deny?: (input: any) => boolean
    /** `event.subscribe` throws, or returns a stream that ends at once. */
    events?: "throw" | "end"
    /** The session hook whose registration fails. */
    failingHook?: string
    storageFails?: boolean
}): FakeContext {
    const hooks: FakeContext["hooks"] = new Map()
    const storage = new Map<string, unknown>()
    const queue: unknown[] = []
    let wake: (() => void) | undefined
    const state: FakeContext = {
        hooks,
        providers: [],
        storage,
        asserts: [],
        synthetic: [],
        subscriptions: [],
        push: (event) => {
            queue.push(event)
            wake?.()
        },
        ended: 0,
        reloads: 0,
        disposed: 0,
        ctx: undefined as never,
    }
    const registration = () => ({ dispose: async () => void (state.disposed += 1) })
    let transform: Callback | undefined
    const runTransform = () => {
        state.providers.length = 0
        transform?.({ add: (entry: any) => state.providers.push(entry) })
    }
    const ctx = {
        options: input.options ?? {},
        location: { directory: input.directory, project: { id: "proj", directory: input.directory, canonical: input.directory } },
        storage: {
            get: async (key: string) => storage.get(key),
            set: async (key: string, value: unknown) => {
                if (input.storageFails) throw new Error("disk full")
                storage.set(key, value)
            },
        },
        provider: {
            transform: async (callback: Callback) => {
                transform = callback
                runTransform()
                return registration()
            },
            reload: async () => {
                state.reloads += 1
                runTransform()
            },
        },
        aisdk: {
            hook: async (name: string, callback: Callback, options?: { providerID?: string }) => {
                hooks.set(`aisdk.${name}`, { callback, ...(options ? { options } : {}) })
                return registration()
            },
        },
        session: {
            hook: async (name: string, callback: Callback, options?: { providerID?: string }) => {
                if (name === input.failingHook) throw new Error("hook refused")
                hooks.set(`session.${name}`, { callback, ...(options ? { options } : {}) })
                return registration()
            },
            get: async ({ sessionID }: { sessionID: string }) => ({
                id: sessionID,
                projectID: "proj",
                location: { directory: input.directory },
                ...input.session,
            }),
            context: async () => input.messages ?? [],
            synthetic: async (message: any) => void state.synthetic.push(message),
        },
        event: {
            subscribe: (options: { types?: string[]; signal?: AbortSignal }) => {
                if (input.events === "throw") throw new Error("no event stream")
                state.subscriptions.push(options)
                return {
                    async *[Symbol.asyncIterator]() {
                        try {
                            while (input.events !== "end" && !options.signal?.aborted) {
                                if (queue.length > 0) yield queue.shift()
                                else {
                                    await new Promise<void>((resolve) => {
                                        wake = resolve
                                        options.signal?.addEventListener("abort", () => resolve(), { once: true })
                                    })
                                }
                            }
                        } finally {
                            state.ended += 1
                        }
                    },
                }
            },
        },
        agent: { get: async () => ({ location: { directory: input.directory }, data: input.agent ?? {} }) },
        worktree: { list: async () => (input.worktrees ?? []).map((directory) => ({ directory })) },
        permission: {
            assert: async (request: any) => {
                state.asserts.push(request)
                if (input.deny?.(request)) throw new Error("denied by rule")
            },
        },
    }
    ;(state as { ctx: unknown }).ctx = ctx
    return state
}

const run = async (state: FakeContext, name: string, event: any) => {
    await state.hooks.get(name)!.callback(event)
    return event
}

/** An `agy` executable that runs the fake. */
function fakeAgyBin(dir: string): string {
    const bin = join(dir, "agy")
    writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_AGY}" "$@"\n`)
    chmodSync(bin, 0o755)
    return bin
}

function withEnv(t: TestContext, values: Record<string, string>): void {
    const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]))
    Object.assign(process.env, values)
    t.after(() => {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        }
    })
}

const never = () => new Promise<AgyModel[]>(() => {})

test("the package exports a V2 plugin with the agy-acp id", () => {
    assert.equal(plugin.id, "agy-acp")
    assert.equal(typeof plugin.setup, "function")
})

test("setup registers the agy provider with variant models and provider-scoped hooks", async (t) => {
    const state = fakeContext({ directory: tempDir() })
    const cleanup = await setup(state.ctx, { readModels: never })
    t.after(cleanup)
    assert.equal(state.providers.length, 1)
    const { info, models } = state.providers[0]!
    assert.deepEqual(info, { id: "agy", name: PROVIDER_NAME, activation: "enabled", package: PROVIDER_PACKAGE })
    assert.match(info.package, /^aisdk:/)
    const neon = models.find((model) => model.id === "gemini-4-neon")
    assert.deepEqual(neon.variants.map((variant: { id: string }) => variant.id), ["high", "xhigh", "medium", "low"])
    assert.ok(models.some((model) => model.id === "claude-opus-5-5"))
    for (const name of ["aisdk.sdk", "aisdk.language", "session.context", "session.model.request", "session.title", "session.compaction", "session.retry"]) {
        assert.deepEqual(state.hooks.get(name)?.options, { providerID: "agy" }, name)
    }
})

test("a model OpenCode cached from a disposed instance runs its turns on the instance that replaced it", async (t) => {
    const root = tempDir()
    withEnv(t, { FAKE_AGY_LOG: join(root, "agy.log") })
    t.after(keepAlive())
    const start = async (directory: string) => {
        const state = fakeContext({ directory, options: { agyPath: fakeAgyBin(root) } })
        return { state, cleanup: await setup(state.ctx, { readModels: never, stopTimings: { graceful: 300, terminate: 300 } }) }
    }
    const say = async (model: any, text: string) => {
        const prompt = [{ role: "user", content: [{ type: "text", text }] }]
        return textOf((await collect((await model.doStream({ prompt, headers: { [HEADERS.session]: "ses_1" } })).stream)) as never)
    }
    const old = await start(root)
    const cached = (await run(old.state, "aisdk.language", { model: { id: "gemini-4-neon" }, sdk: {}, options: {} })).language
    assert.equal(await say(cached, "one"), "echo: one")
    await old.cleanup()
    await assert.rejects(say(cached, "two"), /shutting down/, "nothing has replaced it")
    const next = await start(root)
    // The newest instance is that of another directory.
    const other = await start(tempDir())
    t.after(other.cleanup)
    const lastStart = () => readLog(join(root, "agy.log")).filter((entry) => entry.event === "start").at(-1)!
    assert.equal(await say(cached, "three"), "echo: three")
    assert.equal(lastStart().cwd, root, "the instance of the same directory")

    // Once its cleanup has begun, an instance starts no agy any more: the call goes to the one that is left.
    const { pid } = lastStart()
    const cleaned = next.cleanup()
    assert.equal(await say(cached, "four"), "echo: four")
    assert.notEqual(lastStart().pid, pid)
    assert.notEqual(lastStart().cwd, root)
    await cleaned
    const last = other.cleanup()
    await assert.rejects(say(cached, "five"), /shutting down/)
    await last
    assert.equal(liveProcessCount(), 0)
})

test("a setup that fails leaves no subscription, registration or instance behind", async (t) => {
    const directory = tempDir()
    const old = fakeContext({ directory })
    const cleanup = await setup(old.ctx, { readModels: never })
    const cached = (await run(old, "aisdk.language", { model: { id: "gemini-4-neon" }, sdk: {}, options: {} })).language
    await cleanup()
    const state = fakeContext({ directory, failingHook: "title", options: { agyPath: "/nonexistent/agy" } })
    await assert.rejects(setup(state.ctx, { readModels: never }), /hook refused/)
    assert.equal(state.subscriptions[0]!.signal?.aborted, true)
    assert.equal(state.ended, 1)
    assert.equal(state.disposed, 5, "the registrations before the failed one")
    // The failed instance is not taken for a replacement of the old one, whose own manager is closed.
    const prompt = [{ role: "user", content: [{ type: "text", text: "x" }] }]
    await assert.rejects(Promise.resolve(cached.doStream({ prompt, headers: { [HEADERS.session]: "ses_1" } })), /shutting down/)
})

test("deleting a session stops its agy", async (t) => {
    const { state, log, start } = await execution(t)
    await start("ses_gone", "hi")
    await start("ses_kept", "hi")
    const [gone, kept] = readLog(log).filter((entry) => entry.event === "start").map((entry) => entry.pid)
    state.push({ type: "session.deleted", data: { sessionID: "ses_gone" } })
    state.push({ type: "session.deleted", data: { sessionID: "ses_unknown" } })
    await waitFor(() => !pidAlive(gone!), 3000, "agy to exit")
    assert.equal(pidAlive(kept!), true)
})

test("text of a handed-over turn that agy ended is delivered when the execution ends, but not after an interrupt", async (t) => {
    const { state, log, start, steer, gate } = await execution(t)
    for (const [index, type] of (["succeeded", "interrupted"] as const).entries()) {
        const session = `ses_${type}`
        const parts = start(session, `STEPS text:a think:t wait:g${index} text:b`)
        await waitFor(() => stepsSeen(log).filter((step) => step === "think:t").length === index + 1, 3000, "the thought")
        steer(session)
        assert.equal(((await parts).at(-1) as any).finishReason.raw, "handover")
        gate(`g${index}`)
        await waitFor(() => readLog(log).filter((entry) => entry.event === "turn-end").length === index + 1, 3000, "the turn to end")
        await new Promise((resolve) => setTimeout(resolve, 100))
        state.push({ type: `session.execution.${type}`, data: { sessionID: session } })
        await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.deepEqual(state.synthetic.map(({ sessionID, text }) => [sessionID, /bsteered: no steering/.test(text)]), [["ses_succeeded", true]])
    assert.equal(received(log, "session/cancel").length, 0)
})

test("the catalog is refreshed from agy, saved, and the provider reloaded", async (t) => {
    const state = fakeContext({ directory: tempDir() })
    const fresh: AgyModel[] = [
        { id: "gemini-5-zinc-low", name: "Gemini 5 Zinc (Low)" },
        { id: "gemini-5-zinc-high", name: "Gemini 5 Zinc (High)" },
    ]
    const cleanup = await setup(state.ctx, { readModels: async () => fresh })
    t.after(cleanup)
    await waitFor(() => state.reloads === 1, 2000, "the provider reload")
    assert.deepEqual(state.providers[0]!.models.map((model) => [model.id, model.variants.map((v: { id: string }) => v.id)]), [["gemini-5-zinc", ["low", "high"]]])
    assert.deepEqual((state.storage.get("catalog") as { models: AgyModel[] }).models, fresh)

    // A saved, recent catalog is used at once and agy is not asked again.
    const second = fakeContext({ directory: tempDir() })
    second.storage.set("catalog", { savedAt: Date.now(), models: fresh })
    let asked = 0
    const cleanupSecond = await setup(second.ctx, { readModels: async () => (asked++, fresh) })
    t.after(cleanupSecond)
    assert.equal(second.providers[0]!.models[0].id, "gemini-5-zinc")
    assert.equal(asked, 0)

    // A list that cannot be saved is used all the same.
    t.mock.method(console, "warn", () => {})
    const unsaved = fakeContext({ directory: tempDir(), storageFails: true })
    t.after(await setup(unsaved.ctx, { readModels: async () => fresh }))
    await waitFor(() => unsaved.reloads === 1, 2000, "the provider reload")
    assert.equal(unsaved.providers[0]!.models[0].id, "gemini-5-zinc")

    // One that arrives after the plugin was unloaded is dropped.
    const unloaded = fakeContext({ directory: tempDir() })
    let answer!: (models: AgyModel[]) => void
    await (await setup(unloaded.ctx, { readModels: () => new Promise((resolve) => (answer = resolve)) }))()
    answer(fresh)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual([unloaded.reloads, unloaded.storage.size], [0, 0])
})

test("model.request tags agy requests and refuses background generation; title, compaction and retry use no agy turn", async (t) => {
    const dir = tempDir()
    const state = fakeContext({ directory: dir, messages: [{ type: "user", text: "Refactor the parser\nplease" }] })
    const cleanup = await setup(state.ctx, { readModels: never })
    t.after(cleanup)
    const event = await run(state, "session.model.request", {
        sessionID: "ses_1",
        agent: "worker-neon",
        kind: "primary",
        model: { id: "gemini-4-neon", providerID: "agy", variant: "high" },
        headers: {},
    })
    assert.deepEqual(event.headers, {
        [HEADERS.session]: "ses_1",
        [HEADERS.agent]: "worker-neon",
        [HEADERS.kind]: "primary",
        [HEADERS.variant]: "high",
    })
    await run(state, "session.model.request", { sessionID: "ses_1", agent: "title", kind: "title", model: { id: "x" }, headers: {} })
    await assert.rejects(
        async () => state.hooks.get("session.model.request")!.callback({ sessionID: "s", agent: "a", kind: "generate", model: { id: "x" }, headers: {} }),
        /background generation is not sent to agy/,
    )
    assert.equal((await run(state, "session.title", { sessionID: "ses_1" })).result, "Refactor the parser")
    const compaction = await run(state, "session.compaction", {
        sessionID: "ses_1",
        messages: [
            { role: "user", content: [{ type: "text", text: "build it" }] },
            { role: "assistant", content: [{ type: "text", text: "built" }] },
        ],
    })
    assert.match(compaction.result.summary, /agy keeps the full conversation/)
    assert.match(compaction.result.summary, /\[user\]\nbuild it\n\n\[assistant\]\nbuilt$/)
    assert.doesNotMatch(compaction.result.summary, /conversation_handoff|no longer available/)
    assert.deepEqual((await run(state, "session.retry", { decision: { retry: true, delay: 1 } })).decision, { retry: false })
    assert.equal(liveProcessCount(), 0, "none of these started agy")
})

test("a subagent session runs on agy with its role prompt, instructions, extra roots and its own permission rules", async (t) => {
    const root = tempDir()
    const project = join(root, "main")
    const worktree = join(root, "worktrees", "task")
    const granted = join(root, "reference")
    for (const dir of [project, worktree, granted]) mkdirSync(dir, { recursive: true })
    const log = join(root, "agy.log")
    withEnv(t, { FAKE_AGY_LOG: log })
    const release = keepAlive()
    t.after(release)
    const state = fakeContext({
        directory: project,
        options: { agyPath: fakeAgyBin(root) },
        session: {
            parentID: "ses_parent",
            agent: "worker-neon",
            permissions: [{ action: "external_directory", resource: `${granted}/*`, effect: "allow" }],
        },
        agent: { system: "You are worker-neon. Start every reply with [NEON].", permissions: [{ action: "*", resource: "*", effect: "allow" }] },
        worktrees: [project, worktree],
        deny: (request) => request.action === "edit",
    })
    const cleanup = await setup(state.ctx, { readModels: never, stopTimings: { graceful: 300, terminate: 300 } })

    await run(state, "session.context", {
        sessionID: "ses_child",
        agent: "worker-neon",
        system: [
            { type: "text", text: "You are worker-neon. Start every reply with [NEON]." },
            {
                type: "text",
                text: "…",
                metadata: {
                    experimental: {
                        instructions: [
                            { key: "core/codemode", text: "Use execute for tools." },
                            { key: "core/instructions", text: "Instructions from: AGENTS.md\nRun pnpm check." },
                        ],
                    },
                },
            },
        ],
    })
    const request = await run(state, "session.model.request", {
        sessionID: "ses_child",
        agent: "worker-neon",
        kind: "primary",
        model: { id: "gemini-4-neon", providerID: "agy", variant: "low" },
        headers: { "x-opencode-session-id": "ses_child" },
    })
    const language = await run(state, "aisdk.language", { model: { id: "gemini-4-neon" }, sdk: {}, options: {} })
    const prompt = [{ role: "user", content: [{ type: "text", text: `PERMISSION edit ${join(worktree, "a.ts")}` }] }]
    // OpenCode offers this agent Code Mode, but not `subagent`.
    const tools = ["execute", "read"].map((name) => ({ type: "function", name, inputSchema: { type: "object" } }))
    const parts = await collect((await language.language.doStream({ prompt, headers: request.headers, tools })).stream)
    assert.equal(textOf(parts as never), "permission: deny")

    const created = received(log, "session/new")[0]!
    assert.equal(created.params.cwd, project)
    assert.deepEqual(created.params.additionalDirectories, [worktree, granted])
    const append: string = created.params._meta.antigravity.systemPrompt.append
    assert.match(append, /<opencode_agent name="worker-neon">\nYou are worker-neon\. Start every reply with \[NEON\]\./)
    assert.match(append, /Run pnpm check\./)
    assert.match(append, /MCP server whose name starts with `opencode_`: execute\./)
    assert.match(append, /Use execute for tools/)
    assert.equal(created.params.mcpServers.length, 1)
    assert.deepEqual(
        received(log, "session/set_config_option").map((entry) => `${entry.params.configId}=${entry.params.value}`),
        ["model=gemini-4-neon", "thought_level=low"],
    )
    // The child's own agent and session decide: the edit in the worktree is checked as edit (no external_directory).
    assert.deepEqual(
        state.asserts.map(({ sessionID, agent, action, resources }) => ({ sessionID, agent, action, resources })),
        [{ sessionID: "ses_child", agent: "worker-neon", action: "edit", resources: [join(worktree, "a.ts")] }],
    )

    const pid = readLog(log).find((entry) => entry.event === "start")!.pid
    assert.ok(pidAlive(pid))
    await cleanup()
    await waitFor(() => !pidAlive(pid), 3000, "agy to exit on unload")
    assert.equal(liveProcessCount(), 0)
    assert.equal(state.disposed, 8, "every registration is disposed")
})

test("setup follows the session inbox: a steer message hands over a running turn, and dispose ends the subscription", async (t) => {
    const root = tempDir()
    const project = join(root, "main")
    const gates = join(root, "gates")
    for (const dir of [project, gates]) mkdirSync(dir)
    const log = join(root, "agy.log")
    withEnv(t, { FAKE_AGY_LOG: log, FAKE_AGY_GATES: gates })
    const release = keepAlive()
    t.after(release)
    const state = fakeContext({ directory: project, options: { agyPath: fakeAgyBin(root) } })
    const cleanup = await setup(state.ctx, { readModels: never, stopTimings: { graceful: 300, terminate: 300 }, steer: { confirmDelay: 30 } })

    assert.equal(state.subscriptions.length, 1)
    assert.deepEqual(state.subscriptions[0]!.types, [
        "session.inbox.enqueued",
        "session.inbox.delivered",
        "session.inbox.cancelled",
        "session.inbox.delivery.changed",
        "session.execution.succeeded",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.deleted",
    ])
    assert.equal(state.subscriptions[0]!.signal?.aborted, false)

    const request = await run(state, "session.model.request", {
        sessionID: "ses_steer",
        agent: "build",
        kind: "primary",
        model: { id: "gemini-4-neon", providerID: "agy" },
        headers: {},
    })
    const language = await run(state, "aisdk.language", { model: { id: "gemini-4-neon" }, sdk: {}, options: {} })
    const prompt = [{ role: "user", content: [{ type: "text", text: "STEPS text:a think:t wait:g1 text:b" }] }]
    const { stream } = await language.language.doStream({ prompt, headers: request.headers })
    const parts = collect(stream)
    await waitFor(() => stepsSeen(log).includes("think:t"), 3000, "the thought")
    // The event arrives through the plugin's own subscription, like OpenCode's.
    state.push({
        type: "session.inbox.enqueued",
        data: { sessionID: "ses_steer", inboxID: "inb_1", item: { type: "user", payload: {}, delivery: "steer" } },
    })
    const finish = ((await parts) as any[]).at(-1)
    assert.deepEqual(finish.finishReason, { unified: "stop", raw: "handover" })
    assert.equal(received(log, "session/cancel").length, 0)

    const pid = readLog(log).find((entry) => entry.event === "start")!.pid
    await cleanup()
    assert.equal(state.subscriptions[0]!.signal?.aborted, true)
    assert.equal(state.ended, 1, "the subscription loop finished")
    await waitFor(() => !pidAlive(pid), 3000, "agy to exit on unload")
})

/** A plugin on the fake agy, and a way to start a turn on a session through its hooks. */
async function execution(t: TestContext) {
    const root = tempDir()
    const project = join(root, "main")
    const gates = join(root, "gates")
    for (const dir of [project, gates]) mkdirSync(dir)
    const log = join(root, "agy.log")
    withEnv(t, { FAKE_AGY_LOG: log, FAKE_AGY_GATES: gates })
    const release = keepAlive()
    t.after(release)
    const state = fakeContext({ directory: project, options: { agyPath: fakeAgyBin(root) } })
    // The handover grace is far away, so only an execution event can cancel in time.
    const cleanup = await setup(state.ctx, {
        readModels: never,
        stopTimings: { graceful: 300, terminate: 300 },
        steer: { confirmDelay: 30, handoverGrace: 30_000 },
    })
    t.after(cleanup)
    const language = await run(state, "aisdk.language", { model: { id: "gemini-4-neon" }, sdk: {}, options: {} })
    const start = async (sessionID: string, script: string) => {
        const request = await run(state, "session.model.request", {
            sessionID,
            agent: "build",
            kind: "primary",
            model: { id: "gemini-4-neon", providerID: "agy" },
            headers: {},
        })
        const prompt = [{ role: "user", content: [{ type: "text", text: script }] }]
        const { stream } = await language.language.doStream({ prompt, headers: request.headers })
        return collect(stream) as Promise<any[]>
    }
    const steer = (sessionID: string) =>
        state.push({ type: "session.inbox.enqueued", data: { sessionID, inboxID: `inb_${sessionID}`, item: { type: "user", payload: {}, delivery: "steer" } } })
    const gate = (name: string) => writeFileSync(join(gates, name), "")
    return { state, log, start, steer, gate }
}

for (const type of ["interrupted", "succeeded", "failed"] as const) {
    test(`session.execution.${type} cancels the agy turn that was handed over, at once`, async (t) => {
        const { state, log, start, steer } = await execution(t)
        const parts = start("ses_e", "STEPS text:a think:t wait:never")
        await waitFor(() => stepsSeen(log).includes("think:t"), 3000, "the thought")
        steer("ses_e")
        assert.equal(((await parts).at(-1) as any).finishReason.raw, "handover")
        assert.equal(received(log, "session/cancel").length, 0)

        // Nobody takes the turn over: the execution ends.
        state.push({ type: `session.execution.${type}`, data: type === "interrupted" ? { sessionID: "ses_e", reason: "user" } : { sessionID: "ses_e" } })
        await waitFor(() => received(log, "session/cancel").length === 1, 2000, "session/cancel")
        // A second end event does not cancel again.
        state.push({ type: `session.execution.${type}`, data: { sessionID: "ses_e" } })
        await new Promise((resolve) => setTimeout(resolve, 100))
        assert.equal(received(log, "session/cancel").length, 1)
    })
}

test("an interrupt cancels the running agy turn although OpenCode has not cancelled the stream", async (t) => {
    const { state, log, start } = await execution(t)
    const parts = start("ses_int", "STEPS text:a tool:t1 wait:never")
    await waitFor(() => stepsSeen(log).includes("tool:t1"), 3000, "the running command")
    // An event of an earlier execution that arrives late does not stop this turn.
    state.push({ type: "session.execution.interrupted", created: Date.now() - 60_000, data: { sessionID: "ses_int", reason: "user" } })
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(received(log, "session/cancel").length, 0)
    state.push({ type: "session.execution.interrupted", created: Date.now(), data: { sessionID: "ses_int", reason: "user" } })
    await parts
    assert.equal(received(log, "session/cancel").length, 1)
    assert.equal(textOf(await start("ses_int", "after")), "echo: after")
    assert.equal(received(log, "session/resume").length, 1, "agy was restarted")
})

test("a late reply of agy is queued in its session, and the model call that takes it shows it without an agy turn", async (t) => {
    const { state, log, start } = await execution(t)
    await start("ses_late", "LATE all tests pass")
    await waitFor(() => state.synthetic.length === 1, 5000, "the message")
    const { text, ...rest } = state.synthetic[0]
    assert.deepEqual(rest, { sessionID: "ses_late", description: "agy replied after its turn had ended", delivery: "queue" })
    const parts = await start("ses_late", text)
    assert.deepEqual(parts.map((part) => part.type), ["stream-start", "text-start", "text-delta", "text-end", "finish"])
    assert.equal(textOf(parts), "all tests pass")
    assert.equal(parts.at(-1).finishReason.unified, "stop")
    assert.equal(received(log, "session/prompt").length, 1, "agy got only the first prompt")
})

test("an execution end sends no cancel for a session that is not carrying a turn, or unknown", async (t) => {
    const { state, log, start, gate } = await execution(t)
    const parts = start("ses_run", "STEPS text:a wait:g1 text:b")
    await waitFor(() => stepsSeen(log).includes("text:a"), 3000, "the first chunk")
    // An attached turn is still running; the other session has no agy session at all.
    for (const type of ["succeeded", "failed", "interrupted"]) {
        state.push({ type: `session.execution.${type}`, data: { sessionID: "ses_run" } })
        state.push({ type: `session.execution.${type}`, data: { sessionID: "ses_unknown" } })
    }
    state.push({ type: "session.execution.interrupted" })
    state.push({ type: "session.execution.interrupted", data: null })
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.equal(received(log, "session/cancel").length, 0)
    gate("g1")
    const finish = ((await parts) as any[]).at(-1)
    assert.deepEqual(finish.finishReason, { unified: "stop", raw: "end_turn" })
    assert.equal(received(log, "session/cancel").length, 0)
})

test("when the inbox events cannot be followed it is logged once and the plugin keeps working", async (t) => {
    const warnings: string[] = []
    t.mock.method(console, "warn", (message: string) => void warnings.push(String(message)))
    for (const events of ["throw", "end"] as const) {
        warnings.length = 0
        const state = fakeContext({ directory: tempDir(), events })
        const cleanup = await setup(state.ctx, { readModels: never })
        await waitFor(() => warnings.length > 0, 2000, "the warning")
        await cleanup()
        assert.equal(warnings.filter((message) => /messages sent during a turn will wait/.test(message)).length, 1, events)
        assert.equal(state.providers.length, 1, "the provider is still registered")
    }
})

test("an ordinary dispose is not logged as a lost inbox stream", async (t) => {
    const warnings: string[] = []
    t.mock.method(console, "warn", (message: string) => void warnings.push(String(message)))
    const state = fakeContext({ directory: tempDir() })
    await (await setup(state.ctx, { readModels: never }))()
    assert.deepEqual(warnings, [])
})
