import { test } from "node:test"
import assert from "node:assert/strict"
import { acpArgs, readOptions } from "../src/options.ts"

test("defaults: agy from PATH, worktrees on, 10 minute idle timeout", () => {
    const options = readOptions(undefined, {})
    assert.equal(options.agyPath, "agy")
    assert.equal(options.worktrees, true)
    assert.equal(options.idleTimeout, 600_000)
    assert.deepEqual(acpArgs(options), ["acp", "--disable-telemetry"])
})

test("agyPath wins over AGY_BIN, which wins over PATH", () => {
    assert.equal(readOptions({}, { AGY_BIN: "/opt/agy" }).agyPath, "/opt/agy")
    assert.equal(readOptions({ agyPath: "/x/agy" }, { AGY_BIN: "/opt/agy" }).agyPath, "/x/agy")
})

test("extra args pass through, but never ones that take permissions away from OpenCode", () => {
    assert.deepEqual(acpArgs(readOptions({ args: ["--sandbox"] }, {})), ["acp", "--disable-telemetry", "--sandbox"])
    assert.throws(() => readOptions({ args: ["--dangerously-skip-permissions"] }, {}), /must not contain --dangerously-skip-permissions/)
    assert.throws(() => readOptions({ args: ["--login"] }, {}), /must not contain/)
})

test("compactAt defaults to 400K and takes token counts as numbers or K/M strings", () => {
    assert.equal(readOptions(undefined, {}).compactAt, 400_000)
    assert.equal(readOptions({ compactAt: "400K" }, {}).compactAt, 400_000)
    assert.equal(readOptions({ compactAt: "400k" }, {}).compactAt, 400_000)
    assert.equal(readOptions({ compactAt: "0.4M" }, {}).compactAt, 400_000)
    assert.equal(readOptions({ compactAt: " 250000 " }, {}).compactAt, 250_000)
    assert.equal(readOptions({ compactAt: 5000 }, {}).compactAt, 5000)
    assert.equal(readOptions({ compactAt: 0 }, {}).compactAt, 0)
    assert.equal(readOptions({ compactAt: "0" }, {}).compactAt, 0)
    assert.equal(readOptions({ compactAt: 511_999 }, {}).compactAt, 511_999)
})

test("compactAt rejects negatives, malformed strings and values at or above the 512K window", () => {
    for (const value of [-1, "-1", 512_000, "512K", "0.6M", 1e9, Number.NaN, Infinity, "abc", "400 KB", "4 00K", "1.5G", "", "K", true, null, [400]]) {
        assert.throws(() => readOptions({ compactAt: value }, {}), /option "compactAt" must be a token count below 512000/, String(value))
    }
})

test("invalid option types are rejected with the option name", () => {
    assert.throws(() => readOptions({ idleTimeout: "soon" }, {}), /idleTimeout/)
    assert.throws(() => readOptions({ additionalDirectories: "/tmp" }, {}), /additionalDirectories/)
    assert.throws(() => readOptions({ worktrees: "yes" }, {}), /worktrees/)
    assert.throws(() => readOptions({ agyPath: "" }, {}), /agyPath/)
})
