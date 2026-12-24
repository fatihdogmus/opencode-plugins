import { test } from "node:test"
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { describeFailure, watchOutcome } from "../src/turn-outcome.ts"
import { tempDir } from "./helpers.ts"

const bytes = (text: string) => new TextEncoder().encode(text)
const describe = (text: string) => describeFailure(bytes(text), Date.UTC(2026, 0, 1))

const USER = 14
const REPLY = 15
const ERROR = 17
const COMMAND = 132

/** A model reply (field 20) with a text (field 1) and, with `tool`, a tool call (field 7). */
const reply = (tool = false) => {
    const inner = [0x0a, 2, 0x6f, 0x6b, ...(tool ? [0x3a, 1, 0x78] : [])]
    return new Uint8Array([0xa2, 0x01, inner.length, ...inner])
}

function database(directory: string, id: string) {
    const db = new DatabaseSync(join(directory, `${id}.db`))
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, step_format INTEGER)")
    return {
        add: (type: number, payload: Uint8Array = new Uint8Array(), status = 3) =>
            void db.prepare("INSERT INTO steps (step_type, status, step_payload, step_format) VALUES (?, ?, ?, 0)").run(type, status, payload),
        close: () => db.close(),
    }
}

test("describeFailure names the common upstream failures", () => {
    const quota = describe('Error 429, Message: You exhausted your quota, Status: RESOURCE_EXHAUSTED, Details: [{"reason":"QUOTA_EXHAUSTED","quotaResetTimeStamp":"2026-01-02T00:00:00Z"}]')
    assert.equal(quota.code, "QUOTA_EXHAUSTED")
    assert.ok(quota.message.includes(new Date("2026-01-02T00:00:00Z").toLocaleString()))
    const busy = describe("UNAVAILABLE (code 503): The model is overloaded.\u0012trace")
    assert.deepEqual([busy.code, busy.message], ["UNAVAILABLE", "Antigravity request failed (503 UNAVAILABLE): The model is overloaded."])
    assert.equal(describe('{"reason": "VALIDATION_REQUIRED"}').code, "VALIDATION_REQUIRED")
    assert.equal(describe('request failed: Post "https://example.com/x": connection reset by peer').code, "NETWORK_ERROR")
    assert.equal(describe("request failed: stream idle timeout").code, "STREAM_IDLE_TIMEOUT")
    const broken = describe("mediaresolve: request inline media budget exceeded")
    assert.deepEqual([broken.code, broken.broken], ["BROKEN_HISTORY", true])
    assert.equal(describe("something else").code, "AGY_ERROR")
})

test("describeFailure takes the harness's own one-line error", () => {
    const line = "failed to construct executor: plan model not specified"
    const payload = Buffer.concat([
        Buffer.from("Agent execution terminated due to error."),
        Buffer.from([0x12, Buffer.byteLength(line)]),
        Buffer.from(`${line}\u001a more`),
    ])
    assert.equal(describeFailure(payload).message, `Antigravity stopped the turn because of an error: ${line}`)
})

test("only steps written after the watch began count, and the last one decides", async () => {
    const directory = tempDir()
    const db = database(directory, "s1")
    db.add(USER)
    db.add(ERROR, bytes("UNAVAILABLE (code 503): old"))
    const watch = await watchOutcome(directory, "s1")
    assert.equal(await watch.check("end_turn"), undefined, "the earlier turn's error")
    db.add(USER)
    db.add(REPLY, reply(true))
    assert.equal(await watch.check("end_turn"), undefined, "a reply that calls a tool is not the last one")
    db.add(COMMAND)
    db.add(REPLY, reply())
    assert.equal(await watch.check("end_turn"), "completed")
    db.add(ERROR, bytes("UNAVAILABLE (code 503): new"))
    const failure = await watch.check("end_turn")
    assert.ok(typeof failure === "object" && failure.message.endsWith(": new"))
    db.close()
})

test("a database created during the first turn is read", async () => {
    const directory = tempDir()
    const watch = await watchOutcome(directory, "s2")
    const db = database(directory, "s2")
    db.add(USER)
    db.add(ERROR, bytes("boom"))
    assert.equal((await watch.check("end_turn") as { code: string }).code, "AGY_ERROR")
    db.close()
})

test("without a usable database only a refusal is a failure", async () => {
    const directory = tempDir()
    writeFileSync(join(directory, "bad.db"), "this is not a database, but long enough to look at")
    const logs: string[] = []
    for (const id of ["missing", "bad", "../escape"]) {
        const watch = await watchOutcome(directory, id, (message) => void logs.push(message))
        assert.equal(await watch.check("end_turn"), undefined, id)
        assert.equal((await watch.check("refusal") as { code: string }).code, "QUOTA_EXHAUSTED", id)
    }
    assert.equal(logs.length, 1, "the unreadable file is logged")
})
