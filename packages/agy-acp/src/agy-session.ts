// One agy ACP session in its own `agy acp` process: create or resume, select the model, run prompts, cancel.
import { AgyProcess, type AgyLaunch, type StopTimings } from "./agy-process.ts"
import { RpcError } from "./rpc.ts"
import type { PermissionOutcome, PermissionRequest } from "./permission.ts"
import type { ContentBlock } from "./prompt.ts"
import { sumUsage, type PromptResponse, type SessionUpdate } from "./turn.ts"

/** How long a detached turn waits to be re-attached before it is cancelled, in ms. */
const DEFAULT_HANDOVER_GRACE = 60_000
/** How long a prompt waits for earlier requests of its turn to be answered, once its own request was, in ms. */
const EARLIER_REQUESTS_WAIT = 1_000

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
    /** How long a turn left running by `detach()` waits for the next `prompt()` before it is cancelled, in ms; default 60 000. */
    readonly handoverGrace?: number
}

/** One `session/prompt` request. `done` resolves, never rejects, once it was answered or failed. */
interface Sent {
    settled: boolean
    failed: boolean
    error?: unknown
    response?: PromptResponse
    done: Promise<void>
}

/** The `prompt()` call that currently follows the turn. */
interface Call {
    readonly listener: (update: SessionUpdate) => void
    /** Its own `session/prompt` request; unset while it replays buffered updates. */
    own?: Sent
    handedOver: boolean
    /** Ends the call with `handover`. */
    handOver?: () => void
}

/**
 * The agy turn this client is running: from the first `prompt()` until it returns, or, after `detach()`, until the next
 * `prompt()` has taken the turn over and returned. A turn can have several requests: agy answers the running one at once
 * when a new one arrives and the turn goes on under the new one.
 */
interface Run {
    /** Aborted when the turn is cancelled; the permission requests of the turn follow it. */
    controller: AbortController
    call?: Call
    /** True from `detach()` until the next `prompt()` takes the turn over (also when the turn ended by itself meanwhile). */
    carried: boolean
    /** Updates received while no call follows the turn. */
    readonly buffer: SessionUpdate[]
    /** The turn's requests whose result no call has reported yet. */
    sent: Sent[]
    cancelGrace: number
    handoverTimer?: NodeJS.Timeout
    /** The process-stop timers armed by cancels of this turn. */
    kills: Kill[]
}

/** Stops the process unless every request that was unanswered when the cancel was sent gets answered first. */
interface Kill {
    readonly timer: NodeJS.Timeout
    readonly waiting: Set<Sent>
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
    #run: Run | undefined
    readonly #stopTimings: StopTimings | undefined
    readonly #handoverGrace: number
    readonly #log: OpenOptions["log"]

    private constructor(
        process: AgyProcess,
        id: string,
        resumed: boolean,
        response: SessionResponse,
        settings: { stopTimings?: StopTimings; handoverGrace?: number; log?: OpenOptions["log"] },
    ) {
        this.process = process
        this.id = id
        this.resumed = resumed
        this.response = response
        this.#stopTimings = settings.stopTimings
        this.#handoverGrace = settings.handoverGrace ?? DEFAULT_HANDOVER_GRACE
        this.#log = settings.log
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
                    const controller = session ? session.#run?.controller : undefined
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
            session = new AgySession(agy, response.sessionId, resumed, response, {
                ...(options.stopTimings ? { stopTimings: options.stopTimings } : {}),
                ...(options.handoverGrace !== undefined ? { handoverGrace: options.handoverGrace } : {}),
                ...(options.log ? { log: options.log } : {}),
            })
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

    /**
     * Whether a `prompt()` call is attached, or the turn left running by `detach()` still has a `session/prompt` agy has
     * not answered. A request that a returned `prompt()` gave up waiting for does not count.
     */
    get busy(): boolean {
        const run = this.#run
        return run !== undefined && (run.call !== undefined || run.sent.some((sent) => !sent.settled))
    }

    /** True from a successful `detach()` until the next `prompt()` takes the turn over; its updates are buffered meanwhile. */
    get carrying(): boolean {
        return this.#run?.carried === true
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
     *
     * After `detach()` the next call takes the running turn over: it first replays the updates buffered meanwhile, then
     * sends its prompt, which agy reads at its next model call (or runs as a new turn if the old one has ended), and its
     * result carries the usage of the earlier requests of the turn too.
     */
    async prompt(
        blocks: readonly ContentBlock[],
        onUpdate: (update: SessionUpdate) => void,
        signal: AbortSignal | undefined,
        cancelGrace = 10_000,
    ): Promise<PromptResponse> {
        if (this.#run?.call) throw new Error("agy is already running a turn for this session")
        const carried = this.#run?.carried ? this.#run : undefined
        // Aborted before it started: agy never sees the prompt, and a turn carried over is cancelled.
        if (signal?.aborted) {
            if (carried) this.#cancelRun(carried, cancelGrace)
            return { stopReason: "cancelled" }
        }
        const run = carried ?? this.#startRun()
        // A turn cancelled while it was carried is over: the prompt starts a new one.
        if (run.controller.signal.aborted) run.controller = new AbortController()
        if (run.handoverTimer) clearTimeout(run.handoverTimer)
        run.handoverTimer = undefined
        run.carried = false
        run.cancelGrace = cancelGrace
        const call: Call = { listener: onUpdate, handedOver: false }
        run.call = call
        const cancel = () => this.#cancelRun(run, cancelGrace)
        signal?.addEventListener("abort", cancel, { once: true })
        try {
            // `detach()` refuses until the request below is sent, so a replay cannot be cut short.
            for (const update of run.buffer.splice(0)) onUpdate(update)
            // Cancelled while replaying: the prompt is not sent.
            if (run.controller.signal.aborted) return { stopReason: "cancelled" }
            const own = this.#send(run, blocks)
            call.own = own
            const handedOver = new Promise<true>((resolve) => (call.handOver = () => resolve(true)))
            if ((await Promise.race([own.done, handedOver])) === true) return { stopReason: "handover" }
            if (own.failed) {
                if (run.controller.signal.aborted) return { stopReason: "cancelled" }
                throw own.error
            }
            await this.#waitForEarlier(run, own)
            const response = own.response ?? {}
            const earlier = run.sent.filter((sent) => sent !== own && sent.settled && !sent.failed && sent.response?.usage)
            const result = earlier.length > 0 ? { ...response, usage: sumUsage(...earlier.map((sent) => sent.response?.usage), response.usage) } : response
            return run.controller.signal.aborted ? { ...result, stopReason: "cancelled" } : result
        } finally {
            signal?.removeEventListener("abort", cancel)
            if (run.call === call) run.call = undefined
            if (!call.handedOver) this.#endRun(run)
        }
    }

    /**
     * Lets the attached `prompt()` call return at once with `handover` while agy keeps running the turn; updates are
     * buffered, permission requests are still answered, and the next `prompt()` takes the turn over. Without that
     * call within `handoverGrace` ms the turn is cancelled. Returns false, and does nothing, unless a call is attached
     * and its request was sent and not answered yet.
     */
    detach(): boolean {
        const run = this.#run
        const call = run?.call
        if (!run || !call?.own || call.own.settled || call.handedOver || run.controller.signal.aborted) return false
        call.handedOver = true
        run.call = undefined
        run.carried = true
        run.handoverTimer = setTimeout(() => {
            run.handoverTimer = undefined
            // Nobody took the turn over: agy is told to stop it (nothing to do if it ended by itself).
            if (run.carried) this.#cancelRun(run, run.cancelGrace)
        }, this.#handoverGrace)
        run.handoverTimer.unref?.()
        call.handOver?.()
        return true
    }

    /** Cancels a running turn, if any, also one that was detached. */
    cancel(): void {
        if (this.#run) this.#cancelRun(this.#run)
    }

    /**
     * Cancels the turn left running by `detach()`, as an aborted `prompt()` would: `session/cancel`, and the process is
     * stopped if agy does not end the turn in `cancelGrace` ms (default: the grace of the call that detached). Returns
     * whether this call cancelled a running turn; false when no turn is carried, it had ended by itself, or it was
     * cancelled already.
     */
    cancelCarried(cancelGrace?: number): boolean {
        const run = this.#run
        if (!run?.carried || run.controller.signal.aborted) return false
        this.#cancelRun(run, cancelGrace ?? run.cancelGrace)
        return run.controller.signal.aborted
    }

    async close(): Promise<void> {
        this.cancel()
        if (this.#run?.handoverTimer) clearTimeout(this.#run.handoverTimer)
        await this.process.stop(this.#stopTimings)
    }

    #startRun(): Run {
        const run: Run = { controller: new AbortController(), carried: false, buffer: [], sent: [], cancelGrace: 10_000, kills: [] }
        this.#run = run
        return run
    }

    #endRun(run: Run): void {
        if (this.#run === run) this.#run = undefined
        if (run.handoverTimer) clearTimeout(run.handoverTimer)
        run.handoverTimer = undefined
    }

    /**
     * Sends `session/cancel` for a running turn and, with `cancelGrace`, stops the process if agy does not end it in
     * that time. Does nothing for a turn that is not running (a detached one that ended by itself).
     */
    #cancelRun(run: Run, cancelGrace?: number): void {
        if (run.controller.signal.aborted) return
        const waiting = new Set(run.sent.filter((sent) => !sent.settled))
        if (!run.call && waiting.size === 0) return
        run.controller.abort()
        if (run.handoverTimer) clearTimeout(run.handoverTimer)
        run.handoverTimer = undefined
        this.process.connection.notify("session/cancel", { sessionId: this.id })
        if (cancelGrace === undefined || waiting.size === 0) return
        // The timer belongs to the requests that were unanswered now: requests sent later do not keep it armed.
        const timer = setTimeout(() => void this.process.stop(this.#stopTimings), cancelGrace)
        timer.unref?.()
        run.kills.push({ timer, waiting })
    }

    #send(run: Run, blocks: readonly ContentBlock[]): Sent {
        const sent: Sent = { settled: false, failed: false, done: Promise.resolve() }
        sent.done = this.process.connection
            .request<PromptResponse>("session/prompt", { sessionId: this.id, prompt: blocks })
            .then(
                (response) => void (sent.response = response ?? {}),
                (error: unknown) => {
                    sent.failed = true
                    sent.error = error
                },
            )
            .then(() => {
                sent.settled = true
                for (const kill of run.kills) {
                    kill.waiting.delete(sent)
                    if (kill.waiting.size === 0) clearTimeout(kill.timer)
                }
                // No call follows a carried turn, so nobody else would hear of its failure.
                if (sent.failed && run.carried && !run.controller.signal.aborted) {
                    this.#log?.("the agy turn left running for the next message failed", sent.error)
                }
            })
        run.sent.push(sent)
        return sent
    }

    /** Gives requests of the turn that were sent before `own` a moment to be answered, so their usage is counted. */
    async #waitForEarlier(run: Run, own: Sent): Promise<void> {
        const waiting = run.sent.filter((sent) => sent !== own && !sent.settled)
        if (waiting.length === 0) return
        let timer: NodeJS.Timeout | undefined
        const timeout = new Promise<void>((resolve) => {
            timer = setTimeout(resolve, EARLIER_REQUESTS_WAIT)
            timer.unref?.()
        })
        await Promise.race([Promise.all(waiting.map((sent) => sent.done)), timeout])
        clearTimeout(timer)
    }

    #receive(update: SessionUpdate & { configOptions?: readonly ConfigOption[] }): void {
        if (update.sessionUpdate === "config_option_update") this.#learnConfig(update.configOptions)
        const run = this.#run
        if (run?.call) run.call.listener(update)
        else if (run?.carried) run.buffer.push(update)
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
