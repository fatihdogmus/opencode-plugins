import { mkdtempSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { AgyLaunch } from "../src/agy-process.ts"

export const FAKE_AGY = fileURLToPath(new URL("./fixtures/fake-agy.mjs", import.meta.url))

export function tempDir(prefix = "agy-acp-test-"): string {
    return mkdtempSync(join(tmpdir(), prefix))
}

/** A launch of the fake agy whose received messages go to `log`. */
export function fakeLaunch(log: string, cwd: string, env: Record<string, string> = {}): AgyLaunch {
    return {
        command: process.execPath,
        args: [FAKE_AGY, "acp", "--disable-telemetry"],
        cwd,
        env: { ...process.env, FAKE_AGY_LOG: log, ...env },
    }
}

export interface LogEntry {
    readonly pid: number
    readonly event: string
    readonly message?: { id?: number; method?: string; params?: any; result?: any }
    readonly childPid?: number
    readonly argv?: string[]
    readonly cwd?: string
    /** `OPENCODE_SESSION_ID` in the fake's environment (`event: "start"`). */
    readonly opencodeSession?: string
    /** A STEPS step the fake has executed (`event: "step"`). */
    readonly step?: string
}

/** How many prompts the fake has taken as steering of a running STEPS turn. */
export function steersSeen(path: string): number {
    return readLog(path).filter((entry) => entry.event === "steer").length
}

/** The STEPS steps the fake has executed so far, in order. */
export function stepsSeen(path: string): string[] {
    return readLog(path)
        .filter((entry) => entry.event === "step")
        .map((entry) => entry.step!)
}

export function readLog(path: string): LogEntry[] {
    if (!existsSync(path)) return []
    return readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as LogEntry)
}

/** The requests (method + params) the fake received, in order. */
export function received(path: string, method?: string): { pid: number; method: string; params: any }[] {
    return readLog(path)
        .filter((entry) => entry.event === "receive" && entry.message?.method !== undefined)
        .map((entry) => ({ pid: entry.pid, method: entry.message!.method!, params: entry.message!.params }))
        .filter((entry) => method === undefined || entry.method === method)
}

/** The agy processes are unref'd; keep the test's event loop alive while it waits on them. */
export function keepAlive(): () => void {
    const timer = setInterval(() => {}, 1000)
    return () => clearInterval(timer)
}

export function pidAlive(pid: number): boolean {
    try {
        process.kill(pid, 0)
        return true
    } catch {
        return false
    }
}

export async function waitFor(check: () => boolean, timeoutMs = 5000, what = "condition"): Promise<void> {
    const start = Date.now()
    while (!check()) {
        if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${what}`)
        await new Promise((resolve) => setTimeout(resolve, 20))
    }
}

export async function collect<T>(stream: ReadableStream<T>): Promise<T[]> {
    const parts: T[] = []
    const reader = stream.getReader()
    for (;;) {
        const { done, value } = await reader.read()
        if (done) return parts
        parts.push(value)
    }
}

export function textOf(parts: readonly { type: string; delta?: string }[], type = "text-delta"): string {
    return parts
        .filter((part) => part.type === type)
        .map((part) => part.delta ?? "")
        .join("")
}
