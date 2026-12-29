// The workspace roots an agy session gets: the OpenCode session's directory as `cwd`, plus extra roots from sources
// OpenCode itself treats as reachable, passed as ACP `additionalDirectories`.
import { statSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, relative, resolve, sep } from "node:path"

export interface PermissionRule {
    readonly action: string
    readonly resource: string
    readonly effect: string
}

export interface RootSources {
    /** The session's directory (`session.location.directory`, plus its `subpath`). */
    readonly directory: string
    /** The project's OpenCode worktrees (`ctx.worktree.list`), when the `worktrees` option is on. */
    readonly worktrees: readonly string[]
    /** The agent's and the session's permission rules: `external_directory` allow rules name granted directories. */
    readonly rules: readonly PermissionRule[]
    /** The plugin's `additionalDirectories` option. */
    readonly configured: readonly string[]
}

export interface WorkspaceRoots {
    readonly cwd: string
    readonly additionalDirectories: readonly string[]
}

function expandHome(path: string): string {
    if (path === "~" || path === "$HOME") return homedir()
    if (path.startsWith("~/")) return join(homedir(), path.slice(2))
    if (path.startsWith("$HOME/")) return join(homedir(), path.slice(6))
    return path
}

/**
 * The literal directory an `external_directory` allow rule grants: `/a/b/*` and `/a/b/**` grant `/a/b`. Rules with
 * wildcards elsewhere, relative ones and the catch-all `*` grant no single directory.
 */
export function grantedDirectory(resource: string): string | undefined {
    const trimmed = expandHome(resource.trim()).replace(/\/\*+$/, "").replace(/\/+$/, "")
    if (trimmed.length === 0 || /[*?[\]{}]/.test(trimmed) || !isAbsolute(trimmed)) return undefined
    return resolve(trimmed)
}

function isDirectory(path: string): boolean {
    try {
        return statSync(path).isDirectory()
    } catch {
        return false
    }
}

/** Whether an absolute path is the directory or inside it. A name may start with two dots, such as `..cache`. */
export function within(path: string, directory: string): boolean {
    const rel = relative(directory, path)
    return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * Collects the roots: existing directories only, absolute, without duplicates, and none inside `cwd` (agy already
 * covers those). Order: configured, worktrees, granted directories.
 */
export function workspaceRoots(sources: RootSources): WorkspaceRoots {
    const cwd = resolve(sources.directory)
    const candidates = [
        // A relative one belongs to the session's directory, not to wherever OpenCode's service was started.
        ...sources.configured.map((path) => resolve(cwd, expandHome(path))),
        ...sources.worktrees.map((path) => resolve(path)),
        ...sources.rules
            .filter((rule) => rule.action === "external_directory" && rule.effect === "allow")
            .map((rule) => grantedDirectory(rule.resource))
            .filter((path): path is string => path !== undefined),
    ]
    const roots: string[] = []
    for (const candidate of candidates) {
        if (within(candidate, cwd)) continue
        if (roots.includes(candidate)) continue
        if (!isDirectory(candidate)) continue
        roots.push(candidate)
    }
    return { cwd, additionalDirectories: roots }
}
