import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { readClientFile } from "../src/client-files.ts"
import type { PermissionCheck } from "../src/permission.ts"
import { tempDir } from "./helpers.ts"

function project() {
    const root = realpathSync(tempDir())
    const directory = join(root, "project")
    mkdirSync(directory)
    const checks: PermissionCheck[] = []
    const assertAll = async (check: PermissionCheck) => void checks.push(check)
    return { root, directory, checks, assertAll, context: { directory, internal: [directory] } }
}

test("a file is read whole or by lines", async () => {
    const { directory, context, assertAll, checks } = project()
    writeFileSync(join(directory, "a.txt"), "one\ntwo\nthree\n")
    const path = join(directory, "a.txt")
    assert.deepEqual(await readClientFile({ path }, context, assertAll), { content: "one\ntwo\nthree\n" })
    assert.deepEqual(await readClientFile({ path, line: 2, limit: 1 }, context, assertAll), { content: "two" })
    assert.deepEqual(checks[0]!.resources, ["a.txt"])
    assert.equal(checks[0]!.action, "read")
})

test("a link out of the project is checked as the file it points to", async () => {
    const { root, directory, context, assertAll, checks } = project()
    writeFileSync(join(root, "outside.txt"), "x")
    symlinkSync(join(root, "outside.txt"), join(directory, "link.txt"))
    await readClientFile({ path: join(directory, "link.txt") }, context, assertAll)
    assert.deepEqual(checks.map(({ action, resources }) => ({ action, resources })), [
        { action: "external_directory", resources: [`${root}/*`] },
        { action: "read", resources: [join(root, "outside.txt")] },
    ])
    const denied = readClientFile({ path: join(directory, "link.txt") }, context, async () => Promise.reject(new Error("no")))
    await assert.rejects(denied, /was not permitted/)
})

test("missing files, directories and binary files are refused", async () => {
    const { directory, context, assertAll } = project()
    writeFileSync(join(directory, "bin"), new Uint8Array([0xff, 0xfe, 0x00]))
    writeFileSync(join(directory, "nul"), "a\0b")
    await assert.rejects(readClientFile({}, context, assertAll), /path is required/)
    await assert.rejects(readClientFile({ path: join(directory, "none") }, context, assertAll), /File not found/)
    await assert.rejects(readClientFile({ path: directory }, context, assertAll), /Not a text file/)
    await assert.rejects(readClientFile({ path: join(directory, "bin") }, context, assertAll), /Not a UTF-8 text file/)
    await assert.rejects(readClientFile({ path: join(directory, "nul") }, context, assertAll), /Not a text file/)
})
