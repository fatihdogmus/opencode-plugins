import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { SteerWatch } from "../src/steer.ts"

const DELAY = 250

const enqueued = (inboxID: string, delivery: string, type = "user", sessionID = "ses_1") => ({
    type: "session.inbox.enqueued",
    data: { sessionID, inboxID, item: { type, payload: {}, delivery } },
})
const delivered = (inboxID: string, sessionID = "ses_1") => ({ type: "session.inbox.delivered", data: { sessionID, inboxID } })
const cancelled = (inboxID: string, sessionID = "ses_1") => ({ type: "session.inbox.cancelled", data: { sessionID, inboxID } })
const changed = (inboxID: string, delivery: string, sessionID = "ses_1") => ({
    type: "session.inbox.delivery.changed",
    data: { sessionID, inboxID, delivery },
})

/** A watch on `ses_1` under mocked timers, and how often it reported a due message. */
function setup(t: TestContext) {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const steers = new SteerWatch({ confirmDelay: DELAY })
    const calls: number[] = []
    const watch = steers.watch("ses_1", () => calls.push(calls.length))
    return { steers, watch, calls }
}

test("a steer message is due only after it has waited for the confirmation delay", (t) => {
    const { steers, watch, calls } = setup(t)
    steers.observe(enqueued("inb_1", "steer"))
    assert.equal(watch.due, false)
    t.mock.timers.tick(DELAY - 1)
    assert.equal(watch.due, false)
    assert.equal(calls.length, 0)
    t.mock.timers.tick(1)
    assert.equal(watch.due, true)
    assert.equal(calls.length, 1)
})

test("the default confirmation delay is 250 ms", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const steers = new SteerWatch()
    let due = 0
    const watch = steers.watch("ses_1", () => due++)
    steers.observe(enqueued("inb_1", "steer", "synthetic"))
    t.mock.timers.tick(249)
    assert.equal(due, 0)
    t.mock.timers.tick(1)
    assert.equal(due, 1)
    assert.equal(watch.due, true)
})

test("a message delivered or cancelled before the delay never becomes due, and a due one stops being due when delivered", (t) => {
    const { steers, watch, calls } = setup(t)
    steers.observe(enqueued("inb_1", "steer"))
    steers.observe(enqueued("inb_2", "steer"))
    t.mock.timers.tick(DELAY - 10)
    steers.observe(delivered("inb_1"))
    steers.observe(cancelled("inb_2"))
    t.mock.timers.tick(DELAY * 2)
    assert.equal(watch.due, false)
    assert.equal(calls.length, 0)

    steers.observe(enqueued("inb_3", "steer"))
    t.mock.timers.tick(DELAY)
    assert.equal(watch.due, true)
    steers.observe(delivered("inb_3"))
    assert.equal(watch.due, false)
})

test("due stays true while any due message remains, and onDue runs once per message", (t) => {
    const { steers, watch, calls } = setup(t)
    steers.observe(enqueued("inb_1", "steer"))
    steers.observe(enqueued("inb_2", "steer", "synthetic"))
    t.mock.timers.tick(DELAY)
    assert.equal(calls.length, 2)
    steers.observe(delivered("inb_1"))
    assert.equal(watch.due, true)
    steers.observe(cancelled("inb_2"))
    assert.equal(watch.due, false)
    t.mock.timers.tick(DELAY * 4)
    assert.equal(calls.length, 2)
})

test("queue messages, compactions and moves never count", (t) => {
    const { steers, watch, calls } = setup(t)
    steers.observe(enqueued("inb_q", "queue"))
    steers.observe(enqueued("inb_c", "steer", "compaction"))
    steers.observe(enqueued("inb_m", "steer", "move"))
    t.mock.timers.tick(DELAY * 4)
    assert.equal(watch.due, false)
    assert.equal(calls.length, 0)
    // A change on an item that does not count is ignored too.
    steers.observe(changed("inb_c", "steer"))
    steers.observe(changed("inb_unknown", "steer"))
    t.mock.timers.tick(DELAY * 4)
    assert.equal(watch.due, false)
})

test("a delivery change to steer arms a message and a change to queue disarms it", (t) => {
    const { steers, watch, calls } = setup(t)
    steers.observe(enqueued("inb_1", "queue"))
    t.mock.timers.tick(DELAY * 2)
    assert.equal(watch.due, false)
    steers.observe(changed("inb_1", "steer"))
    t.mock.timers.tick(DELAY - 1)
    assert.equal(watch.due, false)
    // Back to queue before the delay: nothing becomes due.
    steers.observe(changed("inb_1", "queue"))
    t.mock.timers.tick(DELAY * 2)
    assert.equal(watch.due, false)
    assert.equal(calls.length, 0)

    steers.observe(changed("inb_1", "steer"))
    t.mock.timers.tick(DELAY)
    assert.equal(watch.due, true)
    // A due message that is changed to queue no longer counts.
    steers.observe(changed("inb_1", "queue"))
    assert.equal(watch.due, false)
})

test("messages of other sessions are ignored", (t) => {
    const { steers, watch, calls } = setup(t)
    steers.observe(enqueued("inb_other", "steer", "user", "ses_2"))
    t.mock.timers.tick(DELAY * 4)
    assert.equal(calls.length, 0)
    assert.equal(watch.due, false)
})

test("a message from before watch() counts while it is pending", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const steers = new SteerWatch({ confirmDelay: DELAY })
    steers.observe(enqueued("inb_old", "steer"))
    steers.observe(enqueued("inb_gone", "steer"))
    t.mock.timers.tick(DELAY)
    steers.observe(delivered("inb_gone"))
    steers.observe(enqueued("inb_new", "steer"))
    let due = 0
    const watch = steers.watch("ses_1", () => due++)
    assert.equal(watch.due, true, "inb_old has waited long enough already")
    t.mock.timers.tick(DELAY)
    assert.equal(due, 1, "inb_new became due during the watch")
    steers.observe(delivered("inb_old"))
    assert.equal(watch.due, true)
    steers.observe(delivered("inb_new"))
    assert.equal(watch.due, false)
})

test("clear() forgets pending messages and their timers", (t) => {
    const { steers, watch, calls } = setup(t)
    steers.observe(enqueued("inb_1", "steer"))
    t.mock.timers.tick(DELAY)
    steers.observe(enqueued("inb_2", "steer"))
    steers.clear()
    assert.equal(watch.due, false)
    t.mock.timers.tick(DELAY * 4)
    assert.equal(calls.length, 1)
    assert.equal(watch.due, false)
})

test("a stopped watch reports nothing; a replaced watch's handle cannot stop the new one", (t) => {
    const { steers, watch, calls } = setup(t)
    steers.observe(enqueued("inb_1", "steer"))
    watch.stop()
    t.mock.timers.tick(DELAY * 4)
    assert.equal(calls.length, 0)
    assert.equal(watch.due, false)
    steers.observe(delivered("inb_1"))

    const first = steers.watch("ses_1", () => calls.push(1))
    const second = steers.watch("ses_1", () => calls.push(2))
    first.stop()
    steers.observe(enqueued("inb_3", "steer"))
    t.mock.timers.tick(DELAY)
    assert.deepEqual(calls, [2])
    assert.equal(second.due, true)
})

test("malformed events do not throw and change nothing", (t) => {
    const { steers, watch, calls } = setup(t)
    const malformed: unknown[] = [
        undefined,
        null,
        42,
        "session.inbox.enqueued",
        {},
        { type: "session.inbox.enqueued" },
        { type: "session.inbox.enqueued", data: null },
        { type: "session.inbox.enqueued", data: { sessionID: "ses_1" } },
        { type: "session.inbox.enqueued", data: { sessionID: "ses_1", inboxID: "inb_1" } },
        { type: "session.inbox.enqueued", data: { sessionID: "ses_1", inboxID: "inb_1", item: "steer" } },
        { type: "session.inbox.enqueued", data: { sessionID: 1, inboxID: "inb_1", item: { type: "user", delivery: "steer" } } },
        { type: "session.inbox.delivery.changed", data: { sessionID: "ses_1", inboxID: "inb_1" } },
        { type: "session.inbox.delivered", data: { sessionID: "ses_1" } },
        { type: "session.something.else", data: { sessionID: "ses_1", inboxID: "inb_1" } },
        { type: 7, data: { sessionID: "ses_1", inboxID: "inb_1" } },
    ]
    for (const event of malformed) assert.doesNotThrow(() => steers.observe(event))
    t.mock.timers.tick(DELAY * 4)
    assert.equal(watch.due, false)
    assert.equal(calls.length, 0)
})

test("an onDue that throws does not break event delivery", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const steers = new SteerWatch({ confirmDelay: DELAY })
    const watch = steers.watch("ses_1", () => {
        throw new Error("boom")
    })
    steers.observe(enqueued("inb_1", "steer"))
    assert.doesNotThrow(() => t.mock.timers.tick(DELAY))
    assert.equal(watch.due, true)
})
