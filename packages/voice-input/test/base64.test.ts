import { test } from "node:test"
import assert from "node:assert/strict"
import { base64 } from "../gui/base64.ts"

test("base64 matches Node's encoder for every padding case", () => {
  for (let length = 0; length <= 10; length++) {
    const bytes = Uint8Array.from({ length }, (_, i) => (i * 37 + 250) & 255)
    assert.equal(base64(bytes), Buffer.from(bytes).toString("base64"), `length ${length}`)
  }
})

test("base64 stays correct across chunk boundaries and for every byte value", () => {
  // 3 * 8192 is one chunk: cover exactly one chunk, a chunk and one byte, and a chunk and two bytes.
  for (const length of [3 * 8192, 3 * 8192 + 1, 3 * 8192 + 2, 100_003]) {
    const bytes = Uint8Array.from({ length }, (_, i) => (i * 7919 + (i >> 8)) & 255)
    assert.equal(base64(bytes), Buffer.from(bytes).toString("base64"), `length ${length}`)
  }
})
