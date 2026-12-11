// One agy ACP session in its own `agy acp` process: create or resume, select the model, run prompts, cancel.
import { AgyProcess, type AgyLaunch, type StopTimings } from "./agy-process.ts"
import { RpcError } from "./rpc.ts"
import type { PermissionOutcome, PermissionRequest } from "./permission.ts"
import type { ContentBlock } from "./prompt.ts"
import type { PromptResponse, SessionUpdate } from "./turn.ts"

export interface OpenOptions {
    readonly launch: AgyLaunch
    readonly clientVersion: string
    readonly cwd: string
    readonly additionalDirectories: readonly string[]
    /** Appended to agy's system prompt (agy's `_meta.antigravity.systemPrompt.append`), on a new session only. */
    readonly systemAppend?: string
    /** An earlier ACP session to reopen with `session/resume`; a new session starts when that fails. */
    readonly resumeId?: string
    /** Answers agy's permission requests. */
    readonly permission: (request: PermissionRequest, signal: AbortSignal) => Promise<PermissionOutcome>
    readonly log?: (message: string, detail?: unknown) => void
    readonly stopTimings?: StopTimings
}

interface ConfigOption {
    readonly id: string
    readonly currentValue?: string
    readonly options?: readonly ({ readonly value?: string; readonly options?: readonly { readonly value?: string }[] })[]
}

interface SessionResponse {
    readonly sessionId?: string
    readonly configOptions?: readonly ConfigOption[]
    readonly models?: unknown
}

/** agy's ACP error for a missing sign-in. */
const AUTH_REQUIRED = -32000

export class AgyAuthError extends Error {
    constructor(cause: unknown) {
        super(
            'agy is not signed in. Run "agy" once in a terminal and sign in with Google (or "agy acp --login"), then retry.',
            { cause },
        )
        this.name = "AgyAuthError"
    }
}

function wrapStartError(error: unknown): Error {
    if (error instanceof RpcError && (error.code === AUTH_REQUIRED || /auth/i.test(error.message))) return new AgyAuthError(error)
    return error instanceof Error ? error : new Error(String(error))
}

export class AgySession {
    readonly process: AgyProcess
    readonly id: string
    /** Whether `session/resume` reopened an earlier session (rather than `session/new`). */
    readonly resumed: boolean
    /** The `session/new` or `session/resume` response (catalog, config options). */
    readonly response: SessionResponse
    #config = new Map<string, string>()
    #offeredValues = new Map<string, string[]>()
    #listener: ((update: SessionUpdate) => void) | undefined
    #turnSignal: AbortController | undefined
    readonly #stopTimings: StopTimings | undefined

    private constructor(process: AgyProcess, id: string, resumed: boolean, response: SessionResponse, stopTimings?: StopTimings) {
        this.process = process
        this.id = id
        this.resumed = resumed
        this.response = response
        this.#stopTimings = stopTimings
        this.#learnConfig(response.configOptions)
    }

    static async open(options: OpenOptions): Promise<AgySession> {
        let session: AgySession | undefined
        const pendingUpdates: SessionUpdate[] = []
        const handlers = {
            notification: (method: string, params: unknown) => {
                if (method !== "session/update") return
                const update = (params as { update?: SessionUpdate } | undefined)?.update
                if (!update) return
                if (session) session.#receive(update)
                else pendingUpdates.push(update)
            },
            request: async (method: string, params: unknown) => {
                if (method === "session/request_permission") {
                    const controller = session ? session.#turnSignal : undefined
                    if (!controller) return { outcome: { outcome: "cancelled" } }
                    try {
                        return await options.permission(params as PermissionRequest, controller.signal)
                    } catch (error) {
                        options.log?.("permission handling failed; rejecting", error)
                        return { outcome: { outcome: "cancelled" } }
                    }
                }
                // No fs or terminal capability was offered, so agy should not ask for anything else.
                throw new RpcError(-32601, `Method not supported by this client: ${method}`)
            },
        }
        let agy: AgyProcess
        try {
            agy = await AgyProcess.start(options.launch, handlers, options.clientVersion)
        } catch (error) {
            throw wrapStartError(error)
        }
        try {
            const capabilities = agy.initializeResult.agentCapabilities
            const canAddDirectories = capabilities?.sessionCapabilities?.additionalDirectories !== undefined
            const canAppend = capabilities?._meta?.antigravity?.systemPrompt?.append === true
            if (options.additionalDirectories.length > 0 && !canAddDirectories) {
                options.log?.("agy does not advertise additionalDirectories; extra roots are not passed", options.additionalDirectories)
            }
            if (options.systemAppend && !canAppend) {
                options.log?.("agy does not advertise systemPrompt.append; the agent instructions are not delivered")
            }
            const base = {
                cwd: options.cwd,
                mcpServers: [],
                ...(canAddDirectories && options.additionalDirectories.length > 0
                    ? { additionalDirectories: [...options.additionalDirectories] }
                    : {}),
            }
            let response: SessionResponse | undefined
            let resumed = false
            if (options.resumeId && capabilities?.sessionCapabilities?.resume !== undefined) {
                try {
                    // The session keeps the text appended when it was created: do not send it again (agy would add it twice).
                    response = await agy.connection.request<SessionResponse>("session/resume", { ...base, sessionId: options.resumeId })
                    response = { ...response, sessionId: response?.sessionId ?? options.resumeId }
                    resumed = true
                } catch (error) {
                    options.log?.("could not resume the agy session; starting a new one", error)
                }
            }
            if (!response) {
                response = await agy.connection.request<SessionResponse>("session/new", {
                    ...base,
                    ...(options.systemAppend && canAppend
                        ? { _meta: { antigravity: { systemPrompt: { append: options.systemAppend } } } }
                        : {}),
                })
            }
            if (!response?.sessionId) throw new Error("agy did not return a session ID")
            session = new AgySession(agy, response.sessionId, resumed, response, options.stopTimings)
            for (const update of pendingUpdates) session.#receive(update)
            return session
        } catch (error) {
            await agy.stop(options.stopTimings)
            throw wrapStartError(error)
        }
    }

    get alive(): boolean {
        return this.process.alive
    }

    get busy(): boolean {
        return this.#turnSignal !== undefined
    }

    /** Sets a config option (`model`, `thought_level`) unless it already has that value. */
    async configure(configId: string, value: string): Promise<void> {
        if (this.#config.get(configId) === value) return
        const offered = this.#offered(configId)
        if (offered && !offered.includes(value)) {
            throw new Error(`agy does not offer ${configId} "${value}" (offered: ${offered.join(", ")})`)
        }
        const response = await this.process.connection.request<{ configOptions?: readonly ConfigOption[] }>("session/set_config_option", {
            sessionId: this.id,
            configId,
            value,
        })
        this.#learnConfig(response?.configOptions)
        if (!response?.configOptions) this.#config.set(configId, value)
    }

    current(configId: string): string | undefined {
        return this.#config.get(configId)
    }

    /**
     * Runs one turn. Updates stream to `onUpdate`; aborting `signal` sends `session/cancel`, and the turn then ends
     * with agy's `cancelled` stop reason. If agy does not end the turn in `cancelGrace` ms, the process is stopped.
     */
    async prompt(
        blocks: readonly ContentBlock[],
        onUpdate: (update: SessionUpdate) => void,
        signal: AbortSignal | undefined,
        cancelGrace = 10_000,
    ): Promise<PromptResponse> {
        if (this.#turnSignal) throw new Error("agy is already running a turn for this session")
        // Aborted before it started: agy never sees the prompt.
        if (signal?.aborted) return { stopReason: "cancelled" }
        const turn = new AbortController()
        this.#turnSignal = turn
        this.#listener = onUpdate
        let grace: NodeJS.Timeout | undefined
        const cancel = () => {
            if (turn.signal.aborted) return
            turn.abort()
            this.process.connection.notify("session/cancel", { sessionId: this.id })
            grace = setTimeout(() => void this.process.stop(this.#stopTimings), cancelGrace)
            grace.unref?.()
        }
        signal?.addEventListener("abort", cancel, { once: true })
        try {
            const response = await this.process.connection.request<PromptResponse>("session/prompt", {
                sessionId: this.id,
                prompt: blocks,
            })
            return turn.signal.aborted ? { ...response, stopReason: "cancelled" } : (response ?? {})
        } catch (error) {
            if (turn.signal.aborted) return { stopReason: "cancelled" }
            throw error
        } finally {
            if (grace) clearTimeout(grace)
            signal?.removeEventListener("abort", cancel)
            this.#listener = undefined
            this.#turnSignal = undefined
        }
    }

    /** Cancels a running turn, if any. */
    cancel(): void {
        const turn = this.#turnSignal
        if (!turn || turn.signal.aborted) return
        turn.abort()
        this.process.connection.notify("session/cancel", { sessionId: this.id })
    }

    async close(): Promise<void> {
        this.cancel()
        await this.process.stop(this.#stopTimings)
    }

    #receive(update: SessionUpdate & { configOptions?: readonly ConfigOption[] }): void {
        if (update.sessionUpdate === "config_option_update") this.#learnConfig(update.configOptions)
        this.#listener?.(update)
    }

    #learnConfig(options: readonly ConfigOption[] | undefined): void {
        if (!options) return
        this.#offeredValues = new Map(
            options.map((option) => [
                option.id,
                (option.options ?? []).flatMap((entry) => (entry.options ? entry.options.map((inner) => inner.value) : [entry.value])).filter(
                    (value): value is string => typeof value === "string",
                ),
            ]),
        )
        for (const option of options) {
            if (typeof option.currentValue === "string") this.#config.set(option.id, option.currentValue)
        }
    }

    #offered(configId: string): string[] | undefined {
        const values = this.#offeredValues.get(configId)
        return values && values.length > 0 ? values : undefined
    }
}
