// The agy model catalog: agy's full model IDs (`gemini-4-neon-high`) grouped into base models with effort variants.
import { execFile } from "node:child_process"
import type { Model } from "@opencode/plugin"

export const PROVIDER_ID = "agy"

/** Effort suffixes agy appends to a base model ID; anything else is part of the model name. */
export const EFFORT_LEVELS: readonly string[] = ["minimal", "low", "medium", "high", "xhigh", "max"]

/** One model as agy lists it (`agy models`, or `models.availableModels` of ACP `session/new`). */
export interface AgyModel {
    readonly id: string
    readonly name: string
}

/** A base model: the OpenCode model, with agy's effort levels as variants, in agy's order. */
export interface CatalogModel {
    readonly id: string
    readonly name: string
    readonly variants: readonly string[]
}

/** Used until agy has been asked (agy 1.5.29, 2026-12-11). */
export const FALLBACK_MODELS: readonly AgyModel[] = [
    ["gemini-4-neon-high", "Gemini 4 Neon (High)"],
    ["gemini-4-neon-xhigh", "Gemini 4 Neon (XHigh)"],
    ["gemini-4-neon-medium", "Gemini 4 Neon (Medium)"],
    ["gemini-4-neon-low", "Gemini 4 Neon (Low)"],
    ["gemini-4-carbon-medium", "Gemini 4 Carbon (Medium)"],
    ["gemini-4-carbon-high", "Gemini 4 Carbon (High)"],
    ["gemini-4-carbon-low", "Gemini 4 Carbon (Low)"],
    ["gemini-4-hydrogen-high", "Gemini 4 Hydrogen (High)"],
    ["gemini-4-hydrogen-xhigh", "Gemini 4 Hydrogen (XHigh)"],
    ["gemini-4-hydrogen-medium", "Gemini 4 Hydrogen (Medium)"],
    ["gemini-4-hydrogen-low", "Gemini 4 Hydrogen (Low)"],
    ["gemini-pro-orchestrator-neon", "Orchestrator (Neon)"],
    ["gemini-pro-orchestrator", "Orchestrator (Carbon)"],
    ["gemini-pro-orchestrator-argon", "Orchestrator (Argon)"],
    ["claude-opus-5-5-low", "Claude Opus 5.5 (Low)"],
    ["claude-opus-5-5-medium", "Claude Opus 5.5 (Medium)"],
    ["claude-opus-5-5-high", "Claude Opus 5.5 (High)"],
    ["claude-sonnet-5-5-low", "Claude Sonnet 5.5 (Low)"],
    ["claude-sonnet-5-5-medium", "Claude Sonnet 5.5 (Medium)"],
    ["claude-sonnet-5-5-high", "Claude Sonnet 5.5 (High)"],
].map(([id, name]) => ({ id: id!, name: name! }))

/**
 * agy's effective context window, the bound for `compactAt`. agy reports 1,048,576 (`usage_update.size`), but
 * `agy acp` compacts on its own at about 512,000 tokens and ignores `AGY_CLI_AUTO_COMPACT_OVERRIDE`
 * (google-antigravity/antigravity-cli#1812, agy 1.5.29), so a conversation never holds more than that.
 */
export const CONTEXT_WINDOW = 512_000
/**
 * The context window declared to OpenCode: `0`, which OpenCode reads as unknown. OpenCode takes the last message's
 * tokens as the context occupancy, for its context meter and for automatic compaction, but an agy message carries the
 * turn's real usage, summed over agy's internal model calls (often many times `CONTEXT_WINDOW`). With an unknown window
 * OpenCode never compacts on that sum, and its meter shows tokens without a percentage. agy compacts its own context
 * (on its own and through `compactAt`), which OpenCode's compaction never reaches anyway.
 */
export const DECLARED_CONTEXT = 0
const OUTPUT_LIMIT = 65_536

/** Parses `agy models` output: one `<id>\t<name>` per line; other lines (progress text) are ignored. */
export function parseAgyModels(output: string): AgyModel[] {
    const models: AgyModel[] = []
    for (const line of output.split("\n")) {
        const match = /^([a-z0-9][a-z0-9._-]*)\t+(.+)$/i.exec(line.trim())
        if (match) models.push({ id: match[1]!, name: match[2]!.trim() })
    }
    return models
}

/** Reads the models from ACP `session/new` (`models.availableModels`). */
export function modelsFromSession(response: unknown): AgyModel[] {
    const available = (response as { models?: { availableModels?: unknown } } | undefined)?.models?.availableModels
    if (!Array.isArray(available)) return []
    return available.flatMap((entry: unknown) => {
        const { modelId, name } = (entry ?? {}) as { modelId?: unknown; name?: unknown }
        return typeof modelId === "string" ? [{ id: modelId, name: typeof name === "string" ? name : modelId }] : []
    })
}

/** Splits `gemini-4-neon-high` into `gemini-4-neon` and `high`; IDs without an effort suffix have none. */
export function splitModelId(id: string): { base: string; effort?: string } {
    const dash = id.lastIndexOf("-")
    const suffix = dash > 0 ? id.slice(dash + 1) : ""
    return EFFORT_LEVELS.includes(suffix) ? { base: id.slice(0, dash), effort: suffix } : { base: id }
}

/** Groups agy's model IDs into base models, keeping agy's order of models and of each model's levels. */
export function groupCatalog(models: readonly AgyModel[]): CatalogModel[] {
    const grouped = new Map<string, { name: string; variants: string[] }>()
    for (const model of models) {
        const { base, effort } = splitModelId(model.id)
        let entry = grouped.get(base)
        if (!entry) {
            entry = { name: effort ? model.name.replace(/\s*\([^)]*\)\s*$/, "") || base : model.name, variants: [] }
            grouped.set(base, entry)
        }
        if (effort && !entry.variants.includes(effort)) entry.variants.push(effort)
    }
    return [...grouped].map(([id, { name, variants }]) => ({ id, name, variants }))
}

/**
 * The effort to run when the request names none (or one the model lacks): `high` when the model has it, which is what
 * agy itself starts sessions on, else the first level agy lists for the model.
 */
export function resolveEffort(model: CatalogModel | undefined, requested: string | undefined): string | undefined {
    if (!model || model.variants.length === 0) return undefined
    if (requested && model.variants.includes(requested)) return requested
    return model.variants.includes("high") ? "high" : model.variants[0]
}

/** The OpenCode model definition for one base model. */
export function toModelInfo(model: CatalogModel): Model.Info {
    const info = {
        id: model.id,
        modelID: model.id,
        providerID: PROVIDER_ID,
        name: model.name,
        family: model.id.split("-").slice(0, 2).join("-"),
        capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
        variants: model.variants.map((id) => ({ id })),
        time: { released: 0 },
        // A subscription: no per-token price.
        cost: [],
        status: "active",
        enabled: true,
        limit: { context: DECLARED_CONTEXT, output: OUTPUT_LIMIT },
    }
    return info as unknown as Model.Info
}

/** Runs `agy models` and parses its list. */
export function readAgyModels(command: string, timeoutMs = 20_000): Promise<AgyModel[]> {
    return new Promise((resolve, reject) => {
        execFile(command, ["models"], { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout) => {
            if (error) {
                reject(error)
                return
            }
            const models = parseAgyModels(stdout)
            if (models.length === 0) reject(new Error("agy models listed no models"))
            else resolve(models)
        })
    })
}

/** A saved catalog in plugin storage. */
export interface SavedCatalog {
    readonly savedAt: number
    readonly models: readonly AgyModel[]
}

export function parseSavedCatalog(value: unknown): SavedCatalog | undefined {
    if (typeof value !== "object" || value === null) return undefined
    const { savedAt, models } = value as { savedAt?: unknown; models?: unknown }
    if (typeof savedAt !== "number" || !Array.isArray(models)) return undefined
    const valid = models.filter(
        (model): model is AgyModel =>
            typeof model === "object" && model !== null && typeof model.id === "string" && typeof model.name === "string",
    )
    return valid.length > 0 ? { savedAt, models: valid } : undefined
}
