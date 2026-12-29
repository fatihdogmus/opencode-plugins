// The AI SDK language model OpenCode streams an `agy/<model>` turn through: each `doStream` runs one agy turn in the
// ACP session that belongs to the OpenCode session named in the request headers.
import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { AgyInactiveError, AgySession } from "./agy-session.ts"
import { resolveEffort, type CatalogModel, PROVIDER_ID } from "./catalog.ts"
import { readClientFile } from "./client-files.ts"
import { isBridgeCall, permissionChecks, selectOption, type PathContext, type PermissionOutcome, type PermissionRequest } from "./permission.ts"
import { buildHandoff, lateReplyMessage, readTurnInput, resultBlocks, type ContentBlock, type PromptMessage } from "./prompt.ts"
import type { SessionManager } from "./session-manager.ts"
import type { SteerWatch } from "./steer.ts"
import type { BridgedCall, BridgedTool, ToolServer } from "./tool-bridge.ts"
import { sumUsage, TurnTranslator, type PromptResponse } from "./turn.ts"
import { AgyTurnError, watchOutcome } from "./turn-outcome.ts"
import type { AgyLaunch, StopTimings } from "./agy-process.ts"

/** Headers the plugin's `model.request` hook sets; OpenCode's own `x-opencode-session-id` backs up the session. */
export const HEADERS = {
    session: "x-agy-acp-session",
    agent: "x-agy-acp-agent",
    kind: "x-agy-acp-kind",
    variant: "x-agy-acp-variant",
} as const

const OPENCODE_SESSION_HEADER = "x-opencode-session-id"

/** What a turn needs to know about its OpenCode session, resolved when an agy session has to be opened. */
export interface SessionContext {
    readonly cwd: string
    readonly additionalDirectories: readonly string[]
    readonly systemAppend?: string
    /** The `systemAppend` for an agy that gets OpenCode's tools. */
    readonly systemAppendWithTools?: string
    readonly paths: PathContext
}

/** Calls agy makes together arrive one by one: how long to wait for another one before OpenCode runs them, in ms. */
const CALL_BATCH = 250
/** How long agy's own running tool calls may delay OpenCode's, in ms, so their results are in the same message. */
const CALL_SETTLE = 2_000

export interface PermissionAssert {
    (input: { sessionID: string; agent?: string; action: string; resources: string[]; metadata: Record<string, unknown> }): Promise<void>
}

export interface RunningTurn {
    /** When the turn began, in ms. */
    readonly since: number
    readonly interrupt: () => void
}

export interface ModelDependencies {
    readonly manager: SessionManager
    readonly launch: AgyLaunch
    readonly clientVersion: string
    readonly handoffLimit: number
    readonly showTools: boolean
    /** Whether known agy tools are shown as OpenCode's native tools (`read`, `edit`, `shell`, …); default true. */
    readonly nativeTools?: boolean
    readonly stopTimings?: StopTimings
    /** How long agy gets to end a cancelled turn before its process is stopped, in ms. */
    readonly cancelGrace?: number
    /** How long a turn handed over to the next message waits for it before agy is told to cancel the turn, in ms. */
    readonly handoverGrace?: number
    /** Tells which sessions have a steer message waiting; without it a message sent during a turn waits for the turn's end. */
    readonly steers?: SteerWatch
    /** Context occupancy (tokens) at which `/compact` runs before the turn; `0` or unset disables. */
    readonly compactAt?: number
    /** How long agy may take to answer each request that starts a session, in ms. */
    readonly startupTimeout?: number
    /** The sign-in method selected when agy starts; `false` or unset leaves the choice to agy. */
    readonly authMethod?: string | false
    /** How long agy may be silent during a turn before the turn is stopped, in ms; `0` or unset disables. */
    readonly inactivityTimeout?: number
    /** agy's directory of session databases, which tell whether a turn really succeeded; unset skips that check. */
    readonly conversations?: string
    /** Receives text agy sent for a session while no turn of it was running. */
    readonly onLateReply?: (sessionID: string, text: string) => void
    /** The turns that are starting or running, by OpenCode session, so an interrupt can reach them (see `plugin.ts`). */
    readonly running?: Map<string, RunningTurn>
    /** The catalog entry for a base model ID, if agy lists it. */
    readonly model: (id: string) => CatalogModel | undefined
    /** Serves OpenCode's own tools to agy; without it agy has only its own. */
    readonly toolServer?: ToolServer
    /** The OpenCode tools agy gets, of those OpenCode offers the agent. */
    readonly openCodeTools?: readonly string[]
    /** `tools`: the names of the OpenCode tools the session gets. */
    readonly resolveContext: (sessionID: string, agent: string | undefined, tools: readonly string[]) => Promise<SessionContext>
    readonly assert: PermissionAssert
    /** Called with each `session/new` response (it lists agy's models). */
    readonly onSessionOpened?: (session: AgySession) => void
    readonly log?: (message: string, detail?: unknown) => void
    /** Structured events (session starts, permission decisions, turn ends) for the `logFile` option. */
    readonly trace?: (event: string, data: Record<string, unknown>) => void
}

function header(headers: Record<string, string | undefined> | undefined, name: string): string | undefined {
    for (const [key, value] of Object.entries(headers ?? {})) {
        if (key.toLowerCase() === name && value) return value
    }
    return undefined
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(signal.reason)
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(signal.reason)
        signal.addEventListener("abort", onAbort, { once: true })
        promise.then(
            (value) => {
                signal.removeEventListener("abort", onAbort)
                resolve(value)
            },
            (error) => {
                signal.removeEventListener("abort", onAbort)
                reject(error)
            },
        )
    })
}

/**
 * Answers one agy permission request through OpenCode's permission rules for the calling session and its agent. Every
 * check must pass; a deny rule or a user rejection selects agy's one-time reject option.
 */
export async function decidePermission(
    request: PermissionRequest,
    signal: AbortSignal,
    input: {
        sessionID: string
        agent: string | undefined
        paths: PathContext
        assert: PermissionAssert
        log?: ModelDependencies["log"]
        trace?: ModelDependencies["trace"]
    },
): Promise<PermissionOutcome> {
    // OpenCode checks its own tools when it runs them.
    if (isBridgeCall(request.toolCall)) return selectOption(request.options, true)
    const checks = permissionChecks(request, input.paths)
    const outcome = await check(request, signal, input, checks)
    input.trace?.("permission", {
        sessionID: input.sessionID,
        agent: input.agent,
        tool: request.toolCall?.name,
        checks: checks.map(({ action, resources }) => ({ action, resources })),
        outcome: outcome.outcome,
    })
    return outcome
}

async function check(
    request: PermissionRequest,
    signal: AbortSignal,
    input: Parameters<typeof decidePermission>[2],
    checks: ReturnType<typeof permissionChecks>,
): Promise<PermissionOutcome> {
    try {
        for (const check of checks) {
            await abortable(
                input.assert({
                    sessionID: input.sessionID,
                    ...(input.agent ? { agent: input.agent } : {}),
                    action: check.action,
                    resources: [...check.resources],
                    metadata: check.metadata,
                }),
                signal,
            )
        }
        return selectOption(request.options, true)
    } catch (error) {
        if (signal.aborted) return { outcome: { outcome: "cancelled" } }
        input.log?.(`permission refused: ${checks.map((check) => `${check.action} ${check.resources.join(", ")}`).join("; ")}`, error)
        return selectOption(request.options, false)
    }
}

/** agy's own command that compacts the conversation (announced in `available_commands_update`). */
export const COMPACT_PROMPT: readonly ContentBlock[] = [{ type: "text", text: "/compact" }]

/** `412000` → `412k`. */
function kilo(tokens: number): string {
    return tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens)
}

/**
 * Runs agy's `/compact` as a turn of its own, before the user's turn, when the conversation's last known occupancy
 * reached `compactAt`. Shown as a short reasoning block. Returns the compaction call's usage, which the caller adds to
 * the turn's usage; its `usage_update` is never taken as the new occupancy, which stays unknown until the next normal
 * turn reports it. A failure is logged and the user's turn goes on; an abort cancels it (the caller then ends the turn
 * without sending the prompt).
 */
async function compactIfNeeded(input: {
    readonly session: AgySession
    readonly lease: { contextUsed(): number | undefined; setContextUsed(tokens: number | undefined): void }
    readonly compactAt: number | undefined
    readonly signal: AbortSignal
    readonly emit: (parts: LanguageModelV3StreamPart[]) => void
    readonly sessionID: string
    readonly deps: ModelDependencies
}): Promise<Record<string, unknown> | undefined> {
    const { session, lease, compactAt, signal, emit, deps } = input
    const before = lease.contextUsed()
    if (!compactAt || before === undefined || before < compactAt) return undefined
    const id = "agy-compaction"
    emit([
        { type: "reasoning-start", id },
        { type: "reasoning-delta", id, delta: `Compacting agy's context: ${kilo(before)} tokens ≥ compactAt ${kilo(compactAt)}…` },
    ])
    const started = Date.now()
    let stopReason: string | undefined
    let usage: Record<string, unknown> | undefined
    let failure: string | undefined
    try {
        // Updates of the compaction turn (its usage_update counts the compaction call itself) are ignored.
        const response = await session.prompt(COMPACT_PROMPT, () => {}, signal, deps.cancelGrace)
        stopReason = response.stopReason
        usage = response.usage
    } catch (error) {
        failure = error instanceof Error ? error.message : String(error)
    }
    const durationMs = Date.now() - started
    const compacted = failure === undefined && stopReason === "end_turn"
    // After a compaction the occupancy is unknown until the next normal turn reports it.
    if (compacted) lease.setContextUsed(undefined)
    deps.trace?.("compact", {
        sessionID: input.sessionID,
        acpSessionId: session.id,
        before,
        compactAt,
        stopReason,
        ...(failure ? { error: failure } : {}),
        durationMs,
    })
    if (!compacted && !signal.aborted) {
        deps.log?.(`agy compaction did not complete (${failure ?? stopReason}); running the turn anyway`)
    }
    const note = compacted
        ? ` done in ${(durationMs / 1000).toFixed(1)}s.`
        : signal.aborted
          ? " cancelled."
          : ` did not complete (${failure ?? stopReason}); continuing.`
    emit([
        { type: "reasoning-delta", id, delta: note },
        { type: "reasoning-end", id },
    ])
    return usage
}

export function createLanguageModel(modelId: string, deps: ModelDependencies): LanguageModelV3 {
    async function doStream(options: LanguageModelV3CallOptions) {
        const headers = options.headers as Record<string, string | undefined> | undefined
        const sessionID = header(headers, HEADERS.session) ?? header(headers, OPENCODE_SESSION_HEADER)
        if (!sessionID) throw new Error("agy-acp needs the OpenCode session of the request; its session header is missing")
        const kind = header(headers, HEADERS.kind) ?? "primary"
        if (kind !== "primary") {
            throw new Error(`agy-acp runs agent turns only; a "${kind}" request is not sent to agy`)
        }
        const agent = header(headers, HEADERS.agent)
        const input = readTurnInput(options.prompt as unknown as readonly PromptMessage[])
        if (input.blocks.length === 0 && input.toolResults.length === 0 && input.lateReplies.length > 0) {
            // agy already said this, after its turn had ended: show it as the reply, without an agy turn.
            const translator = new TurnTranslator()
            const text = input.lateReplies.join("\n\n")
            const parts: LanguageModelV3StreamPart[] = [
                { type: "stream-start", warnings: [] },
                ...translator.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }),
                ...translator.finish({ stopReason: "end_turn" }),
            ]
            const stream = new ReadableStream<LanguageModelV3StreamPart>({
                start(controller) {
                    for (const part of parts) controller.enqueue(part)
                    controller.close()
                },
            })
            return { stream }
        }
        if (input.blocks.length === 0 && input.toolResults.length === 0) {
            throw new Error("agy-acp runs a turn only for new user input, and this request has none")
        }
        const catalogModel = deps.model(modelId)
        const effort = catalogModel ? resolveEffort(catalogModel, header(headers, HEADERS.variant)) : header(headers, HEADERS.variant)

        const turn = new AbortController()
        const abort = (source: string) => {
            if (turn.signal.aborted) return
            deps.trace?.("turn.abort", { sessionID, source })
            turn.abort(options.abortSignal?.reason)
        }
        const forwardAbort = () => abort("signal")
        if (options.abortSignal?.aborted) forwardAbort()
        else options.abortSignal?.addEventListener("abort", forwardAbort, { once: true })
        const running: RunningTurn = { since: Date.now(), interrupt: () => abort("interrupt") }
        deps.running?.set(sessionID, running)
        const finished = () => {
            options.abortSignal?.removeEventListener("abort", forwardAbort)
            if (deps.running?.get(sessionID) === running) deps.running.delete(sessionID)
        }

        // Only what OpenCode offers this agent: its permission rules have already removed the rest.
        const offered: BridgedTool[] = (options.tools ?? []).flatMap((tool) =>
            tool.type === "function" && deps.openCodeTools?.includes(tool.name)
                ? [{ name: tool.name, ...(tool.description ? { description: tool.description } : {}), inputSchema: tool.inputSchema }]
                : [],
        )

        let context: SessionContext | undefined
        const acquired = deps.manager.acquire(sessionID, async (resumeId, signal) => {
            const tools = deps.toolServer ? offered.map((tool) => tool.name) : []
            context ??= await abortable(deps.resolveContext(sessionID, agent, tools), signal)
            const resolved = context
            const bridge =
                offered.length > 0
                    ? await deps.toolServer?.open(offered).catch((error: unknown) => {
                          deps.log?.("could not start the server for OpenCode's tools; agy gets none of them", error)
                          return undefined
                      })
                    : undefined
            const session = await AgySession.open({
                launch: {
                    ...deps.launch,
                    cwd: resolved.cwd,
                    // agy's commands inherit its environment: like OpenCode's own shell, they know which session they run in.
                    env: { ...(deps.launch.env ?? process.env), OPENCODE_SESSION_ID: sessionID },
                },
                clientVersion: deps.clientVersion,
                signal,
                cwd: resolved.cwd,
                additionalDirectories: resolved.additionalDirectories,
                ...(resolved.systemAppend ? { systemAppend: resolved.systemAppend } : {}),
                ...(bridge ? { tools: { bridge, ...(resolved.systemAppendWithTools ? { systemAppend: resolved.systemAppendWithTools } : {}) } } : {}),
                ...(resumeId ? { resumeId } : {}),
                permission: (request, signal) =>
                    decidePermission(request, signal, {
                        sessionID,
                        agent,
                        paths: resolved.paths,
                        assert: deps.assert,
                        ...(deps.log ? { log: deps.log } : {}),
                        ...(deps.trace ? { trace: deps.trace } : {}),
                    }),
                readTextFile: (request, signal) =>
                    readClientFile(request, resolved.paths, ({ action, resources, metadata }) =>
                        abortable(
                            deps.assert({ sessionID, ...(agent ? { agent } : {}), action, resources: [...resources], metadata }),
                            signal,
                        ),
                    ),
                ...(deps.onLateReply ? { onLateReply: (text: string) => deps.onLateReply!(sessionID, text) } : {}),
                ...(deps.startupTimeout !== undefined ? { startupTimeout: deps.startupTimeout } : {}),
                ...(deps.authMethod !== undefined ? { authMethod: deps.authMethod } : {}),
                ...(deps.inactivityTimeout !== undefined ? { inactivityTimeout: deps.inactivityTimeout } : {}),
                ...(deps.log ? { log: deps.log } : {}),
                ...(deps.stopTimings ? { stopTimings: deps.stopTimings } : {}),
                ...(deps.handoverGrace !== undefined ? { handoverGrace: deps.handoverGrace } : {}),
            })
            deps.trace?.("session.open", {
                sessionID,
                agent,
                acpSessionId: session.id,
                resumed: session.resumed,
                pid: session.process.pid,
                cwd: resolved.cwd,
                additionalDirectories: resolved.additionalDirectories,
                systemAppend: session.tools ? resolved.systemAppendWithTools : resolved.systemAppend,
                tools: session.tools?.tools.map((tool) => tool.name) ?? [],
            })
            if (!session.resumed) deps.onSessionOpened?.(session)
            return session
        })
        const lease = await acquired.catch((error: unknown) => {
            finished()
            throw error
        })
        const { session, fresh } = lease
        const bridge = session.tools
        if (bridge) bridge.tools = offered
        /** What only an agy session without a prompt so far has to be told, before the new input. */
        const catchUp: ContentBlock[] = []
        // A message sent to the session while this turn runs: once it has waited a moment, the turn is handed over.
        let handOver = () => {}
        const steer = deps.steers?.watch(sessionID, () => handOver())
        try {
            // agy can report a model as current that it has not loaded, and then fails the turn: always send the choice.
            // Not into a turn that is still running, which already uses it.
            await session.configure("model", catalogModel?.id ?? modelId, { resend: !session.carrying })
            if (effort) await session.configure("thought_level", effort)
            if (fresh) {
                const handoff = buildHandoff(input.history, input.checkpoint, deps.handoffLimit)
                if (handoff) catchUp.push({ type: "text", text: handoff })
                // A new agy session does not know what the old one said last.
                catchUp.push(...input.lateReplies.map((text) => ({ type: "text" as const, text: lateReplyMessage(text) })))
            }
        } catch (error) {
            steer?.stop()
            finished()
            lease.release()
            throw error
        }

        const translator = new TurnTranslator({ showTools: deps.showTools, nativeTools: deps.nativeTools ?? true, sessionId: session.id, carried: session.carriedTools })
        let consumerGone = false
        // Set once the user's own prompt was sent: never during `/compact`, which is not the user's turn.
        let promptSent = false
        // Whether agy's session database shows a complete reply.
        let verified = false
        const stream = new ReadableStream<LanguageModelV3StreamPart>({
            start(controller) {
                const emit = (parts: LanguageModelV3StreamPart[]) => {
                    if (consumerGone) return
                    for (const part of parts) controller.enqueue(part)
                }
                const end = () => {
                    if (!consumerGone) controller.close()
                }
                emit([{ type: "stream-start", warnings: [] }])
                // Ends this message while agy goes on with the turn, so OpenCode can deliver the waiting message now. Only
                // where the message can end cleanly: a tool part left open would be reported as not finished. Waiting for
                // that loses nothing, since agy reads the message at its next model call, not during the current one.
                handOver = () => {
                    if (bridge?.queued) return // The message ends for the call, and OpenCode delivers the waiting one after it.
                    if (steer?.due && promptSent && translator.canHandOver && !turn.signal.aborted) session.detach()
                }
                // Ends this message with the calls agy made to OpenCode's tools. OpenCode runs them and sends the results
                // with the next model call, which goes on with the agy turn.
                let calls: BridgedCall[] | undefined
                let firstCall = 0
                let lastCall = 0
                let callTimer: NodeJS.Timeout | undefined
                const runCalls = () => {
                    clearTimeout(callTimer)
                    if (!bridge?.queued || !promptSent || calls || turn.signal.aborted) return
                    const now = Date.now()
                    const settling = !translator.quiet && now < firstCall + CALL_SETTLE
                    const wait = Math.max(lastCall + CALL_BATCH - now, settling ? 50 : 0)
                    if (wait > 0) callTimer = setTimeout(runCalls, wait)
                    else if (session.detach({ wait: true })) calls = bridge.take()
                }
                const onCall = () => {
                    lastCall = Date.now()
                    firstCall ||= lastCall
                    runCalls()
                }
                if (bridge) bridge.onCall = onCall
                const run = async (): Promise<PromptResponse> => {
                    // Text agy sent since its last turn comes first: delivered together with this message, or not yet.
                    const late = [...input.lateReplies, session.takeLateReply()].filter((text) => text.length > 0).join("\n\n")
                    if (late) emit(translator.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${late}\n\n` } }))
                    // A turn carried over from the last message still has updates buffered, and `/compact` would end it.
                    const compactUsage = session.carrying
                        ? undefined
                        : await compactIfNeeded({ session, lease, compactAt: deps.compactAt, signal: turn.signal, emit, sessionID, deps })
                    const outcome = deps.conversations ? await watchOutcome(deps.conversations, session.id, deps.log) : undefined
                    /** agy ends a turn that failed upstream like any other; its session database has the error. */
                    const verify = async (stopReason: string | undefined) => {
                        const result = await outcome?.check(stopReason)
                        verified = result === "completed"
                        if (result === undefined || result === "completed") return result
                        if (result.broken) await lease.retire({ fresh: true })
                        throw new AgyTurnError(result)
                    }
                    // Aborted during the compaction: the user's prompt is never sent.
                    if (turn.signal.aborted) {
                        // A turn carried over from the last message must not run on: nothing will take it over now.
                        session.cancelCarried(deps.cancelGrace)
                        return { stopReason: "cancelled", usage: compactUsage }
                    }
                    // agy waits for these results; the others, which took too long or outlived an agy process, become part
                    // of the message. Decided here, with nothing awaited before the answers below, since a wait can end.
                    const answers = input.toolResults.filter((result) => session.carrying && bridge?.waits(result.id))
                    const missed = input.toolResults.filter((result) => !answers.includes(result))
                    const sending = session.prompt(
                        [...catchUp, ...missed.flatMap(resultBlocks), ...input.blocks],
                        (update) => {
                            emit(translator.update(update))
                            handOver()
                        },
                        turn.signal,
                        deps.cancelGrace,
                    )
                    promptSent = true
                    lease.prompted()
                    // After the prompt, so agy reads a message that came with the results together with them.
                    for (const { id, output } of answers) bridge?.answer(id, output)
                    // A call that came while no message followed the turn.
                    if (bridge?.queued) onCall()
                    handOver()
                    const response = await sending.catch(async (error: unknown): Promise<PromptResponse> => {
                        // agy can finish its reply and never answer the prompt.
                        if (error instanceof AgyInactiveError && (await verify("end_turn")) === "completed") return { stopReason: "end_turn" }
                        throw error
                    })
                    if (response.stopReason === "end_turn" || response.stopReason === "refusal") await verify(response.stopReason)
                    // Only a normal turn's usage_update tells how full the conversation is.
                    if (translator.contextUsed !== undefined) lease.setContextUsed(translator.contextUsed)
                    // The turn's usage includes the `/compact` call that ran before it.
                    return compactUsage ? { ...response, usage: sumUsage(compactUsage, response.usage) } : response
                }
                run()
                    .then(
                        (response) => {
                            if (calls) {
                                deps.trace?.("turn.calls", { sessionID, acpSessionId: session.id, calls: calls.map(({ id, name }) => ({ id, name })) })
                                emit(translator.finishWithCalls(calls))
                                end()
                                return
                            }
                            if (response.stopReason === "handover") deps.trace?.("turn.handover", { sessionID, acpSessionId: session.id })
                            deps.trace?.("turn.end", {
                                sessionID,
                                model: catalogModel?.id ?? modelId,
                                effort,
                                fresh,
                                stopReason: response.stopReason,
                                verified,
                                contextUsed: translator.contextUsed,
                            })
                            emit(translator.finish(response))
                            end()
                        },
                        (error: unknown) => {
                            deps.trace?.("turn.error", {
                                sessionID,
                                error: error instanceof Error ? error.message : String(error),
                                ...(error instanceof AgyTurnError ? { code: error.code } : {}),
                            })
                            emit([{ type: "error", error }])
                            end()
                        },
                    )
                    .finally(() => {
                        clearTimeout(callTimer)
                        if (bridge?.onCall === onCall) bridge.onCall = undefined
                        steer?.stop()
                        finished()
                        lease.release()
                    })
            },
            cancel() {
                consumerGone = true
                steer?.stop()
                abort("stream")
            },
        })
        return { stream, request: { body: { sessionId: session.id, model: catalogModel?.id ?? modelId, effort } } }
    }

    return {
        specificationVersion: "v3",
        provider: PROVIDER_ID,
        modelId,
        supportedUrls: {},
        doGenerate: () =>
            Promise.reject(new Error("agy-acp streams agent turns only; non-streaming generation is not sent to agy")),
        doStream,
    }
}
