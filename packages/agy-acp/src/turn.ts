// Translates agy's `session/update` notifications for one turn into AI SDK stream parts.
import type { LanguageModelV3StreamPart, LanguageModelV3Usage, LanguageModelV3FinishReason } from "@ai-sdk/provider"
import { isBridgeCall } from "./permission.ts"
import { BRIDGE_PREFIX, type BridgedCall } from "./tool-bridge.ts"
import { commandOutput, displayCall, outputText, type DisplayCall } from "./tool-display.ts"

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
    /** A `notice` (its `title` is above). */
    readonly severity?: string
    readonly description?: string | null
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
    // Not agy's: the plugin ends the message early so OpenCode can deliver another one, while the agy turn goes on.
    handover: "stop",
}

interface ToolState {
    readonly call: DisplayCall
    readonly command: boolean
    settled: boolean
}

/**
 * What the messages of one agy session share: a tool call can outlast the message it began in, and agy's last update of
 * it need not say again which tool it is.
 */
export class CarriedTools {
    /** The calls that were still running when their message ended. */
    readonly running = new Map<string, Pick<ToolState, "call" | "command">>()
    /** agy's steps of calls to OpenCode's tools; not shown. */
    readonly bridged = new Set<string>()
}

function count(usage: Record<string, unknown> | undefined, key: string): number | undefined {
    const value = usage?.[key]
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** The token counts of agy's `session/prompt` usage. */
const USAGE_KEYS = ["inputTokens", "outputTokens", "thoughtTokens", "cachedReadTokens", "cachedWriteTokens", "totalTokens"] as const

/**
 * Adds agy usages key by key, such as a `/compact` turn's usage to the user's turn that follows it. A count missing from
 * every usage stays missing; `undefined` when no usage has any count.
 */
export function sumUsage(...usages: (Record<string, unknown> | undefined)[]): Record<string, unknown> | undefined {
    const sum: Record<string, number> = {}
    for (const key of USAGE_KEYS) {
        for (const usage of usages) {
            const value = count(usage, key)
            if (value !== undefined) sum[key] = (sum[key] ?? 0) + value
        }
    }
    return Object.keys(sum).length > 0 ? sum : undefined
}

/**
 * Builds the AI SDK usage from agy's turn usage, unchanged: what agy reports is what the turn cost. On multi-step turns
 * agy sums every internal model call, so the input (mostly cache reads) can be many times the context. agy's
 * `inputTokens` excludes the cache, so it is `noCache`; `outputTokens` includes `thoughtTokens`. The context occupancy is
 * not usage and never stands in for it: OpenCode learns no context window for agy models (see `toModelInfo`).
 */
export function toUsage(usage: Record<string, unknown> | undefined): LanguageModelV3Usage {
    const input = count(usage, "inputTokens")
    const output = count(usage, "outputTokens")
    const thought = count(usage, "thoughtTokens")
    const cacheRead = count(usage, "cachedReadTokens")
    const cacheWrite = count(usage, "cachedWriteTokens")
    const total = input === undefined && cacheRead === undefined && cacheWrite === undefined ? undefined : (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
    return {
        inputTokens: { total, noCache: input, cacheRead, cacheWrite },
        outputTokens: {
            total: output,
            text: output === undefined ? undefined : Math.max(0, output - (thought ?? 0)),
            reasoning: thought,
        },
        raw: usage as never,
    }
}

const CONVERSATION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/**
 * Whether a tool call belongs to one of agy's own subagents: agy forwards those to the parent session with the ID
 * `<child conversation>:<tool call>`.
 */
export function isChildToolCall(toolCallId: string | undefined, sessionId: string | undefined): boolean {
    const separator = toolCallId?.indexOf(":") ?? -1
    if (separator <= 0 || toolCallId!.slice(separator + 1).trim().length === 0) return false
    const conversation = toolCallId!.slice(0, separator)
    return CONVERSATION_ID.test(conversation) && conversation.toLowerCase() !== sessionId?.toLowerCase()
}

/** The non-zero exit code of a command result; agy reports such a command as `completed`. */
function failedExit(rawOutput: unknown): boolean {
    if (typeof rawOutput !== "object" || rawOutput === null) return false
    const { exit_code, exitCode } = rawOutput as { exit_code?: unknown; exitCode?: unknown }
    const code = exit_code ?? exitCode
    return typeof code === "number" && code !== 0
}

function describeToolContent(content: unknown): string {
    if (!Array.isArray(content)) return ""
    return content
        .map((item: { type?: string; content?: ContentChunk; path?: string; oldText?: unknown }) => {
            if (item?.type === "content") return item.content?.type === "text" ? outputText(item.content.text ?? "") : ""
            if (item?.type === "diff") return `${item.oldText == null ? "Created" : "Edited"} ${item.path ?? ""}`
            return ""
        })
        .filter((text) => text.length > 0)
        .join("\n\n")
}

/** Where agy keeps the schemas of an MCP server's tools; it reads one before its first call. */
const BRIDGE_SCHEMA = new RegExp(`[\\\\/]mcp[\\\\/]${BRIDGE_PREFIX}[0-9a-f]{8}[\\\\/][^\\\\/]+\\.json$`)

/** agy's side of a call to an OpenCode tool, which OpenCode shows itself. */
function isBridgeStep(update: SessionUpdate): boolean {
    if (isBridgeCall(update)) return true
    const path = update.name === "read_file" || update.name === "view_file" ? (update.rawInput as { Path?: unknown } | undefined)?.Path : undefined
    return typeof path === "string" && BRIDGE_SCHEMA.test(path)
}

export class TurnTranslator {
    readonly #carried: CarriedTools
    readonly #tools = new Map<string, ToolState>()
    #open: { kind: "text" | "reasoning"; id: string } | undefined
    #blocks = 0
    /** Whether the message has what OpenCode counts as visible output: a tool call or a text that is not blank. */
    #visible = false
    #contextUsed: number | undefined
    readonly #showTools: boolean
    readonly #nativeTools: boolean
    readonly #sessionId: string | undefined

    constructor(options: { showTools?: boolean; nativeTools?: boolean; sessionId?: string; carried?: CarriedTools } = {}) {
        this.#sessionId = options.sessionId
        this.#carried = options.carried ?? new CarriedTools()
        this.#showTools = options.showTools ?? true
        this.#nativeTools = options.nativeTools ?? true
    }

    get contextUsed(): number | undefined {
        return this.#contextUsed
    }

    /** True when no tool call is unsettled: a point where the message can end without cutting a tool call short. */
    get quiet(): boolean {
        for (const tool of this.#tools.values()) if (!tool.settled) return false
        return true
    }

    /**
     * Whether the message can end here while agy goes on with the turn. Not before it has visible output: OpenCode answers
     * a message with reasoning alone with a "no visible output" prompt of its own instead of delivering the waiting one.
     * Not within a text either: a subagent's parent gets the last message only, so a report cut in two would lose its start.
     */
    get canHandOver(): boolean {
        return this.#visible && this.#open?.kind !== "text" && this.quiet
    }

    update(update: SessionUpdate): StreamPart[] {
        switch (update.sessionUpdate) {
            case "agent_message_chunk":
                return this.#chunk("text", update.content as ContentChunk | undefined)
            case "agent_thought_chunk":
                return this.#chunk("reasoning", update.content as ContentChunk | undefined)
            case "tool_call":
            case "tool_call_update":
                if (isChildToolCall(update.toolCallId, this.#sessionId)) return []
                if (update.toolCallId && isBridgeStep(update)) this.#carried.bridged.add(update.toolCallId)
                // A tool call ends the text before it, also when it is not shown.
                return this.#showTools && !this.#carried.bridged.has(update.toolCallId ?? "") ? this.#tool(update) : this.#close()
            case "notice":
                return this.#notice(update)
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
                toolName: tool.call.name,
                result: `Not finished: the turn ended (${stopReason}).`,
                isError: true,
                dynamic: true,
            } as StreamPart)
        }
        parts.push({
            type: "finish",
            finishReason: { unified: FINISH[stopReason] ?? "other", raw: stopReason },
            usage: toUsage(response.usage),
        })
        return parts
    }

    /**
     * Ends the message with calls of OpenCode tools: OpenCode runs them and starts the next message with their results,
     * while agy goes on with the turn. An agy command that still runs gets a result here, since OpenCode takes a call
     * without one for a failure; its own result shows in a later message.
     */
    finishWithCalls(calls: readonly BridgedCall[]): StreamPart[] {
        const parts = this.#close()
        for (const [toolCallId, tool] of this.#tools) {
            if (tool.settled) continue
            tool.settled = true
            this.#carried.running.set(toolCallId, { call: tool.call, command: tool.command })
            parts.push({
                type: "tool-result",
                toolCallId,
                toolName: tool.call.name,
                result: { type: "text", value: "Still running; the result follows below once it is there." },
                isError: false,
                dynamic: true,
            } as StreamPart)
        }
        for (const { id, name, input } of calls) parts.push({ type: "tool-call", toolCallId: id, toolName: name, input })
        parts.push({ type: "finish", finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage: toUsage(undefined) })
        return parts
    }

    #chunk(kind: "text" | "reasoning", content: ContentChunk | undefined): StreamPart[] {
        if (content?.type !== "text" || !content.text) return []
        if (kind === "text" && content.text.trim()) this.#visible = true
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

    /** A message from agy itself (not the model), as a reasoning block of its own. */
    #notice(update: SessionUpdate): StreamPart[] {
        const text = [update.title, update.description].filter((value) => value?.trim()).join(": ")
        if (!text) return []
        this.#blocks += 1
        const id = `notice-${this.#blocks}`
        return [
            ...this.#close(),
            { type: "reasoning-start", id },
            { type: "reasoning-delta", id, delta: `agy ${update.severity ?? "notice"}: ${text}` },
            { type: "reasoning-end", id },
        ]
    }

    #close(): StreamPart[] {
        if (!this.#open) return []
        const { kind, id } = this.#open
        this.#open = undefined
        return [{ type: kind === "text" ? "text-end" : "reasoning-end", id }]
    }

    /**
     * agy runs its own tools: they are shown as provider-executed calls with their results. Known agy tools appear as
     * OpenCode's native tools (`read`, `edit`, `shell`, …) so OpenCode renders its usual cards; see `tool-display.ts`.
     */
    #tool(update: SessionUpdate): StreamPart[] {
        const id = update.toolCallId
        if (!id) return []
        const parts: StreamPart[] = []
        let tool = this.#tools.get(id)
        if (!tool) {
            const { call, command } = this.#carried.running.get(id) ?? {
                call: displayCall(update.name ?? update.kind ?? "tool", update.title, update.rawInput, this.#nativeTools),
                command: update.name === "run_command" || update.kind === "execute",
            }
            tool = { call, command, settled: false }
            this.#tools.set(id, tool)
            this.#visible = true
            parts.push(...this.#close(), {
                type: "tool-call",
                toolCallId: id,
                toolName: call.name,
                input: JSON.stringify(call.input),
                providerExecuted: true,
                dynamic: true,
            } as StreamPart)
        }
        if (!tool.settled && (update.status === "completed" || update.status === "failed")) {
            tool.settled = true
            this.#carried.running.delete(id)
            const output = describeToolContent(update.content) || outputText(update.rawOutput)
            const isError = update.status === "failed" || (tool.command && failedExit(update.rawOutput))
            parts.push({
                type: "tool-result",
                toolCallId: id,
                toolName: tool.call.name,
                // OpenCode (since anomalyco/opencode#70408) JSON-encodes a successful result, even a string, unless it is
                // already one of its typed results. A failure stays a plain string: typed as text, OpenCode would record it as a success.
                result: isError ? output : { type: "text", value: tool.call.name === "shell" ? commandOutput(output) : output },
                isError,
                dynamic: true,
            } as StreamPart)
        }
        return parts
    }
}
