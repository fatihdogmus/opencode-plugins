// One agy ACP session in its own `agy acp` process: create or resume, select the model, run prompts, cancel.
import { AgyProcess, type AgyLaunch, type StopTimings } from "./agy-process.ts"
import { RpcError } from "./rpc.ts"
import type { PermissionOutcome, PermissionRequest } from "./permission.ts"
import type { ReadRequest } from "./client-files.ts"
import type { ContentBlock } from "./prompt.ts"
import type { ToolBridge } from "./tool-bridge.ts"
import { CarriedTools, sumUsage, type PromptResponse, type SessionUpdate } from "./turn.ts"

/** How long agy may take to answer each request that starts a session, in ms. */
const DEFAULT_STARTUP_TIMEOUT = 90_000
/** The inactivity check looks at the clock at least this often, in ms, so it can tell a sleeping host from a silent agy. */
const INACTIVITY_SLICE = 60_000
/** A check that comes this much too late means the host slept, in ms. */
const HOST_SLEEP_TOLERANCE = 30_000
/** Text agy sends outside a turn is complete once nothing followed for this long, in ms. */
const LATE_REPLY_QUIET = 2_000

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
    /** OpenCode's tools for this session, closed with it, and the `systemAppend` to use instead when agy can take them. */
    readonly tools?: { readonly bridge: ToolBridge; readonly systemAppend?: string }
    /** An earlier ACP session to reopen with `session/resume`; a new session starts when that fails. */
    readonly resumeId?: string
    /** Answers agy's permission requests. */
    readonly permission: (request: PermissionRequest, signal: AbortSignal) => Promise<PermissionOutcome>
    readonly log?: (message: string, detail?: unknown) => void
    readonly stopTimings?: StopTimings
    /** How long a turn left running by `detach()` waits for the next `prompt()` before it is cancelled, in ms; default 60 000. */
    readonly handoverGrace?: number
    /** How long agy may take to answer each startup request, in ms; default 90 000. */
    readonly startupTimeout?: number
    /** The sign-in method to select with `authenticate` if agy offers it; `false` or unset sends none. */
    readonly authMethod?: string | false
    /** Serves `fs/read_text_file`; without it the client does not offer file reads. */
    readonly readTextFile?: (request: ReadRequest, signal: AbortSignal) => Promise<{ content: string }>
    /** A turn in which agy sends nothing for this long, with no tool call or request open, is ended, in ms; `0` or unset disables. */
    readonly inactivityTimeout?: number
    /** Receives text agy sent while no turn was running, once it is complete. */
    readonly onLateReply?: (text: string) => void
    /** Stops agy, and fails the opening, while the session is still being opened. */
    readonly signal?: AbortSignal
}

/** agy sent nothing for `inactivityTimeout` ms during a turn. */
export class AgyInactiveError extends Error {
    constructor(timeout: number) {
        const minutes = Math.max(1, Math.round(timeout / 60_000))
        super(`agy sent nothing for ${minutes} ${minutes === 1 ? "minute" : "minutes"}, so the turn was stopped. Send a message to continue.`)
        this.name = "AgyInactiveError"
    }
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
    /** Whether the next `prompt()` is expected however long it takes (`detach({ wait: true })`). */
    awaited: boolean
    /** Updates received while no call follows the turn. */
    readonly buffer: SessionUpdate[]
    /** The turn's requests whose result no call has reported yet. */
    sent: Sent[]
    cancelGrace: number
    handoverTimer?: NodeJS.Timeout
    /** The process-stop timers armed by cancels of this turn. */
    kills: Kill[]
    /** Whether the turn was cancelled because agy went silent. */
    inactive: boolean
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
        const reason = cause instanceof Error && cause.message ? ` (${cause.message})` : ""
        super(
            `agy is not signed in${reason}. Run "agy" once in a terminal and sign in with Google (or "agy acp --login"), then retry.`,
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
    /** OpenCode's tools, if agy was given them. */
    readonly tools: ToolBridge | undefined
    /** agy's tool calls that outlast the OpenCode message they began in. */
    readonly carriedTools = new CarriedTools()
    #config = new Map<string, string>()
    #offeredValues = new Map<string, string[]>()
    #run: Run | undefined
    readonly #stopTimings: StopTimings | undefined
    readonly #handoverGrace: number
    readonly #log: OpenOptions["log"]
    readonly #inactivityTimeout: number
    readonly #onLateReply: OpenOptions["onLateReply"]
    /** When agy last showed a sign of life during a turn. */
    #lastActivity = 0
    /** Tool calls agy has started and not finished in this turn, its subagents' included. */
    readonly #openTools = new Set<string>()
    /** agy's requests to this client that are not answered yet. */
    #openRequests = 0
    #interrupted = false
    #ended: Promise<unknown> = Promise.resolve()
    #late = ""
    #lateTimer: NodeJS.Timeout | undefined

    private constructor(process: AgyProcess, id: string, resumed: boolean, response: SessionResponse, settings: OpenOptions, tools: ToolBridge | undefined) {
        this.process = process
        this.tools = tools
        if (tools) tools.accepts = () => this.#run !== undefined && !this.#run.controller.signal.aborted && this.busy
        this.id = id
        this.resumed = resumed
        this.response = response
        this.#stopTimings = settings.stopTimings
        this.#handoverGrace = settings.handoverGrace ?? DEFAULT_HANDOVER_GRACE
        this.#log = settings.log
        this.#inactivityTimeout = settings.inactivityTimeout ?? 0
        this.#onLateReply = settings.onLateReply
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
                const controller = session ? session.#run?.controller : undefined
                if (method === "session/request_permission") {
                    if (!session || !controller) return { outcome: { outcome: "cancelled" } }
                    try {
                        return await session.#answering(options.permission(params as PermissionRequest, controller.signal))
                    } catch (error) {
                        options.log?.("permission handling failed; rejecting", error)
                        return { outcome: { outcome: "cancelled" } }
                    }
                }
                if (method === "fs/read_text_file" && options.readTextFile) {
                    if (!session || !controller) throw new RpcError(-32600, "No turn is running")
                    return await session.#answering(options.readTextFile((params ?? {}) as ReadRequest, controller.signal))
                }
                // No file writes or terminals were offered, so agy should not ask for anything else.
                throw new RpcError(-32601, `Method not supported by this client: ${method}`)
            },
        }
        const startupTimeout = options.startupTimeout ?? DEFAULT_STARTUP_TIMEOUT
        let agy: AgyProcess
        try {
            options.signal?.throwIfAborted()
            agy = await AgyProcess.start(options.launch, handlers, {
                version: options.clientVersion,
                readTextFile: options.readTextFile !== undefined,
                startupTimeout,
                stopTimings: options.stopTimings,
                signal: options.signal,
            })
        } catch (error) {
            options.tools?.bridge.close()
            throw wrapStartError(error)
        }
        const abort = () => void agy.stop(options.stopTimings)
        options.signal?.addEventListener("abort", abort, { once: true })
        if (options.signal?.aborted) abort()
        try {
            const authMethod = options.authMethod
            if (authMethod && agy.initializeResult.authMethods?.some((method) => method.id === authMethod)) {
                // With a saved sign-in this returns by itself; without one agy waits for a browser, which nobody answers here.
                await agy.connection.request("authenticate", { methodId: authMethod }, startupTimeout).catch((error: unknown) => {
                    throw agy.alive ? new AgyAuthError(error) : error
                })
            }
            const capabilities = agy.initializeResult.agentCapabilities
            const canAddDirectories = capabilities?.sessionCapabilities?.additionalDirectories !== undefined
            const canAppend = capabilities?._meta?.antigravity?.systemPrompt?.append === true
            if (options.additionalDirectories.length > 0 && !canAddDirectories) {
                options.log?.("agy does not advertise additionalDirectories; extra roots are not passed", options.additionalDirectories)
            }
            let tools = options.tools?.bridge
            if (tools && capabilities?.mcpCapabilities?.http !== true) {
                options.log?.("agy does not advertise HTTP MCP servers; it gets none of OpenCode's tools")
                tools.close()
                tools = undefined
            }
            const systemAppend = tools ? options.tools?.systemAppend : options.systemAppend
            if (systemAppend && !canAppend) {
                options.log?.("agy does not advertise systemPrompt.append; the agent instructions are not delivered")
            }
            const base = {
                cwd: options.cwd,
                mcpServers: tools ? [tools.entry] : [],
                ...(canAddDirectories && options.additionalDirectories.length > 0
                    ? { additionalDirectories: [...options.additionalDirectories] }
                    : {}),
            }
            let response: SessionResponse | undefined
            let resumed = false
            if (options.resumeId && capabilities?.sessionCapabilities?.resume !== undefined) {
                try {
                    // The session keeps the text appended when it was created: do not send it again (agy would add it twice).
                    response = await agy.connection.request<SessionResponse>(
                        "session/resume",
                        { ...base, sessionId: options.resumeId },
                        startupTimeout,
                    )
                    response = { ...response, sessionId: response?.sessionId ?? options.resumeId }
                    resumed = true
                } catch (error) {
                    options.log?.("could not resume the agy session; starting a new one", error)
                }
            }
            if (!response) {
                response = await agy.connection.request<SessionResponse>(
                    "session/new",
                    {
                        ...base,
                        ...(systemAppend && canAppend ? { _meta: { antigravity: { systemPrompt: { append: systemAppend } } } } : {}),
                    },
                    startupTimeout,
                )
            }
            if (!response?.sessionId) throw new Error("agy did not return a session ID")
            session = new AgySession(agy, response.sessionId, resumed, response, options, tools)
            for (const update of pendingUpdates) session.#receive(update)
            return session
        } catch (error) {
            options.tools?.bridge.close()
            await agy.stop(options.stopTimings)
            throw wrapStartError(error)
        } finally {
            options.signal?.removeEventListener("abort", abort)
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

    /** Whether a next `prompt()` is expected to take a turn over, so the process has to stay, also once agy has ended the turn. */
    get awaited(): boolean {
        const run = this.#run
        return run?.carried === true && (run.awaited || run.handoverTimer !== undefined)
    }

    /** Whether a turn of this process was cancelled. Such a process is replaced: agy may be stuck or still be working on it. */
    get interrupted(): boolean {
        return this.#interrupted
    }

    /** Resolves once agy has answered the prompts that were cancelled, or its process has stopped. */
    async ended(): Promise<void> {
        await this.#ended
    }

    /** Text agy sent while no turn was running and that `onLateReply` has not received; the caller takes it over. */
    takeLateReply(): string {
        clearTimeout(this.#lateTimer)
        this.#lateTimer = undefined
        const text = this.#late.trim()
        this.#late = ""
        return text
    }

    /** Sets a config option (`model`, `thought_level`) unless it already has that value; `resend` sets it in any case. */
    async configure(configId: string, value: string, options: { readonly resend?: boolean } = {}): Promise<void> {
        if (this.#config.get(configId) === value && !options.resend) return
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
     * A turn in which agy goes silent is cancelled the same way and fails with `AgyInactiveError`.
     *
     * After `detach()` the next call takes the running turn over: it first replays the updates buffered meanwhile, then
     * sends its prompt, which agy reads at its next model call (or runs as a new turn if the old one has ended), and its
     * result carries the usage of the earlier requests of the turn too. Without blocks it sends nothing and only follows
     * the turn to its end.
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
        if (blocks.length === 0 && (!carried || carried.controller.signal.aborted)) throw new Error("agy runs no turn to continue")
        const run = carried ?? this.#startRun()
        // The tool calls a turn left open when it ended say nothing about the turn that starts now.
        if (run.controller.signal.aborted || run.sent.every((sent) => sent.settled)) this.#openTools.clear()
        // A turn cancelled while it was carried is over: the prompt starts a new one.
        if (run.controller.signal.aborted) run.controller = new AbortController()
        if (run.handoverTimer) clearTimeout(run.handoverTimer)
        run.handoverTimer = undefined
        run.carried = false
        run.awaited = false
        run.cancelGrace = cancelGrace
        const call: Call = { listener: onUpdate, handedOver: false }
        run.call = call
        const cancel = () => this.#cancelRun(run, cancelGrace)
        signal?.addEventListener("abort", cancel, { once: true })
        const stopWatching = this.#watchActivity(run, cancel)
        try {
            // `detach()` refuses until the request below is sent, so a replay cannot be cut short.
            for (const update of run.buffer.splice(0)) onUpdate(update)
            // Cancelled while replaying: the prompt is not sent.
            if (run.controller.signal.aborted) return { stopReason: "cancelled" }
            const own = blocks.length > 0 ? this.#send(run, blocks) : run.sent.at(-1)!
            call.own = own
            const handedOver = new Promise<true>((resolve) => (call.handOver = () => resolve(true)))
            if ((await Promise.race([own.done, handedOver])) === true) return { stopReason: "handover" }
            if (run.inactive) throw new AgyInactiveError(this.#inactivityTimeout)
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
            stopWatching()
            signal?.removeEventListener("abort", cancel)
            if (run.call === call) run.call = undefined
            if (!call.handedOver) this.#endRun(run)
        }
    }

    /**
     * Lets the attached `prompt()` call return at once with `handover` while agy keeps running the turn; updates are
     * buffered, permission requests are still answered, and the next `prompt()` takes the turn over. Without that
     * call within `handoverGrace` ms the turn is cancelled (or, if agy has ended it by then, its text becomes a late reply),
     * except with `wait`: an OpenCode tool, such as a question to the user, can run for hours. Returns false, and does
     * nothing, unless a call is attached and its request was sent and not answered yet.
     */
    detach(options: { readonly wait?: boolean } = {}): boolean {
        const run = this.#run
        const call = run?.call
        if (!run || !call?.own || call.own.settled || call.handedOver || run.controller.signal.aborted) return false
        call.handedOver = true
        run.call = undefined
        run.carried = true
        run.awaited = options.wait === true
        if (!options.wait) {
            run.handoverTimer = setTimeout(() => {
                run.handoverTimer = undefined
                if (!run.carried) return
                // Nobody took the turn over: agy is told to stop it, or, if it ended by itself, its text is delivered.
                if (this.busy) this.#cancelRun(run, run.cancelGrace)
                else this.#deliverCarried(run)
            }, this.#handoverGrace)
            run.handoverTimer.unref?.()
        }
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

    /**
     * For a carried turn that agy has ended: no `prompt()` is expected to take it over any more. With `deliver` its text
     * becomes a late reply; otherwise the text is only shown if a `prompt()` comes after all.
     */
    releaseCarried(options: { readonly deliver: boolean }): void {
        const run = this.#run
        if (!run?.carried || this.busy || run.controller.signal.aborted) return
        clearTimeout(run.handoverTimer)
        run.handoverTimer = undefined
        run.awaited = false
        if (options.deliver) this.#deliverCarried(run)
    }

    async close(): Promise<void> {
        this.cancel()
        if (this.awaited) this.releaseCarried({ deliver: true })
        clearTimeout(this.#run?.handoverTimer)
        this.#deliverLateReply()
        this.tools?.close()
        await this.process.stop(this.#stopTimings)
    }

    #startRun(): Run {
        const run: Run = { controller: new AbortController(), carried: false, awaited: false, buffer: [], sent: [], cancelGrace: 10_000, kills: [], inactive: false }
        this.#run = run
        return run
    }

    /** Counts a request of agy as open until it is answered: agy waits for this client, so it is not silent. */
    async #answering<T>(answer: Promise<T>): Promise<T> {
        this.#openRequests += 1
        try {
            return await answer
        } finally {
            this.#openRequests -= 1
            this.#lastActivity = Date.now()
        }
    }

    /** Calls `cancel` once agy was silent for the inactivity timeout; returns a function that ends the watch. */
    #watchActivity(run: Run, cancel: () => void): () => void {
        const timeout = this.#inactivityTimeout
        if (timeout <= 0) return () => {}
        this.#lastActivity = Date.now()
        let timer: NodeJS.Timeout
        const arm = () => {
            const armedAt = Date.now()
            const slice = Math.min(Math.max(this.#lastActivity + timeout - armedAt, 1), INACTIVITY_SLICE)
            timer = setTimeout(() => {
                const now = Date.now()
                // agy keeps a tool call open while its command or timer runs, also in the background.
                const waiting = this.#openRequests > 0 || this.#openTools.size > 0
                if (waiting || now - armedAt > slice + HOST_SLEEP_TOLERANCE) this.#lastActivity = now
                if (now - this.#lastActivity < timeout) return arm()
                if (run.controller.signal.aborted) return
                run.inactive = true
                cancel()
            }, slice)
            timer.unref?.()
        }
        arm()
        return () => clearTimeout(timer)
    }

    #deliverLateReply(): void {
        const text = this.takeLateReply()
        if (text) this.#onLateReply?.(text)
    }

    /** Ends a carried turn that nobody takes over, and passes on the text of it that no message has shown. */
    #deliverCarried(run: Run): void {
        this.#endRun(run)
        for (const update of run.buffer.splice(0)) {
            // As in a message, a tool call ends the text before it.
            if (update.sessionUpdate === "tool_call" && this.#late) this.#late += "\n\n"
            this.#receiveLate(update)
        }
        this.#deliverLateReply()
    }

    #endRun(run: Run): void {
        if (this.#run === run) this.#run = undefined
        this.tools?.fail("The turn ended before OpenCode ran this call.")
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
        this.#interrupted = true
        this.#ended = Promise.all([...waiting].map((sent) => sent.done))
        if (run.handoverTimer) clearTimeout(run.handoverTimer)
        run.handoverTimer = undefined
        this.process.connection.notify("session/cancel", { sessionId: this.id })
        this.tools?.fail("The turn was cancelled.")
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
        this.#lastActivity = Date.now()
        if ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") && update.toolCallId) {
            if (update.status === "completed" || update.status === "failed") this.#openTools.delete(update.toolCallId)
            else if (update.status || update.sessionUpdate === "tool_call") this.#openTools.add(update.toolCallId)
        }
        const run = this.#run
        if (run?.call) run.call.listener(update)
        else if (run?.carried) run.buffer.push(update)
        else this.#receiveLate(update)
    }

    /** agy can reply after its turn has ended, such as when a background command finishes. The rest of a cancelled turn is not wanted. */
    #receiveLate(update: SessionUpdate): void {
        if (this.#interrupted || !this.#onLateReply || update.sessionUpdate !== "agent_message_chunk") return
        const content = update.content as { type?: string; text?: string } | undefined
        if (content?.type !== "text" || !content.text) return
        this.#late += content.text
        clearTimeout(this.#lateTimer)
        this.#lateTimer = setTimeout(() => this.#deliverLateReply(), LATE_REPLY_QUIET)
        this.#lateTimer.unref?.()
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
