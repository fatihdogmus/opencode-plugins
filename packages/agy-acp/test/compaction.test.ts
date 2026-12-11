import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { FALLBACK_MODELS, groupCatalog } from "../src/catalog.ts"
import { createLanguageModel, HEADERS, type ModelDependencies } from "../src/language-model.ts"
import { SessionManager } from "../src/session-manager.ts"
import { collect, fakeLaunch, keepAlive, readLog, received, tempDir, textOf, waitFor } from "./helpers.ts"

const catalog = new Map(groupCatalog(FALLBACK_MODELS).map((model) => [model.id, model]))

interface Harness {
    readonly model: ReturnType<typeof createLanguageModel>
    readonly manager: SessionManager
    readonly log: string
    readonly traces: { event: string; data: Record<string, unknown> }[]
}

function harness(t: TestContext, options: { compactAt?: number; env?: Record<string, string>; idleTimeout?: number } = {}): Harness {
    const dir = tempDir()
    const log = join(dir, "agy.log")
    const cwd = join(dir, "project")
    mkdirSync(cwd)
    const manager = new SessionManager({ idleTimeout: options.idleTimeout ?? 0 })
    const traces: Harness["traces"] = []
    const deps: ModelDependencies = {
        manager,
        launch: fakeLaunch(log, cwd, options.env),
        clientVersion: "test",
        handoffLimit: 10_000,
        showTools: true,
        stopTimings: { graceful: 300, terminate: 300 },
        cancelGrace: 300,
        compactAt: options.compactAt ?? 4_000,
        model: (id) => catalog.get(id),
        resolveContext: async () => ({ cwd, additionalDirectories: [], paths: { directory: cwd, internal: [cwd] } }),
        assert: async () => {},
        trace: (event, data) => traces.push({ event, data }),
    }
    const release = keepAlive()
    t.after(async () => {
        await manager.closeAll()
        release()
    })
    return { model: createLanguageModel("gemini-4-neon", deps), manager, log, traces }
}

const headers = { [HEADERS.session]: "ses_c", [HEADERS.kind]: "primary", [HEADERS.agent]: "worker-neon", [HEADERS.variant]: "low" }

/** One OpenCode turn whose new user input is `text`, after the turns before it. */
async function turn(h: Harness, history: string[], text: string, abortSignal?: AbortSignal) {
    const prompt = history.flatMap((earlier) => [
        { role: "user", content: [{ type: "text", text: earlier }] },
        { role: "assistant", content: [{ type: "text", text: `echo: ${earlier}` }] },
    ])
    prompt.push({ role: "user", content: [{ type: "text", text }] })
    const options = { prompt, headers, ...(abortSignal ? { abortSignal } : {}) } as unknown as LanguageModelV3CallOptions
    return (await h.model.doStream(options)).stream
}

/** The text of each `session/prompt` agy received, in order (`/compact` included). */
const prompts = (h: Harness) =>
    received(h.log, "session/prompt").map((entry) => (entry.params.prompt as { text: string }[]).map((block) => block.text).join("\n"))

const compactions = (h: Harness) => readLog(h.log).filter((entry) => entry.event === "compact").length

test("a turn after one that reported >= compactAt sends /compact once, then the prompt", async (t) => {
    const h = harness(t)
    await collect(await turn(h, [], "first USED=5000"))
    const parts = await collect(await turn(h, ["first USED=5000"], "second"))
    assert.deepEqual(prompts(h), ["first USED=5000", "/compact", "second"])
    assert.equal(compactions(h), 1)
    assert.equal(textOf(parts as never), "echo: second")
    // The compaction shows as its own reasoning block before the turn's own output.
    const reasoning = textOf(parts as never, "reasoning-delta")
    assert.match(reasoning, /^Compacting agy's context: 5k tokens ≥ compactAt 4k… done in \d+\.\ds\.thinking$/)
    assert.deepEqual(
        parts.slice(0, 5).map((part) => part.type),
        ["stream-start", "reasoning-start", "reasoning-delta", "reasoning-delta", "reasoning-end"],
    )
    // The compaction's usage (1000 in, 9000 cache read, 300 out with 50 thought) is added to the turn's (100, 10, 20, 5).
    const finish = parts.at(-1) as Extract<LanguageModelV3StreamPart, { type: "finish" }>
    assert.deepEqual(finish.usage.inputTokens, { total: 10_110, noCache: 1100, cacheRead: 9010, cacheWrite: 0 })
    assert.deepEqual(finish.usage.outputTokens, { total: 320, text: 265, reasoning: 55 })
    const compact = h.traces.find((trace) => trace.event === "compact")!
    assert.equal(compact.data.before, 5000)
    assert.equal(compact.data.compactAt, 4000)
    assert.equal(compact.data.stopReason, "end_turn")
    assert.equal(typeof compact.data.durationMs, "number")
})

test("no compaction below compactAt, on a fresh session, or with compactAt 0", async (t) => {
    const below = harness(t)
    await collect(await turn(below, [], "first USED=3999"))
    await collect(await turn(below, ["first USED=3999"], "second"))
    assert.deepEqual(prompts(below), ["first USED=3999", "second"])

    const fresh = harness(t)
    await collect(await turn(fresh, [], "only USED=5000"))
    assert.deepEqual(prompts(fresh), ["only USED=5000"], "a new session has an unknown occupancy")

    const disabled = harness(t, { compactAt: 0 })
    await collect(await turn(disabled, [], "first USED=500000"))
    await collect(await turn(disabled, ["first USED=500000"], "second"))
    assert.equal(compactions(disabled), 0)
})

test("the /compact turn's own usage_update never counts as occupancy", async (t) => {
    // The fake's compaction reports used=600000, far above compactAt; the turn after it reports nothing.
    const h = harness(t)
    await collect(await turn(h, [], "first USED=5000"))
    await collect(await turn(h, ["first USED=5000"], "second NOUSAGE"))
    await collect(await turn(h, ["first USED=5000", "second NOUSAGE"], "third"))
    assert.deepEqual(prompts(h), ["first USED=5000", "/compact", "second NOUSAGE", "third"])
    assert.equal(compactions(h), 1)
})

test("a replaced (not resumed) session starts with an unknown occupancy", async (t) => {
    const h = harness(t, { env: { FAKE_AGY_RESUME: "fail" } })
    await collect(await turn(h, [], "first USED=5000"))
    await h.manager.get("ses_c")!.process.stop()
    await collect(await turn(h, ["first USED=5000"], "second"))
    assert.equal(compactions(h), 0)
    assert.equal(received(h.log, "session/new").length, 2)
})

test("the occupancy survives an idle stop: the resumed session compacts before the next turn", async (t) => {
    const h = harness(t, { idleTimeout: 100 })
    await collect(await turn(h, [], "first USED=5000"))
    const first = h.manager.get("ses_c")!
    await waitFor(() => !first.alive, 3000, "the idle process to stop")
    await collect(await turn(h, ["first USED=5000"], "second"))
    assert.equal(received(h.log, "session/resume").length, 1)
    assert.deepEqual(prompts(h), ["first USED=5000", "/compact", "second"])
})

test("a failed compaction is reported and the user's turn still runs", async (t) => {
    for (const mode of ["error", "refuse"]) {
        const h = harness(t, { env: { FAKE_AGY_COMPACT: mode } })
        await collect(await turn(h, [], "first USED=5000"))
        const parts = await collect(await turn(h, ["first USED=5000"], "second"))
        assert.deepEqual(prompts(h), ["first USED=5000", "/compact", "second"], mode)
        assert.equal(textOf(parts as never), "echo: second", mode)
        assert.match(textOf(parts as never, "reasoning-delta"), /did not complete \((compaction failed|refusal)\); continuing\./, mode)
        const compact = h.traces.find((trace) => trace.event === "compact")!
        if (mode === "error") assert.equal(compact.data.error, "compaction failed")
        else assert.equal(compact.data.stopReason, "refusal")
    }
})

test("aborting during the compaction cancels it and never sends the user's prompt", async (t) => {
    const h = harness(t, { env: { FAKE_AGY_COMPACT: "slow" } })
    await collect(await turn(h, [], "first USED=5000"))
    const abort = new AbortController()
    const reader = (await turn(h, ["first USED=5000"], "never sent", abort.signal)).getReader()
    const parts: LanguageModelV3StreamPart[] = []
    for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        parts.push(value)
        if (value.type === "reasoning-delta" && value.delta.startsWith("Compacting")) {
            await waitFor(() => compactions(h) === 1, 3000, "the compaction to start")
            abort.abort()
        }
    }
    const finish = parts.at(-1) as Extract<LanguageModelV3StreamPart, { type: "finish" }>
    assert.deepEqual(finish.finishReason, { unified: "other", raw: "cancelled" })
    assert.equal(received(h.log, "session/cancel").length, 1)
    assert.deepEqual(prompts(h), ["first USED=5000", "/compact"])
    assert.match(textOf(parts as never, "reasoning-delta"), /cancelled\.$/)
    assert.ok(h.manager.get("ses_c"), "the session survives the cancelled compaction")
})
