// Maps agy's `session/request_permission` to OpenCode permission checks, and OpenCode's decision back to agy's options.
import { dirname, isAbsolute, relative, sep } from "node:path"
import { within } from "./directories.ts"
import { BRIDGE_NAME } from "./tool-bridge.ts"

/** The OpenCode action for each ACP tool kind; anything else is checked as `agy`. */
const ACTIONS: Readonly<Record<string, string>> = {
    execute: "shell",
    edit: "edit",
    delete: "edit",
    move: "edit",
    read: "read",
    search: "grep",
    fetch: "webfetch",
}

export const FALLBACK_ACTION = "agy"

export interface PermissionToolCall {
    readonly toolCallId?: string
    readonly name?: string
    readonly title?: string
    readonly kind?: string
    readonly rawInput?: unknown
    readonly locations?: readonly { readonly path?: string }[]
}

export interface PermissionOption {
    readonly optionId: string
    readonly kind: string
    readonly name?: string
}

export interface PermissionRequest {
    readonly sessionId?: string
    readonly toolCall?: PermissionToolCall
    readonly options?: readonly PermissionOption[]
}

/** One `ctx.permission.assert` call. */
export interface PermissionCheck {
    readonly action: string
    readonly resources: readonly string[]
    readonly metadata: Record<string, unknown>
}

export interface PathContext {
    /** The OpenCode session's directory: paths inside it are checked relative to it, as OpenCode's own tools do. */
    readonly directory: string
    /** Directories OpenCode treats as inside the project (the directory itself and the project's worktrees). */
    readonly internal: readonly string[]
}

function field(value: unknown, ...keys: string[]): string | undefined {
    if (typeof value !== "object" || value === null) return undefined
    for (const key of keys) {
        const found = (value as Record<string, unknown>)[key]
        if (typeof found === "string" && found.length > 0) return found
    }
    return undefined
}

/** A path as OpenCode's `read`/`edit` rules see it: relative inside the session directory, absolute outside. */
export function permissionPath(path: string, context: PathContext): string {
    if (!isAbsolute(path)) return path
    if (within(path, context.directory)) {
        const rel = relative(context.directory, path)
        return rel === "" ? "." : rel.split(sep).join("/")
    }
    return path
}

function pathsOf(call: PermissionToolCall): string[] {
    const located = (call.locations ?? []).map((location) => location.path).filter((path): path is string => !!path)
    if (located.length > 0) return [...new Set(located)]
    const single = field(call.rawInput, "path", "Path", "file_path", "FilePath", "TargetFile", "AbsolutePath")
    return single ? [single] : []
}

/**
 * Describes a permission request as OpenCode checks, in order. A path outside the session directory and the
 * project's worktrees is checked against `external_directory` first, as OpenCode's own file tools do.
 */
export function permissionChecks(request: PermissionRequest, context: PathContext): PermissionCheck[] {
    const call = request.toolCall ?? {}
    const kind = call.kind ?? "other"
    const action = ACTIONS[kind] ?? FALLBACK_ACTION
    const tool = call.name ?? kind
    const title = call.title ?? tool
    const metadata = { source: "agy", tool, kind, title }

    if (action === "shell") {
        const command = field(call.rawInput, "command", "Command", "CommandLine", "cmd")
        return [{ action, resources: [command ?? title], metadata }]
    }
    if (action === "webfetch") {
        return [{ action, resources: [field(call.rawInput, "url", "Url", "URL") ?? title], metadata }]
    }
    if (action === "grep") {
        return [{ action, resources: [field(call.rawInput, "pattern", "Pattern", "query", "Query") ?? title], metadata }]
    }
    if (action === "read" || action === "edit") {
        const paths = pathsOf(call)
        if (paths.length === 0) return [{ action, resources: [title], metadata }]
        const external = [
            ...new Set(
                paths
                    .filter((path) => isAbsolute(path) && !context.internal.some((directory) => within(path, directory)))
                    .map((path) => `${dirname(path)}/*`),
            ),
        ]
        const checks: PermissionCheck[] = []
        if (external.length > 0) checks.push({ action: "external_directory", resources: external, metadata })
        checks.push({ action, resources: paths.map((path) => permissionPath(path, context)), metadata })
        return checks
    }
    return [{ action, resources: [tool], metadata }]
}

/** Whether an agy tool call is a call to the plugin's server for OpenCode's tools (see `tool-bridge.ts`). */
export function isBridgeCall(call: { readonly name?: string; readonly rawInput?: unknown } | undefined): boolean {
    return call?.name === "call_mcp_tool" && BRIDGE_NAME.test(field(call.rawInput, "ServerName") ?? "")
}

export type PermissionOutcome = { outcome: { outcome: "selected"; optionId: string } } | { outcome: { outcome: "cancelled" } }

/**
 * Picks agy's one-time option for the decision. Never an "always" option: OpenCode keeps its own saved approvals, and
 * agy must ask again next time. With no one-time option on offer, the request is cancelled (the safe side).
 */
export function selectOption(options: readonly PermissionOption[] | undefined, allowed: boolean): PermissionOutcome {
    const kind = allowed ? "allow_once" : "reject_once"
    const option = options?.find((candidate) => candidate.kind === kind)
    if (option) return { outcome: { outcome: "selected", optionId: option.optionId } }
    return { outcome: { outcome: "cancelled" } }
}
