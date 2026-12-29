import { test } from "node:test"
import assert from "node:assert/strict"
import { permissionChecks, permissionPath, selectOption } from "../src/permission.ts"

const paths = { directory: "/work/project", internal: ["/work/project", "/wt/feature"] }
const OPTIONS = [
    { optionId: "allow", kind: "allow_once" },
    { optionId: "always", kind: "allow_always" },
    { optionId: "deny", kind: "reject_once" },
]

test("commands are checked as shell with the command as resource", () => {
    const checks = permissionChecks({ toolCall: { kind: "execute", name: "run_command", title: "Run", rawInput: { CommandLine: "git push" } } }, paths)
    assert.deepEqual(checks.map(({ action, resources }) => ({ action, resources })), [{ action: "shell", resources: ["git push"] }])
    assert.equal(checks[0]!.metadata.tool, "run_command")
})

test("edits inside the session directory are checked as edit with a relative path", () => {
    const checks = permissionChecks({ toolCall: { kind: "edit", locations: [{ path: "/work/project/src/a.ts" }] } }, paths)
    assert.deepEqual(checks.map(({ action, resources }) => ({ action, resources })), [{ action: "edit", resources: ["src/a.ts"] }])
})

test("edits in a project worktree skip external_directory and keep the absolute path", () => {
    const checks = permissionChecks({ toolCall: { kind: "edit", locations: [{ path: "/wt/feature/b.ts" }] } }, paths)
    assert.deepEqual(checks.map(({ action, resources }) => ({ action, resources })), [{ action: "edit", resources: ["/wt/feature/b.ts"] }])
})

test("paths outside the project are checked against external_directory first", () => {
    const checks = permissionChecks({ toolCall: { kind: "read", rawInput: { Path: "/etc/hosts" } } }, paths)
    assert.deepEqual(checks.map(({ action, resources }) => ({ action, resources })), [
        { action: "external_directory", resources: ["/etc/*"] },
        { action: "read", resources: ["/etc/hosts"] },
    ])
})

test("deletes and moves are edits; searches are grep; fetches are webfetch; anything else is agy", () => {
    const action = (kind: string, rawInput?: unknown) => permissionChecks({ toolCall: { kind, title: "T", name: "tool_x", rawInput } }, paths).at(-1)
    assert.equal(action("delete", { Path: "/work/project/x" })!.action, "edit")
    assert.equal(action("move", { Path: "/work/project/x" })!.action, "edit")
    assert.deepEqual(action("search", { Pattern: "foo.*" }), { action: "grep", resources: ["foo.*"], metadata: action("search", { Pattern: "foo.*" })!.metadata })
    assert.deepEqual(action("fetch", { Url: "https://example.com" })!.resources, ["https://example.com"])
    assert.deepEqual(action("think"), { action: "agy", resources: ["tool_x"], metadata: action("think")!.metadata })
    assert.deepEqual(action("other")!.action, "agy")
})

test("permissionPath is relative inside the directory and absolute outside", () => {
    assert.equal(permissionPath("/work/project", paths), ".")
    assert.equal(permissionPath("/work/project/a/b", paths), "a/b")
    assert.equal(permissionPath("/work/projectx/a", paths), "/work/projectx/a")
    assert.equal(permissionPath("/work", paths), "/work")
    // A name that starts with two dots is not the parent directory.
    assert.equal(permissionPath("/work/project/..cache/a", paths), "..cache/a")
    assert.deepEqual(permissionChecks({ toolCall: { kind: "edit", locations: [{ path: "/work/project/..cache/a" }] } }, paths).map((check) => check.action), ["edit"])
})

test("selectOption answers once and never with allow-always", () => {
    assert.deepEqual(selectOption(OPTIONS, true), { outcome: { outcome: "selected", optionId: "allow" } })
    assert.deepEqual(selectOption(OPTIONS, false), { outcome: { outcome: "selected", optionId: "deny" } })
    // Only an "always" option on offer: cancel rather than grant forever.
    assert.deepEqual(selectOption([{ optionId: "always", kind: "allow_always" }], true), { outcome: { outcome: "cancelled" } })
    assert.deepEqual(selectOption(undefined, false), { outcome: { outcome: "cancelled" } })
})
