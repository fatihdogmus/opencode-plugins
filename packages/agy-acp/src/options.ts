// The plugin's options (the `options` object of its `plugins` entry).
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { CONTEXT_WINDOW } from "./catalog.ts"

export interface AgyOptions {
    /** The `agy` executable: the `agyPath` option, else `AGY_BIN`, else `agy` from PATH. */
    readonly agyPath: string
    /** Extra flags for `agy acp` (for example `--sandbox`). */
    readonly args: readonly string[]
    /** An idle `agy` process is stopped after this many milliseconds; its session is resumed on the next turn. */
    readonly idleTimeout: number
    /** Extra workspace roots for every agy session. */
    readonly additionalDirectories: readonly string[]
    /** Whether the project's OpenCode worktrees become workspace roots too. */
    readonly worktrees: boolean
    /** Longest conversation handoff sent to a fresh agy session, in characters. */
    readonly handoffLimit: number
    /** Longest text appended to agy's system prompt, in characters. */
    readonly appendLimit: number
    /** Whether agy's own tool calls are shown in OpenCode as completed tool parts. */
    readonly showTools: boolean
    /** Whether known agy tools are shown as OpenCode's native tools (`read`, `edit`, `shell`, …). */
    readonly nativeTools: boolean
    /** When set, session starts, permission decisions and turn ends are appended to this file as JSON lines. */
    readonly logFile?: string
    /**
     * Context occupancy, in tokens, at which agy's `/compact` runs before the next turn; `0` disables. Below the
     * declared context window, where agy compacts on its own.
     */
    readonly compactAt: number
    /** A turn with no sign of life from agy for this many milliseconds, and no tool or permission open, is ended; `0` disables. */
    readonly inactivityTimeout: number
    /** The ACP sign-in method selected when agy starts; `false` leaves the choice to agy. */
    readonly authMethod: string | false
    /** OpenCode's own tools that agy can call, as far as OpenCode offers them to the agent; empty turns this off. */
    readonly openCodeTools: readonly string[]
}

const DEFAULTS = {
    openCodeTools: ["subagent", "execute", "question", "skill"],
    idleTimeout: 10 * 60_000,
    handoffLimit: 24_000,
    appendLimit: 120_000,
    compactAt: 400_000,
    inactivityTimeout: 15 * 60_000,
    authMethod: "oauth-personal",
}

const UNITS: Readonly<Record<string, number>> = { "": 1, k: 1_000, m: 1_000_000 }

/**
 * Reads a token count: a non-negative number, or a string like `"400000"`, `"400K"` or `"0.4M"`. `0` disables
 * compaction; a value at or above the declared context window is rejected, since agy compacts there on its own.
 */
export function parseCompactAt(value: unknown, fallback: number = DEFAULTS.compactAt): number {
    const invalid = () =>
        new Error(
            `agy-acp: option "compactAt" must be a token count below ${CONTEXT_WINDOW} (a number, or a string like "400K" or "0.4M"); 0 disables it`,
        )
    if (value === undefined) return fallback
    let tokens: number
    if (typeof value === "number") {
        tokens = value
    } else if (typeof value === "string") {
        const match = /^\s*(\d+(?:\.\d+)?|\.\d+)\s*([kKmM]?)\s*$/.exec(value)
        if (!match) throw invalid()
        tokens = Number(match[1]) * UNITS[match[2]!.toLowerCase()]!
    } else {
        throw invalid()
    }
    const rounded = Math.round(tokens)
    if (!Number.isFinite(tokens) || tokens < 0 || rounded >= CONTEXT_WINDOW) throw invalid()
    return rounded
}

/** Flags that would hand agy's permission decisions away from OpenCode, or that are not for a long-lived client. */
const FORBIDDEN_ARGS = ["--dangerously-skip-permissions", "--login", "--worker", "--stdio"]

function strings(value: unknown, name: string): string[] {
    if (value === undefined) return []
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
        throw new Error(`agy-acp: option "${name}" must be an array of strings`)
    }
    return value as string[]
}

function positive(value: unknown, name: string, fallback: number): number {
    if (value === undefined) return fallback
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        throw new Error(`agy-acp: option "${name}" must be a non-negative number`)
    }
    return value
}

export function readOptions(raw: Readonly<Record<string, unknown>> | undefined, env: NodeJS.ProcessEnv = process.env): AgyOptions {
    const options = raw ?? {}
    const agyPath = options.agyPath
    if (agyPath !== undefined && (typeof agyPath !== "string" || agyPath.length === 0)) {
        throw new Error('agy-acp: option "agyPath" must be a non-empty string')
    }
    const args = strings(options.args, "args")
    const forbidden = args.find((arg) => FORBIDDEN_ARGS.includes(arg.split("=")[0]!))
    if (forbidden) throw new Error(`agy-acp: option "args" must not contain ${forbidden}; OpenCode decides agy's permissions`)
    if (options.worktrees !== undefined && typeof options.worktrees !== "boolean") {
        throw new Error('agy-acp: option "worktrees" must be a boolean')
    }
    if (options.nativeTools !== undefined && typeof options.nativeTools !== "boolean") {
        throw new Error('agy-acp: option "nativeTools" must be a boolean')
    }
    if (options.showTools !== undefined && typeof options.showTools !== "boolean") {
        throw new Error('agy-acp: option "showTools" must be a boolean')
    }
    if (options.logFile !== undefined && (typeof options.logFile !== "string" || options.logFile.length === 0)) {
        throw new Error('agy-acp: option "logFile" must be a non-empty string')
    }
    const authMethod = options.authMethod
    if (authMethod !== undefined && authMethod !== false && (typeof authMethod !== "string" || authMethod.length === 0)) {
        throw new Error("agy-acp: option \"authMethod\" must be a non-empty string or false")
    }
    return {
        agyPath: (agyPath as string | undefined) ?? (env.AGY_BIN && env.AGY_BIN.length > 0 ? env.AGY_BIN : "agy"),
        args,
        idleTimeout: positive(options.idleTimeout, "idleTimeout", DEFAULTS.idleTimeout),
        additionalDirectories: strings(options.additionalDirectories, "additionalDirectories"),
        worktrees: (options.worktrees as boolean | undefined) ?? true,
        handoffLimit: positive(options.handoffLimit, "handoffLimit", DEFAULTS.handoffLimit),
        appendLimit: positive(options.appendLimit, "appendLimit", DEFAULTS.appendLimit),
        showTools: (options.showTools as boolean | undefined) ?? true,
        nativeTools: (options.nativeTools as boolean | undefined) ?? true,
        ...(typeof options.logFile === "string" ? { logFile: options.logFile } : {}),
        compactAt: parseCompactAt(options.compactAt),
        inactivityTimeout: positive(options.inactivityTimeout, "inactivityTimeout", DEFAULTS.inactivityTimeout),
        authMethod: authMethod ?? DEFAULTS.authMethod,
        openCodeTools: options.openCodeTools === undefined ? DEFAULTS.openCodeTools : strings(options.openCodeTools, "openCodeTools"),
    }
}

/** The value of an `agy acp` flag in the extra args (`--flag value` or `--flag=value`, with `-` or `_`); the last one wins. */
function flag(args: readonly string[], name: string): string | undefined {
    let value: string | undefined
    for (const [index, arg] of args.entries()) {
        const [key, ...rest] = arg.split("=")
        if (key!.replaceAll("_", "-") !== name) continue
        value = rest.length > 0 ? rest.join("=") : args[index + 1]
    }
    return value
}

/** Where agy keeps its session databases: `~/.gemini/antigravity-cli/conversations`, unless the extra args move it. */
export function conversationsDirectory(options: Pick<AgyOptions, "args">, home = homedir()): string {
    return join(resolve(home, flag(options.args, "--gemini-dir") ?? ".gemini"), flag(options.args, "--app-data-dir") ?? "antigravity-cli", "conversations")
}

/** The `agy acp` arguments: telemetry off, then the user's extra flags. Never `--dangerously-skip-permissions`. */
export function acpArgs(options: AgyOptions): string[] {
    return ["acp", "--disable-telemetry", ...options.args]
}
