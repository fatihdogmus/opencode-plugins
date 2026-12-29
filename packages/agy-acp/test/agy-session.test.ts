import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { AgySession } from "../src/agy-session.ts"
import type { PermissionOutcome } from "../src/permission.ts"
import type { SessionUpdate } from "../src/turn.ts"
import { fakeLaunch, keepAlive, readLog, received, stepsSeen, steersSeen, tempDir, waitFor } from "./helpers.ts"

const ALLOW: PermissionOutcome = { outcome: { outcome: "selected", optionId: "allow" } }

interface Opened {
    readonly session: AgySession
    readonly log: string
    readonly logs: string[]
    /** Lets the fake's `wait:<name>` step go on. */
    release(name: string): void
    /** A round trip to agy: when it returns, every update agy had sent before has arrived. */
    barrier(): Promise<void>
}

async function open(
    t: TestContext,
    options: {
        env?: Record<string, string>
        handoverGrace?: number
        permission?: (signal: AbortSignal) => Promise<PermissionOutcome>
        inactivityTimeout?: number
        onLateReply?: (text: string) => void
    } = {},
): Promise<Opened> {
    const dir = tempDir()
    const log = join(dir, "agy.log")
    const gates = join(dir, "gates")
    const cwd = join(dir, "project")
    mkdirSync(gates)
    mkdirSync(cwd)
    const logs: string[] = []
    const stop = keepAlive()
    const session = await AgySession.open({
        launch: fakeLaunch(log, cwd, { FAKE_AGY_GATES: gates, ...options.env }),
        clientVersion: "test",
        cwd,
        additionalDirectories: [],
        permission: (_request, signal) => options.permission?.(signal) ?? Promise.resolve(ALLOW),
        log: (message) => void logs.push(message),
        stopTimings: { graceful: 300, terminate: 300 },
        ...(options.handoverGrace !== undefined ? { handoverGrace: options.handoverGrace } : {}),
        ...(options.inactivityTimeout !== undefined ? { inactivityTimeout: options.inactivityTimeout } : {}),
        ...(options.onLateReply ? { onLateReply: options.onLateReply } : {}),
    })
    t.after(async () => {
        await session.close()
        stop()
    })
    let flip = false
    return {
        session,
        log,
        logs,
        release: (name) => writeFileSync(join(gates, name), ""),
        barrier: async () => {
            flip = !flip
            await session.configure("thought_level", flip ? "low" : "medium")
        },
    }
}

const blocks = (text: string) => [{ type: "text" as const, text }]
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** What an update says: chunk text, or `tool:<id>` / `done:<id>` for tool calls. */
function describe(update: SessionUpdate): string {
    if (update.sessionUpdate === "agent_message_chunk") return (update.content as { text: string }).text
    if (update.sessionUpdate === "tool_call") return `tool:${update.toolCallId}`
    if (update.sessionUpdate === "tool_call_update") return `done:${update.toolCallId}`
    return `(${update.sessionUpdate})`
}

const meaningful = (updates: readonly string[]) => updates.filter((entry) => !entry.startsWith("("))

test("detach ends the attached prompt with handover without cancelling; the next prompt replays what was buffered, in order and once, and sums the usage", async (t) => {
    const { session, log, release, barrier } = await open(t)
    const first: string[] = []
    const one = session.prompt(blocks("STEPS text:a wait:g1 text:b tool:t1 wait:g2 done:t1 text:c"), (update) => first.push(describe(update)), undefined)
    await waitFor(() => first.includes("a"), 3000, "the first chunk")
    assert.equal(session.busy, true)
    assert.equal(session.carrying, false)
    assert.equal(session.detach(), true)
    assert.deepEqual(await one, { stopReason: "handover" })
    assert.equal(session.carrying, true)
    assert.equal(session.busy, true, "agy still has an unanswered session/prompt")
    assert.equal(session.detach(), false, "nothing is attached any more")

    release("g1")
    await waitFor(() => stepsSeen(log).includes("tool:t1"), 3000, "agy to send the buffered updates")
    await barrier()
    assert.deepEqual(meaningful(first), ["a"], "the detached call hears nothing more")

    const second: string[] = []
    const two = session.prompt(blocks("steer me"), (update) => second.push(describe(update)), undefined)
    // The replay happens before prompt() yields, and before its request is sent.
    assert.deepEqual(meaningful(second), ["b", "tool:t1"])
    assert.equal(session.carrying, false)
    // Let agy take the prompt as steering before the turn can end.
    await waitFor(() => steersSeen(log) === 1, 3000, "agy to take the steering")
    release("g2")
    const result = await two
    assert.equal(result.stopReason, "end_turn")
    // agy answered the first request with the usage so far (40/4) and the turn's end with the rest (100/20).
    assert.equal(result.usage?.inputTokens, 140)
    assert.equal(result.usage?.outputTokens, 24)
    assert.deepEqual(meaningful(second), ["b", "tool:t1", "done:t1", "c", "steered: steer me"])
    assert.equal([...first, ...second].filter((entry) => entry === "b").length, 1)

    assert.equal(received(log, "session/cancel").length, 0)
    const prompts = received(log, "session/prompt").map((entry) => entry.params.prompt[0].text)
    assert.deepEqual(prompts, ["STEPS text:a wait:g1 text:b tool:t1 wait:g2 done:t1 text:c", "steer me"])
    assert.equal(session.busy, false)
    assert.equal(session.carrying, false)
})

test("a carried turn that ended by itself is replayed with its usage, and the next prompt runs as a new turn", async (t) => {
    const { session, log, release, barrier } = await open(t)
    const first: string[] = []
    const one = session.prompt(blocks("STEPS text:a wait:g1 text:b"), (update) => first.push(describe(update)), undefined)
    await waitFor(() => first.includes("a"), 3000, "the first chunk")
    assert.equal(session.detach(), true)
    await one
    release("g1")
    await waitFor(() => readLog(log).some((entry) => entry.event === "turn-end"), 3000, "the carried turn to end")
    await barrier()
    await waitFor(() => !session.busy, 3000, "agy's answer to the carried turn")
    assert.equal(session.carrying, true, "its updates are still waiting")

    const second: string[] = []
    const result = await session.prompt(blocks("next"), (update) => second.push(describe(update)), undefined)
    assert.deepEqual(meaningful(second), ["b", "steered: no steering", "echo: ", "next"])
    assert.equal(result.stopReason, "end_turn")
    // The carried turn's 100/20 plus the new turn's 100/20.
    assert.equal(result.usage?.inputTokens, 200)
    assert.equal(result.usage?.outputTokens, 40)
    assert.equal(received(log, "session/cancel").length, 0)
    assert.equal(session.carrying, false)
})

test("a failure of the carried turn is logged and does not fail the next prompt by itself", async (t) => {
    const { session, logs } = await open(t)
    const first: string[] = []
    // The fake exits 20 ms after this chunk: detach in the callback, before it can.
    const one = session.prompt(
        blocks("CRASH"),
        (update) => {
            first.push(describe(update))
            if (first.includes("about to crash")) assert.equal(session.detach(), true)
        },
        undefined,
    )
    assert.deepEqual(await one, { stopReason: "handover" })
    await waitFor(() => logs.some((message) => /failed/.test(message)), 3000, "the failure to be logged")
    assert.equal(session.alive, false)
    // The process is gone, so the next request fails on its own: the earlier failure did not throw by itself.
    const second: string[] = []
    await assert.rejects(session.prompt(blocks("again"), (update) => second.push(describe(update)), undefined), /agy exited|connection closed/i)
    assert.deepEqual(second, [], "the chunk was delivered while attached: nothing was buffered")
})

test("detach is refused when no prompt is attached, before the request is sent, and once it was answered", async (t) => {
    const { session, release, barrier, log } = await open(t)
    assert.equal(session.detach(), false)
    assert.equal(session.carrying, false)

    // While a replay runs the request has not been sent: detach refuses.
    const first: string[] = []
    const one = session.prompt(blocks("STEPS text:a wait:g1 text:b wait:g2"), (update) => first.push(describe(update)), undefined)
    await waitFor(() => first.includes("a"), 3000, "the first chunk")
    assert.equal(session.detach(), true)
    await one
    release("g1")
    await waitFor(() => stepsSeen(log).includes("text:b"), 3000, "agy to send b")
    await barrier()
    const attempts: boolean[] = []
    const two = session.prompt(blocks("more"), () => attempts.push(session.detach()), undefined)
    assert.deepEqual(attempts, [false])
    release("g2")
    await two
    assert.equal(session.detach(), false, "the turn is over")

    // A prompt that agy has answered cannot be detached either.
    const done = await session.prompt(blocks("plain"), () => {}, undefined)
    assert.equal(done.stopReason, "end_turn")
    assert.equal(session.detach(), false)
})

test("without a new prompt within handoverGrace agy is told to cancel the turn; its buffered updates stay available", async (t) => {
    const { session, log, release, barrier } = await open(t, { handoverGrace: 600 })
    const first: string[] = []
    const one = session.prompt(blocks("STEPS text:a wait:g1 text:b wait:never"), (update) => first.push(describe(update)), undefined)
    await waitFor(() => first.includes("a"), 3000, "the first chunk")
    assert.equal(session.detach(), true)
    await one
    release("g1")
    await waitFor(() => stepsSeen(log).includes("text:b"), 3000, "agy to send b")
    await barrier()
    assert.equal(received(log, "session/cancel").length, 0, "not before the grace period")
    await waitFor(() => received(log, "session/cancel").length === 1, 3000, "session/cancel")
    await waitFor(() => !session.busy, 3000, "agy to end the cancelled turn")

    const second: string[] = []
    const result = await session.prompt(blocks("after"), (update) => second.push(describe(update)), undefined)
    assert.deepEqual(meaningful(second), ["b", "echo: ", "after"])
    assert.equal(result.stopReason, "end_turn")
    assert.equal(received(log, "session/cancel").length, 1)
})

test("a turn agy does not end after the handover grace and cancel stops the process", async (t) => {
    const { session, log } = await open(t, { handoverGrace: 100 })
    const seen: string[] = []
    const one = session.prompt(blocks("HANG"), (update) => seen.push(describe(update)), undefined, 200)
    await waitFor(() => seen.includes("working"), 3000, "the first chunk")
    assert.equal(session.detach(), true)
    await one
    await waitFor(() => received(log, "session/cancel").length === 1, 3000, "session/cancel")
    await waitFor(() => !session.alive, 3000, "the process to stop")
})

test("a prompt re-attaching in time is not cancelled by the grace period", async (t) => {
    const { session, log, release } = await open(t, { handoverGrace: 300 })
    const first: string[] = []
    const one = session.prompt(blocks("STEPS text:a wait:g1"), (update) => first.push(describe(update)), undefined)
    await waitFor(() => first.includes("a"), 3000, "the first chunk")
    assert.equal(session.detach(), true)
    await one
    const two = session.prompt(blocks("steer"), () => {}, undefined)
    await new Promise((resolve) => setTimeout(resolve, 450))
    assert.equal(steersSeen(log), 1)
    release("g1")
    assert.equal((await two).stopReason, "end_turn")
    assert.equal(received(log, "session/cancel").length, 0)
})

test("each detach has its own grace period: that of an earlier one does not cut it short", async (t) => {
    const { session, log } = await open(t, { handoverGrace: 500 })
    const seen: string[] = []
    const one = session.prompt(blocks("STEPS text:a wait:never"), (update) => seen.push(describe(update)), undefined)
    await waitFor(() => seen.includes("a"), 3000, "the first chunk")
    assert.equal(session.detach(), true)
    await one
    const two = session.prompt(blocks("steer"), () => {}, undefined)
    await waitFor(() => steersSeen(log) === 1, 3000, "agy to take the steering")
    await pause(300)
    assert.equal(session.detach(), true)
    await two
    await pause(350)
    assert.equal(received(log, "session/cancel").length, 0, "the first grace period is over, the second is not")
    await waitFor(() => received(log, "session/cancel").length === 1, 3000, "session/cancel")
})

test("text of a carried turn that agy ended and nobody took over is delivered as a late reply", async (t) => {
    const late: string[] = []
    const { session, release } = await open(t, { handoverGrace: 400, onLateReply: (text) => late.push(text) })
    // With text that came after the end of the turn, when the grace period is over.
    const one = session.prompt(blocks("LATE the build is done"), (update) => void (describe(update) === "ended" && session.detach()), undefined)
    assert.equal((await one).stopReason, "handover")
    await waitFor(() => late.length === 1, 3000, "the late reply")
    assert.deepEqual(late, ["the build is done"])
    assert.equal(session.carrying, false)

    // While a tool result is awaited the text waits for the next prompt, until it is known that none will come.
    const start = async (gate: string) => {
        await session.prompt(blocks(`STEPS text:a wait:${gate} text:b tool:t1 done:t1`), () => void session.detach({ wait: true }), undefined)
        release(gate)
        await waitFor(() => !session.busy, 3000, "the carried turn to end")
        await pause(500)
        assert.equal(session.awaited, true)
    }
    await start("g1")
    assert.equal(late.length, 1)
    session.releaseCarried({ deliver: true })
    assert.deepEqual(late.slice(1), ["b\n\nsteered: no steering"])

    // After an interrupt it is not delivered, not even when the process stops; a next prompt would still show it.
    await start("g2")
    session.releaseCarried({ deliver: false })
    assert.deepEqual([session.awaited, session.carrying], [false, true])
    await session.close()
    assert.equal(late.length, 2)
})

test("a tool call that a carried turn left open does not switch the inactivity check off for the next turn", async (t) => {
    const { session, release } = await open(t, { inactivityTimeout: 200 })
    const one = session.prompt(blocks("STEPS tool:t1 wait:g1"), (update) => void (update.toolCallId === "t1" && session.detach()), undefined)
    assert.equal((await one).stopReason, "handover")
    release("g1")
    await waitFor(() => !session.busy, 3000, "the carried turn to end")
    const two = session.prompt(blocks("SILENT"), () => {}, undefined).then(
        () => "ended",
        (error: Error) => error.name,
    )
    assert.equal(await Promise.race([two, pause(3000).then(() => "still waiting")]), "AgyInactiveError")
})

test("a second prompt while another call is attached still throws", async (t) => {
    const { session, release, log } = await open(t)
    const seen: string[] = []
    const one = session.prompt(blocks("STEPS text:a wait:g1"), (update) => seen.push(describe(update)), undefined)
    await waitFor(() => seen.includes("a"), 3000, "the first chunk")
    await assert.rejects(session.prompt(blocks("again"), () => {}, undefined), /already running a turn/)
    // After a handover the turn can be taken over, but only once.
    assert.equal(session.detach(), true)
    await one
    const two = session.prompt(blocks("steer"), () => {}, undefined)
    await assert.rejects(session.prompt(blocks("third"), () => {}, undefined), /already running a turn/)
    await waitFor(() => steersSeen(log) === 1, 3000, "agy to take the steering")
    release("g1")
    assert.equal((await two).stopReason, "end_turn")
})

test("a prompt with an already aborted signal cancels a carried running turn and returns cancelled", async (t) => {
    const { session, log } = await open(t)
    const seen: string[] = []
    const one = session.prompt(blocks("STEPS text:a wait:never"), (update) => seen.push(describe(update)), undefined)
    await waitFor(() => seen.includes("a"), 3000, "the first chunk")
    assert.equal(session.detach(), true)
    await one
    const result = await session.prompt(blocks("steer"), () => {}, AbortSignal.abort())
    assert.deepEqual(result, { stopReason: "cancelled" })
    await waitFor(() => received(log, "session/cancel").length === 1, 3000, "session/cancel")
    // agy never saw the aborted prompt.
    assert.equal(received(log, "session/prompt").length, 1)
    await waitFor(() => !session.busy, 3000, "agy to end the cancelled turn")
})

test("aborting the signal of the re-attached call cancels the turn like today", async (t) => {
    const { session, log } = await open(t)
    const seen: string[] = []
    const one = session.prompt(blocks("STEPS text:a wait:never"), (update) => seen.push(describe(update)), undefined)
    await waitFor(() => seen.includes("a"), 3000, "the first chunk")
    assert.equal(session.detach(), true)
    await one
    const abort = new AbortController()
    const two = session.prompt(blocks("steer"), () => {}, abort.signal)
    abort.abort()
    const result = await two
    assert.equal(result.stopReason, "cancelled")
    assert.equal(received(log, "session/cancel").length, 1)
})

test("cancel() covers a carried turn, and the next prompt starts a fresh one", async (t) => {
    const { session, log } = await open(t)
    const seen: string[] = []
    const one = session.prompt(blocks("STEPS text:a wait:never"), (update) => seen.push(describe(update)), undefined)
    await waitFor(() => seen.includes("a"), 3000, "the first chunk")
    assert.equal(session.detach(), true)
    await one
    session.cancel()
    await waitFor(() => received(log, "session/cancel").length === 1, 3000, "session/cancel")
    await waitFor(() => !session.busy, 3000, "agy to end the cancelled turn")
    const result = await session.prompt(blocks("again"), () => {}, undefined)
    assert.equal(result.stopReason, "end_turn", "the new turn is not marked cancelled")
})

test("close() cancels a carried turn and stops the process", async (t) => {
    const { session, log } = await open(t)
    const seen: string[] = []
    const one = session.prompt(blocks("STEPS text:a wait:never"), (update) => seen.push(describe(update)), undefined)
    await waitFor(() => seen.includes("a"), 3000, "the first chunk")
    assert.equal(session.detach(), true)
    await one
    await session.close()
    assert.equal(received(log, "session/cancel").length, 1)
    assert.equal(session.alive, false)
})

test("the re-attached prompt does not wait for an earlier request agy never answers", async (t) => {
    const { session, release, log } = await open(t, { env: { FAKE_AGY_STEER: "silent" } })
    const seen: string[] = []
    const one = session.prompt(blocks("STEPS text:a wait:g1"), (update) => seen.push(describe(update)), undefined)
    await waitFor(() => seen.includes("a"), 3000, "the first chunk")
    assert.equal(session.detach(), true)
    await one
    const two = session.prompt(blocks("steer"), () => {}, undefined)
    await waitFor(() => steersSeen(log) === 1, 3000, "agy to take the steering")
    release("g1")
    const started = Date.now()
    const result = await two
    const waited = Date.now() - started
    assert.equal(result.stopReason, "end_turn")
    // Only its own usage: the earlier request was never answered. It was given about a second.
    assert.equal(result.usage?.inputTokens, 100)
    assert.ok(waited >= 900 && waited < 3000, `waited ${waited} ms`)
    // The turn was reported to its caller: the request agy never answered no longer makes the session busy, so an idle
    // stop is not held off for good.
    assert.equal(session.busy, false)
})

test("the process-stop timer of a cancel is cleared when the requests it was armed for are answered, not by later ones", async (t) => {
    // agy answers the cancelled request after 150 ms; the cancel grace is 300 ms.
    const { session, log } = await open(t, { handoverGrace: 100, env: { FAKE_AGY_CANCEL_DELAY: "150" } })
    const first: string[] = []
    const one = session.prompt(blocks("STEPS text:a wait:never"), (update) => first.push(describe(update)), undefined, 300)
    await waitFor(() => first.includes("a"), 3000, "the first chunk")
    assert.equal(session.detach(), true)
    await one
    // The handover grace expires and cancels the carried turn; agy has not answered yet.
    await waitFor(() => received(log, "session/cancel").length === 1, 3000, "session/cancel")
    await new Promise((resolve) => setTimeout(resolve, 40))
    // A new turn is sent before agy answers the cancelled request, and runs past the old grace.
    const second: string[] = []
    const result = await session.prompt(blocks("STEPS text:b sleep:700"), (update) => second.push(describe(update)), undefined)
    assert.equal(result.stopReason, "end_turn")
    assert.equal(session.alive, true, "the old cancel's timer did not stop the process in the middle of the new turn")
    assert.deepEqual(meaningful(second).slice(0, 1), ["b"])
})

test("permission requests are answered while the turn is detached", async (t) => {
    let answer!: (outcome: PermissionOutcome) => void
    const signals: AbortSignal[] = []
    const { session, log, barrier } = await open(t, {
        permission: (signal) => {
            signals.push(signal)
            return new Promise<PermissionOutcome>((resolve) => (answer = resolve))
        },
    })
    const seen: string[] = []
    const one = session.prompt(blocks("PERMISSION execute ls"), (update) => seen.push(describe(update)), undefined)
    await waitFor(() => signals.length === 1, 3000, "agy to ask for permission")
    assert.equal(session.detach(), true)
    assert.deepEqual(await one, { stopReason: "handover" })
    assert.equal(signals[0]!.aborted, false)
    answer(ALLOW)
    await waitFor(() => readLog(log).some((entry) => entry.message?.result?.outcome?.optionId === "allow"), 3000, "the answer to reach agy")
    await waitFor(() => !session.busy, 3000, "the carried turn to end")
    await barrier()
    const second: string[] = []
    await session.prompt(blocks("after"), (update) => second.push(describe(update)), undefined)
    assert.deepEqual(meaningful(second).slice(0, 3), ["done:call-1", "permission: allow", "echo: "])
})
