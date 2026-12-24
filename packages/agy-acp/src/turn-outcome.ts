// Whether an agy turn really succeeded. agy reports an upstream failure (quota, network, a rejected request) as an
// ordinary chat message and `end_turn`; only its session database says that the turn ended on an error step.
//
// The approach and the error patterns are adapted from T3 Code's AntigravityTurnOutcome.ts
// (https://github.com/pingdotgg/t3code), MIT License, Copyright (c) 2026 T3 Tools Inc.; see this package's LICENSE.
import { lstat } from "node:fs/promises"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"

/** Step types and the "done" status of agy's native trajectory. */
const PLANNER_RESPONSE = 15
const ERROR_MESSAGE = 17
const DONE = 3

/** The error text leads the payload; a long stack trace follows it. */
const MAX_ERROR_BYTES = 16_384
const MAX_PLANNER_BYTES = 1024 * 1024
const SESSION_ID = /^[\w-]+$/

/** The harness's rendering of a Google API error. A message stops at the next error, so the match stays linear. */
const API_ERROR = /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s
/** agy 1.5+: `STATUS (code NNN): message`. */
const STATUS_ERROR = /((?<![A-Z_])[A-Z_]+|\d{3}) \(code (\d{3})\): (\P{Cc}+)/u
const QUOTA_EXHAUSTED = /\breason"?\s*:\s*"?QUOTA_EXHAUSTED\b/
const VALIDATION_REQUIRED = /\breason"?\s*:\s*"?VALIDATION_REQUIRED\b/
/** Failures that sit in agy's saved history, so every later prompt to that session fails the same way. */
const BROKEN_HISTORY: readonly (readonly [RegExp, string])[] = [
    [
        /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/,
        "agy's saved conversation can no longer be sent to the model",
    ],
    [/\bmediaresolve: request inline media budget exceeded\b/, "agy's saved conversation holds more images or audio than it can send to the model"],
    [/\breason"?\s*:\s*"?INVALID_MEDIA\b/, "agy's saved conversation contains empty or corrupted media"],
]
const STREAM_IDLE_TIMEOUT = /\brequest failed: stream idle timeout\b/
const NETWORK =
    /There was a network issue connecting to the server, please try again\.|\b(?:stream reading error|request failed: (?:Post|Get) "https?:\/\/[^"\n]{1,512}"): [^\n]{0,256}(?:unexpected EOF|(?<![A-Za-z0-9_])EOF|connection reset by peer|broken pipe|network is unreachable|no such host|TLS handshake timeout|i\/o timeout|context deadline exceeded|connection refused|use of closed network connection)(?![A-Za-z_])/

const DURATION = "((?:\\d+(?:\\.\\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)"
const RESET_TIMESTAMP = /\bquotaResetTimeStamp"?\s*:\s*"?([^\s\]",}]+)/
const RESET_DELAYS = [
    new RegExp(`\\bquotaResetDelay"?\\s*:\\s*"?${DURATION}(?=[\\s\\]",}])`),
    new RegExp(`\\bretryDelay"?\\s*:\\s*"?${DURATION}(?=[\\s\\]",}])`),
    new RegExp(`\\b[Rr]esets? (?:in|after) ${DURATION}(?!\\w|\\.\\d)`),
]
const UNIT_MS: Readonly<Record<string, number>> = { ns: 1e-6, us: 1e-3, µs: 1e-3, μs: 1e-3, ms: 1, s: 1000, m: 60_000, h: 3_600_000 }

export interface TurnFailure {
    readonly message: string
    readonly code: string
    /** The failure is in agy's saved history: the session must be replaced, not resumed. */
    readonly broken: boolean
}

/** A turn agy reported as finished although it ended on an error. */
export class AgyTurnError extends Error {
    readonly code: string

    constructor(failure: TurnFailure) {
        super(failure.message)
        this.name = "AgyTurnError"
        this.code = failure.code
    }
}

function resetAt(text: string, now: number): Date | undefined {
    const stamp = Date.parse(RESET_TIMESTAMP.exec(text)?.[1] ?? "")
    if (Number.isFinite(stamp)) return new Date(stamp)
    for (const pattern of RESET_DELAYS) {
        const delay = pattern.exec(text)?.[1]
        if (!delay) continue
        let ms = 0
        for (const [, amount, unit] of delay.matchAll(/(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g)) ms += Number(amount) * UNIT_MS[unit!]!
        if (ms > 0) return new Date(now + ms)
    }
    return undefined
}

const ERROR_LEAD = "Agent execution terminated due to error."

/** The one-line error agy's harness puts after its lead sentence (protobuf field 2 of the error record). */
function harnessMessage(payload: Uint8Array): string | undefined {
    const bytes = Buffer.from(payload)
    const lead = bytes.indexOf(ERROR_LEAD)
    if (lead < 0) return undefined
    let offset = lead + ERROR_LEAD.length
    if (bytes[offset++] !== 0x12) return undefined
    let length = 0
    for (let shift = 0; shift < 28; shift += 7) {
        const byte = bytes[offset++]
        if (byte === undefined) return undefined
        length += (byte & 0x7f) * 2 ** shift
        if (byte < 0x80) break
    }
    const line = bytes.toString("utf8", offset, Math.min(offset + length, offset + 1000)).split("\n")[0]!.trim()
    return line.length > 0 ? line : undefined
}

/** Classifies an error step's payload (or, without one, agy's `refusal`, which means an exhausted quota). */
export function describeFailure(payload: Uint8Array | undefined, now = Date.now()): TurnFailure {
    const text = payload ? new TextDecoder().decode(payload) : ""
    const api = API_ERROR.exec(text)
    const status = api ? undefined : STATUS_ERROR.exec(text)
    const http = api?.[1] ?? status?.[2]
    const message = (api?.[2] ?? status?.[3])?.trim()
    const code = api?.[3] ?? status?.[1]
    const failure = (value: string, fallbackCode: string, broken = false): TurnFailure => ({ message: value, code: fallbackCode, broken })

    if (!payload || QUOTA_EXHAUSTED.test(text)) {
        const reset = resetAt(text, now)
        return failure(`Antigravity quota reached${reset ? `; it resets at ${reset.toLocaleString()}` : ""}.`, "QUOTA_EXHAUSTED")
    }
    for (const [pattern, reason] of BROKEN_HISTORY) {
        if (pattern.test(text)) return failure(`${reason}. The next message starts a new agy session with this conversation's text.`, "BROKEN_HISTORY", true)
    }
    if (VALIDATION_REQUIRED.test(text)) {
        return failure('Google asks you to verify your account. Run "agy" in a terminal and follow its instructions, then retry.', "VALIDATION_REQUIRED")
    }
    if (http !== undefined && message) {
        const reset = http === "429" || code === "RESOURCE_EXHAUSTED" ? resetAt(text, now) : undefined
        return failure(`Antigravity request failed (${http} ${code}): ${message}${reset ? ` (resets at ${reset.toLocaleString()})` : ""}`, code!)
    }
    if (STREAM_IDLE_TIMEOUT.test(text)) return failure("Antigravity timed out waiting for a response from its server. Retry the turn.", "STREAM_IDLE_TIMEOUT")
    if (NETWORK.test(text)) return failure("Antigravity had a network problem. Retry the turn.", "NETWORK_ERROR")
    const harness = harnessMessage(payload)
    return failure(`Antigravity stopped the turn because of an error${harness ? `: ${harness}` : "."}`, "AGY_ERROR")
}

/** The length-delimited fields of a protobuf message; throws on malformed input. */
function* fields(bytes: Uint8Array): Generator<readonly [number, Uint8Array]> {
    let offset = 0
    const varint = () => {
        let value = 0
        for (let shift = 0; shift < 64; shift += 7) {
            const byte = bytes[offset++]
            if (byte === undefined) throw new Error("truncated varint")
            value += (byte & 0x7f) * 2 ** shift
            if (byte < 0x80) return value
        }
        throw new Error("overlong varint")
    }
    while (offset < bytes.length) {
        const key = varint()
        const wire = key % 8
        if (wire === 0) varint()
        else if (wire === 1) offset += 8
        else if (wire === 5) offset += 4
        else if (wire === 2) {
            const length = varint()
            if (offset + length > bytes.length) throw new Error("truncated field")
            yield [Math.floor(key / 8), bytes.subarray(offset, offset + length)]
            offset += length
        } else throw new Error("unsupported wire type")
    }
}

/** Whether a model reply (`PLANNER_RESPONSE`, field 20) calls no tool (field 7), so nothing follows it. */
function isFinalReply(payload: Uint8Array): boolean {
    try {
        const reply = [...fields(payload)].find(([number]) => number === 20)?.[1]
        return reply !== undefined && ![...fields(reply)].some(([number]) => number === 7)
    } catch {
        return false
    }
}

interface File {
    readonly dev: number
    readonly ino: number
}

async function ownFile(path: string): Promise<File | "missing" | undefined> {
    try {
        const info = await lstat(path)
        return info.isFile() ? { dev: info.dev, ino: info.ino } : undefined
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : undefined
    }
}

async function read<T>(path: string, query: (database: DatabaseSync) => T): Promise<T> {
    // Imported here, so a runtime without node:sqlite only loses this check.
    const { DatabaseSync } = await import("node:sqlite")
    const database = new DatabaseSync(path, { readOnly: true })
    try {
        database.exec("PRAGMA busy_timeout = 100")
        return query(database)
    } finally {
        database.close()
    }
}

function lastIndex(database: DatabaseSync): number {
    const steps = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get()
    const index = steps && database.prepare("SELECT max(idx) AS idx FROM steps").get()?.idx
    return typeof index === "number" ? index : -1
}

export interface OutcomeWatch {
    /**
     * What the session database says about the prompt sent after the watch began: a failure, `completed` when the model
     * gave its final reply, or `undefined` when it proves neither. Without a readable database only `refusal` is a failure.
     */
    check(stopReason: string | undefined): Promise<TurnFailure | "completed" | undefined>
}

/** Remembers where the session's log ends now; call it right before sending the prompt. The database is only read. */
export async function watchOutcome(directory: string, sessionId: string, log?: (message: string, detail?: unknown) => void): Promise<OutcomeWatch> {
    const path = join(directory, `${sessionId}.db`)
    const typedOnly = (stopReason: string | undefined) => (stopReason === "refusal" ? describeFailure(undefined) : undefined)
    const blind: OutcomeWatch = { check: async (stopReason) => typedOnly(stopReason) }
    if (!SESSION_ID.test(sessionId)) return blind
    const before = await ownFile(path)
    if (before === undefined) return blind
    let start = -1
    if (before !== "missing") {
        try {
            start = await read(path, lastIndex)
        } catch (error) {
            log?.("could not read agy's session database; a failed turn may look successful", error)
            return blind
        }
    }
    return {
        check: async (stopReason) => {
            const after = await ownFile(path)
            if (after === undefined || after === "missing") return typedOnly(stopReason)
            if (before !== "missing" && (after.dev !== before.dev || after.ino !== before.ino)) return typedOnly(stopReason)
            try {
                return await read(path, (database) => {
                    if (lastIndex(database) <= start) return typedOnly(stopReason)
                    const step = database.prepare("SELECT idx, step_type AS type, status, step_format AS format FROM steps ORDER BY idx DESC LIMIT 1").get()!
                    const payload = (limit: number) => {
                        const value = database.prepare("SELECT substr(step_payload, 1, ?) AS payload FROM steps WHERE idx = ?").get(limit, step.idx!)?.payload
                        return value instanceof Uint8Array ? value : new Uint8Array()
                    }
                    if (step.type === ERROR_MESSAGE) return describeFailure(payload(MAX_ERROR_BYTES))
                    if (stopReason === "refusal") return typedOnly(stopReason)
                    const replied = step.type === PLANNER_RESPONSE && step.status === DONE && step.format === 0
                    return replied && isFinalReply(payload(MAX_PLANNER_BYTES)) ? "completed" : undefined
                })
            } catch (error) {
                log?.("could not read agy's session database; a failed turn may look successful", error)
                return typedOnly(stopReason)
            }
        },
    }
}
