import { test } from "node:test"
import assert from "node:assert/strict"
import {
    FALLBACK_MODELS,
    groupCatalog,
    modelsFromSession,
    parseAgyModels,
    parseSavedCatalog,
    resolveEffort,
    splitModelId,
    toModelInfo,
} from "../src/catalog.ts"

test("parseAgyModels reads `agy models` lines and skips the progress line", () => {
    const output = "Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-pro-orchestrator\tOrchestrator (Carbon)\n\n"
    assert.deepEqual(parseAgyModels(output), [
        { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
        { id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
    ])
})

test("splitModelId separates effort suffixes only", () => {
    assert.deepEqual(splitModelId("gemini-4-neon-xhigh"), { base: "gemini-4-neon", effort: "xhigh" })
    assert.deepEqual(splitModelId("claude-opus-5-5-low"), { base: "claude-opus-5-5", effort: "low" })
    assert.deepEqual(splitModelId("gemini-pro-orchestrator-neon"), { base: "gemini-pro-orchestrator-neon" })
})

test("groupCatalog turns agy's IDs into base models with variants in agy's order", () => {
    const catalog = groupCatalog(FALLBACK_MODELS)
    const neon = catalog.find((model) => model.id === "gemini-4-neon")
    assert.deepEqual(neon, { id: "gemini-4-neon", name: "Gemini 4 Neon", variants: ["high", "xhigh", "medium", "low"] })
    assert.deepEqual(catalog.find((model) => model.id === "gemini-4-carbon")?.variants, ["medium", "high", "low"])
    assert.deepEqual(catalog.find((model) => model.id === "claude-sonnet-5-5")?.name, "Claude Sonnet 5.5")
    const orchestrator = catalog.find((model) => model.id === "gemini-pro-orchestrator-neon")
    assert.deepEqual(orchestrator, { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", variants: [] })
    assert.deepEqual(
        catalog.map((model) => model.id),
        [
            "gemini-4-neon",
            "gemini-4-carbon",
            "gemini-4-hydrogen",
            "gemini-pro-orchestrator-neon",
            "gemini-pro-orchestrator",
            "gemini-pro-orchestrator-argon",
            "claude-opus-5-5",
            "claude-sonnet-5-5",
        ],
    )
})

test("resolveEffort uses the requested level, else high, else agy's first level", () => {
    const neon = { id: "gemini-4-neon", name: "n", variants: ["high", "low"] }
    const carbonLike = { id: "c", name: "c", variants: ["medium", "low"] }
    assert.equal(resolveEffort(neon, "low"), "low")
    assert.equal(resolveEffort(neon, undefined), "high")
    assert.equal(resolveEffort(neon, "default"), "high")
    assert.equal(resolveEffort(carbonLike, undefined), "medium")
    assert.equal(resolveEffort({ id: "o", name: "o", variants: [] }, "low"), undefined)
})

test("toModelInfo describes an agy provider model with its variants and no cost", () => {
    const info = toModelInfo({ id: "gemini-4-neon", name: "Gemini 4 Neon", variants: ["high", "low"] }) as unknown as Record<string, any>
    assert.equal(info.id, "gemini-4-neon")
    assert.equal(info.providerID, "agy")
    assert.deepEqual(info.variants, [{ id: "high" }, { id: "low" }])
    assert.deepEqual(info.cost, [])
    assert.equal(info.enabled, true)
    // No window for OpenCode: a message's tokens are the turn's real usage, not the context occupancy, so OpenCode must
    // not compact on them. 0 is OpenCode's "unknown".
    assert.equal(info.limit.context, 0)
    assert.equal(info.limit.output, 65_536)
})

test("modelsFromSession reads models.availableModels of session/new", () => {
    assert.deepEqual(modelsFromSession({ models: { availableModels: [{ modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" }, { bad: 1 }] } }), [
        { id: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
    ])
    assert.deepEqual(modelsFromSession({}), [])
})

test("parseSavedCatalog rejects malformed storage", () => {
    assert.equal(parseSavedCatalog(undefined), undefined)
    assert.equal(parseSavedCatalog({ savedAt: "x", models: [] }), undefined)
    assert.equal(parseSavedCatalog({ savedAt: 1, models: [{ id: 3 }] }), undefined)
    assert.deepEqual(parseSavedCatalog({ savedAt: 1, models: [{ id: "a-low", name: "A" }] }), { savedAt: 1, models: [{ id: "a-low", name: "A" }] })
})
