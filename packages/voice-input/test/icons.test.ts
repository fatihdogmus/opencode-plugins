import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"

// IconName accepts any string, so typecheck can't catch an unknown icon; Desktop draws a folder in its place.
test("every icon the desktop part uses is built in or ships in gui/icons", () => {
  const require = createRequire(import.meta.url)
  const types = readFileSync(require.resolve("@opencode/plugin/gui-experimental/opencode.d.ts"), "utf8")
  const union = types.match(/type BuiltinIconName =([^;]*);/)?.[1] ?? ""
  const builtin = new Set([...union.matchAll(/"([^"]+)"/g)].map((match) => match[1]))
  assert.ok(builtin.size > 100, "found the built-in icon names")

  const source = readFileSync(new URL("../gui/init.ts", import.meta.url), "utf8")
  const own = [...source.matchAll(/"voice-input:([\w-]+)"/g)].map((match) => match[1])
  // Every quoted name on an `icon:` line, ternaries included.
  const named = [...source.matchAll(/\bicon:[^,\n]*/g)].flatMap((line) =>
    [...line[0].matchAll(/"([\w-]+)"/g)].map((match) => match[1]),
  )

  assert.ok(own.length > 0, "uses its own mic icon")
  for (const name of own) assert.ok(existsSync(new URL(`../gui/icons/${name}.svg`, import.meta.url)), `gui/icons/${name}.svg`)
  assert.ok(named.length > 0, "found the built-in icons it uses")
  for (const name of new Set(named)) assert.ok(builtin.has(name), `"${name}" is not a built-in icon`)
})
