import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { grantedDirectory, workspaceRoots } from "../src/directories.ts"
import { tempDir } from "./helpers.ts"

test("grantedDirectory reads literal directories from external_directory rules", () => {
    assert.equal(grantedDirectory("/home/me/ref/*"), "/home/me/ref")
    assert.equal(grantedDirectory("/home/me/ref/**"), "/home/me/ref")
    assert.equal(grantedDirectory("/home/me/ref"), "/home/me/ref")
    assert.equal(grantedDirectory("~/ref/*"), join(homedir(), "ref"))
    assert.equal(grantedDirectory("*"), undefined)
    assert.equal(grantedDirectory("/home/*/ref/*"), undefined)
    assert.equal(grantedDirectory("relative/dir/*"), undefined)
})

test("workspaceRoots collects configured dirs, worktrees and granted dirs that exist", () => {
    const root = tempDir()
    const cwd = join(root, "main")
    const worktree = join(root, "worktree", "feature")
    const granted = join(root, "granted")
    const configured = join(root, "configured")
    for (const dir of [cwd, worktree, granted, configured, join(cwd, "inner")]) mkdirSync(dir, { recursive: true })
    const roots = workspaceRoots({
        directory: cwd,
        worktrees: [cwd, worktree, join(root, "missing")],
        rules: [
            { action: "*", resource: "*", effect: "allow" },
            { action: "external_directory", resource: `${granted}/*`, effect: "allow" },
            { action: "external_directory", resource: `${configured}/*`, effect: "allow" },
            { action: "external_directory", resource: `${root}/denied/*`, effect: "deny" },
            { action: "read", resource: `${root}/other/*`, effect: "allow" },
        ],
        configured: [configured, join(cwd, "inner")],
    })
    assert.equal(roots.cwd, cwd)
    // Inside cwd, missing, duplicates, deny rules and non-directory actions are left out.
    assert.deepEqual(roots.additionalDirectories, [configured, worktree, granted])
    // Relative ones start at the session's directory, not at the directory OpenCode's service runs in.
    const relative = workspaceRoots({ directory: cwd, worktrees: [], rules: [], configured: ["", ".", "inner", "../configured", "src"] })
    assert.deepEqual(relative.additionalDirectories, [configured])
})
