// One `agy acp` child process: spawn, ACP `initialize`, and a teardown that leaves nothing behind.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { RpcConnection, type RpcHandlers } from "./rpc.ts"

/** The ACP protocol version this client asks for. agy (1.6.4) answers 1; what this client uses is the same in both. */
export const PROTOCOL_VERSION = 2

export interface AgyLaunch {
    /** The `agy` executable (path or name on PATH). */
    readonly command: string
    /** Arguments, starting with `acp`. */
    readonly args: readonly string[]
    /** Working directory of the process. */
    readonly cwd: string
    readonly env?: NodeJS.ProcessEnv
}

export interface StopTimings {
    /** How long to wait after closing stdin before SIGTERM, in ms. */
    readonly graceful: number
    /** How long to wait after SIGTERM before SIGKILL, in ms. */
    readonly terminate: number
}

/** What the client offers agy, and how long agy may take to answer `initialize`. */
export interface ClientSettings {
    readonly version: string
    /** Whether the client serves `fs/read_text_file`. */
    readonly readTextFile: boolean
    readonly startupTimeout: number
    /** How a start that fails or is aborted stops the process. */
    readonly stopTimings?: StopTimings | undefined
    /** Stops the process while it is still starting. */
    readonly signal?: AbortSignal | undefined
}

const DEFAULT_STOP: StopTimings = { graceful: 1500, terminate: 2000 }

export interface InitializeResult {
    readonly protocolVersion?: number
    readonly agentCapabilities?: {
        readonly sessionCapabilities?: Record<string, unknown>
        readonly loadSession?: boolean
        readonly mcpCapabilities?: { readonly http?: boolean }
        readonly _meta?: { readonly antigravity?: { readonly systemPrompt?: { readonly append?: boolean } } }
        readonly [key: string]: unknown
    }
    readonly agentInfo?: { readonly name?: string; readonly version?: string }
    readonly authMethods?: readonly { readonly id: string; readonly name?: string }[]
}

/** Every live process, so a host that exits without running plugin cleanup still kills them. */
const live = new Set<AgyProcess>()
let exitHookInstalled = false

function installExitHook(): void {
    if (exitHookInstalled) return
    exitHookInstalled = true
    process.once("exit", () => {
        for (const agy of live) agy.killNow()
    })
}

/** Number of `agy` processes this module currently owns; for tests and diagnostics. */
export function liveProcessCount(): number {
    return live.size
}

export class AgyProcess {
    readonly connection: RpcConnection
    readonly #child: ChildProcessWithoutNullStreams
    readonly #exited: Promise<void>
    readonly #group: boolean
    #stderr = ""
    #exitCode: number | null = null
    #exitSignal: NodeJS.Signals | null = null
    #hasExited = false
    #stopping: Promise<void> | undefined
    initializeResult: InitializeResult = {}

    private constructor(child: ChildProcessWithoutNullStreams, handlers: RpcHandlers, group: boolean) {
        this.#child = child
        this.#group = group
        this.connection = new RpcConnection(child.stdout, child.stdin, handlers)
        child.stderr.on("data", (chunk: Buffer) => {
            // Keep the tail only: it explains a failed start or a crash.
            this.#stderr = (this.#stderr + chunk.toString("utf8")).slice(-4000)
        })
        this.#exited = new Promise((resolve) => {
            child.once("exit", (code, signal) => {
                this.#hasExited = true
                this.#exitCode = code
                this.#exitSignal = signal
                live.delete(this)
                this.connection.close(new Error(`agy exited (${signal ?? `code ${code}`})${this.#stderrNote()}`))
                resolve()
            })
        })
        // Do not keep the host's event loop alive for this child; stdin EOF stops it if the host goes away.
        child.unref()
        for (const stream of [child.stdin, child.stdout, child.stderr] as unknown as { unref?: () => void }[]) stream.unref?.()
        live.add(this)
        installExitHook()
    }

    /** Spawns `agy acp` and completes the ACP `initialize` handshake. */
    static async start(launch: AgyLaunch, handlers: RpcHandlers, client: ClientSettings): Promise<AgyProcess> {
        const group = process.platform !== "win32"
        const child = spawn(launch.command, [...launch.args], {
            cwd: launch.cwd,
            env: launch.env ?? process.env,
            stdio: ["pipe", "pipe", "pipe"],
            // Own process group, so teardown also reaches anything agy started.
            detached: group,
        })
        const spawned = new Promise<void>((resolve, reject) => {
            child.once("spawn", () => resolve())
            child.once("error", (error: NodeJS.ErrnoException) => {
                reject(
                    error.code === "ENOENT"
                        ? new Error(
                              `Antigravity CLI not found: "${launch.command}". Install agy, or set the plugin's agyPath option or the AGY_BIN environment variable.`,
                          )
                        : error,
                )
            })
        })
        await spawned
        const agy = new AgyProcess(child, handlers, group)
        const abort = () => void agy.stop(client.stopTimings)
        client.signal?.addEventListener("abort", abort, { once: true })
        if (client.signal?.aborted) abort()
        try {
            agy.initializeResult = await agy.connection.request<InitializeResult>(
                "initialize",
                {
                    protocolVersion: PROTOCOL_VERSION,
                    clientCapabilities: {
                        // Offering writes would swap agy edits for whole-file writes.
                        fs: { readTextFile: client.readTextFile, writeTextFile: false },
                        terminal: false,
                        // agy sends notices and compaction updates only to clients that offer these.
                        session: { notices: {}, compaction: {} },
                    },
                    clientInfo: { name: "opencode-agy-acp", title: "OpenCode (agy-acp plugin)", version: client.version },
                },
                client.startupTimeout,
            )
        } catch (error) {
            await agy.stop(client.stopTimings)
            throw error
        } finally {
            client.signal?.removeEventListener("abort", abort)
        }
        return agy
    }

    get alive(): boolean {
        return !this.#hasExited && !this.connection.closed
    }

    get pid(): number | undefined {
        return this.#child.pid
    }

    get exited(): Promise<void> {
        return this.#exited
    }

    get stderrTail(): string {
        return this.#stderr
    }

    get exitStatus(): { code: number | null; signal: NodeJS.Signals | null } {
        return { code: this.#exitCode, signal: this.#exitSignal }
    }

    /** stdin EOF, then SIGTERM, then SIGKILL; resolves once the process has exited. */
    stop(timings: StopTimings = DEFAULT_STOP): Promise<void> {
        this.#stopping ??= this.#shutdown(timings)
        return this.#stopping
    }

    /** Synchronous last resort for process exit. */
    killNow(): void {
        if (this.#hasExited) return
        this.#signal("SIGKILL")
    }

    async #shutdown(timings: StopTimings): Promise<void> {
        if (this.#hasExited) return
        try {
            this.#child.stdin.end()
        } catch {
            // Already closed.
        }
        if (await this.#waitForExit(timings.graceful)) return
        this.#signal("SIGTERM")
        if (await this.#waitForExit(timings.terminate)) return
        this.#signal("SIGKILL")
        await this.#waitForExit(timings.terminate)
    }

    #signal(signal: NodeJS.Signals): void {
        const pid = this.#child.pid
        if (pid === undefined) return
        try {
            if (this.#group) process.kill(-pid, signal)
            else this.#child.kill(signal)
        } catch {
            try {
                this.#child.kill(signal)
            } catch {
                // Already gone.
            }
        }
    }

    async #waitForExit(ms: number): Promise<boolean> {
        if (this.#hasExited) return true
        let timer: NodeJS.Timeout | undefined
        const timeout = new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), ms)
            timer.unref?.()
        })
        const done = await Promise.race([this.#exited.then(() => true), timeout])
        if (timer) clearTimeout(timer)
        return done
    }

    #stderrNote(): string {
        const tail = this.#stderr.trim()
        return tail ? `: ${tail.split("\n").slice(-5).join(" | ")}` : ""
    }
}
