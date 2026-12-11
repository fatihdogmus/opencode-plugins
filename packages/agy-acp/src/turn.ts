// Translates agy's `session/update` notifications for one turn into AI SDK stream parts.
import type { LanguageModelV3StreamPart, LanguageModelV3Usage, LanguageModelV3FinishReason } from "@ai-sdk/provider"

export type StreamPart = LanguageModelV3StreamPart

interface ContentChunk {
    readonly type?: string
    readonly text?: string
}

export interface SessionUpdate {
    readonly sessionUpdate?: string
    readonly content?: ContentChunk | readonly unknown[]
    readonly toolCallId?: string
    readonly name?: string
    readonly title?: string
    readonly kind?: string
    readonly status?: string
    readonly rawInput?: unknown
    readonly rawOutput?: unknown
    readonly used?: number
    readonly size?: number
}

export interface PromptResponse {
    readonly stopReason?: string
    readonly usage?: Record<string, unknown>
}

const FINISH: Readonly<Record<string, LanguageModelV3FinishReason["unified"]>> = {
    end_turn: "stop",
    max_tokens: "length",
    max_turn_requests: "length",
    refusal: "content-filter",
    cancelled: "other",
}

interface ToolState {
    readonly name: string
    settled: boolean
}

function count(usage: Record<string, unknown> | undefined, key: string): number | undefined {
    const value = usage?.[key]
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * Builds the AI SDK usage from agy's turn usage. OpenCode records a message's input from `inputTokens.noCache`. On
 * multi-step turns agy sums every internal model call, which can exceed what the context holds; the context occupancy
 * from the last `usage_update` then caps the input so OpenCode's context meter stays meaningful.
 */
export function toUsage(usage: Record<string, unknown> | undefined, contextUsed: number | undefined): LanguageModelV3Usage {
    const input = count(usage, "inputTokens")
    const output = count(usage, "outputTokens")
    const thought = count(usage, "thoughtTokens")
    const cacheRead = count(usage, "cachedReadTokens")
    const cacheWrite = count(usage, "cachedWriteTokens")
    const outputTokens = {
        total: output,
        text: output === undefined ? undefined : Math.max(0, output - (thought ?? 0)),
        reasoning: thought,
    }
    if (input === undefined) {
        return {
            inputTokens: { total: contextUsed, noCache: contextUsed, cacheRead: undefined, cacheWrite: undefined },
            outputTokens,
            raw: usage as never,
        }
    }
    const total = input + (cacheRead ?? 0) + (cacheWrite ?? 0)
    if (contextUsed !== undefined && contextUsed > 0 && total > contextUsed) {
        return {
            inputTokens: { total: contextUsed, noCache: contextUsed, cacheRead: undefined, cacheWrite: undefined },
            outputTokens,
            raw: usage as never,
        }
    }
    return { inputTokens: { total, noCache: input, cacheRead, cacheWrite }, outputTokens, raw: usage as never }
}

function describeToolContent(content: unknown): string {
    if (!Array.isArray(content)) return ""
    return content
        .map((item: { type?: string; content?: ContentChunk; path?: string; oldText?: unknown }) => {
            if (item?.type === "content") return item.content?.type === "text" ? (item.content.text ?? "") : ""
            if (item?.type === "diff") return `${item.oldText == null ? "Created" : "Edited"} ${item.path ?? ""}`
            return ""
        })
        .filter((text) => text.length > 0)
        .join("\n\n")
}

export class TurnTranslator {
    readonly #tools = new Map<string, ToolState>()
    #open: { kind: "text" | "reasoning"; id: string } | undefined
    #blocks = 0
    #contextUsed: number | undefined
    readonly #showTools: boolean

    constructor(options: { showTools?: boolean } = {}) {
        this.#showTools = options.showTools ?? true
    }

    get contextUsed(): number | undefined {
        return this.#contextUsed
    }

    update(update: SessionUpdate): StreamPart[] {
        switch (update.sessionUpdate) {
            case "agent_message_chunk":
                return this.#chunk("text", update.content as ContentChunk | undefined)
            case "agent_thought_chunk":
                return this.#chunk("reasoning", update.content as ContentChunk | undefined)
            case "tool_call":
            case "tool_call_update":
                return this.#showTools ? this.#tool(update) : []
            case "usage_update":
                if (typeof update.used === "number") this.#contextUsed = update.used
                return []
            default:
                return []
        }
    }

    finish(response: PromptResponse): StreamPart[] {
        const parts = this.#close()
        const stopReason = response.stopReason ?? "end_turn"
        for (const [toolCallId, tool] of this.#tools) {
            if (tool.settled) continue
            tool.settled = true
            parts.push({
                type: "tool-result",
                toolCallId,
                toolName: tool.name,
                result: { output: `Not finished: the turn ended (${stopReason}).` },
                isError: true,
                dynamic: true,
            } as StreamPart)
        }
        parts.push({
            type: "finish",
            finishReason: { unified: FINISH[stopReason] ?? "other", raw: stopReason },
            usage: toUsage(response.usage, this.#contextUsed),
        })
        return parts
    }

    #chunk(kind: "text" | "reasoning", content: ContentChunk | undefined): StreamPart[] {
        if (content?.type !== "text" || !content.text) return []
        const parts: StreamPart[] = []
        if (this.#open?.kind !== kind) {
            parts.push(...this.#close())
            this.#blocks += 1
            this.#open = { kind, id: `${kind}-${this.#blocks}` }
            parts.push({ type: kind === "text" ? "text-start" : "reasoning-start", id: this.#open.id })
        }
        parts.push({ type: kind === "text" ? "text-delta" : "reasoning-delta", id: this.#open.id, delta: content.text })
        return parts
    }

    #close(): StreamPart[] {
        if (!this.#open) return []
        const { kind, id } = this.#open
        this.#open = undefined
        return [{ type: kind === "text" ? "text-end" : "reasoning-end", id }]
    }

    /** agy runs its own tools: they are shown as provider-executed calls with their results. */
    #tool(update: SessionUpdate): StreamPart[] {
        const id = update.toolCallId
        if (!id) return []
        const parts: StreamPart[] = []
        let tool = this.#tools.get(id)
        if (!tool) {
            const name = `agy_${(update.name ?? update.kind ?? "tool").replace(/[^A-Za-z0-9_-]/g, "_")}`
            tool = { name, settled: false }
            this.#tools.set(id, tool)
            const input =
                typeof update.rawInput === "object" && update.rawInput !== null && !Array.isArray(update.rawInput)
                    ? { title: update.title ?? name, ...(update.rawInput as Record<string, unknown>) }
                    : { title: update.title ?? name }
            parts.push(...this.#close(), {
                type: "tool-call",
                toolCallId: id,
                toolName: name,
                input: JSON.stringify(input),
                providerExecuted: true,
                dynamic: true,
            } as StreamPart)
        }
        if (!tool.settled && (update.status === "completed" || update.status === "failed")) {
            tool.settled = true
            const described = describeToolContent(update.content)
            const output =
                described ||
                (typeof update.rawOutput === "string" ? update.rawOutput : update.rawOutput === undefined ? "" : JSON.stringify(update.rawOutput))
            parts.push({
                type: "tool-result",
                toolCallId: id,
                toolName: tool.name,
                result: { output },
                isError: update.status === "failed",
                dynamic: true,
            } as StreamPart)
        }
        return parts
    }
}
