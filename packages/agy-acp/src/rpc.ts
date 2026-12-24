// Newline-delimited JSON-RPC 2.0 over a pair of streams: the transport ACP uses on stdio.
import { createInterface } from "node:readline"
import type { Readable, Writable } from "node:stream"

export class RpcError extends Error {
    readonly code: number
    readonly data: unknown

    constructor(code: number, message: string, data?: unknown) {
        super(message)
        this.name = "RpcError"
        this.code = code
        this.data = data
    }
}

export interface RpcHandlers {
    /** A notification from the peer (no reply expected). */
    readonly notification: (method: string, params: unknown) => void
    /** A request from the peer; the resolved value is the result, a thrown error becomes a JSON-RPC error. */
    readonly request: (method: string, params: unknown) => Promise<unknown>
}

interface Pending {
    readonly resolve: (value: unknown) => void
    readonly reject: (error: Error) => void
}

export class RpcConnection {
    readonly #output: Writable
    readonly #handlers: RpcHandlers
    readonly #pending = new Map<number, Pending>()
    #nextId = 1
    #closed: Error | undefined

    constructor(input: Readable, output: Writable, handlers: RpcHandlers) {
        this.#output = output
        this.#handlers = handlers
        const lines = createInterface({ input })
        lines.on("line", (line) => this.#receive(line))
        lines.on("close", () => this.close(new Error("The connection closed")))
        // A write after the peer exited must not crash the host.
        output.on("error", (error) => this.close(error))
    }

    get closed(): boolean {
        return this.#closed !== undefined
    }

    /** Sends a request; with `timeoutMs`, it fails when the peer has not answered by then. */
    request<T = unknown>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
        if (this.#closed) return Promise.reject(this.#closed)
        const id = this.#nextId++
        let timer: NodeJS.Timeout | undefined
        const answer = new Promise<T>((resolve, reject) => {
            this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
            if (timeoutMs !== undefined) {
                timer = setTimeout(() => {
                    this.#pending.delete(id)
                    reject(new Error(`agy did not answer ${method} within ${Math.round(timeoutMs / 1000)} s`))
                }, timeoutMs)
                timer.unref?.()
            }
            this.#send({ jsonrpc: "2.0", id, method, params })
        })
        return timer ? answer.finally(() => clearTimeout(timer)) : answer
    }

    notify(method: string, params: unknown): void {
        if (this.#closed) return
        this.#send({ jsonrpc: "2.0", method, params })
    }

    /** Rejects every pending request; later calls fail with `reason`. */
    close(reason: Error): void {
        if (this.#closed) return
        this.#closed = reason
        for (const pending of this.#pending.values()) pending.reject(reason)
        this.#pending.clear()
    }

    #send(message: unknown): void {
        try {
            this.#output.write(`${JSON.stringify(message)}\n`)
        } catch (error) {
            this.close(error instanceof Error ? error : new Error(String(error)))
        }
    }

    #receive(line: string): void {
        if (line.trim().length === 0) return
        let message: Record<string, unknown>
        try {
            message = JSON.parse(line) as Record<string, unknown>
        } catch {
            return // Not a protocol message (a stray log line); ignore it.
        }
        if (typeof message !== "object" || message === null) return
        const { id, method } = message
        if (typeof method === "string") {
            if (id === undefined || id === null) {
                this.#handlers.notification(method, message.params)
                return
            }
            void this.#answer(id, method, message.params)
            return
        }
        if (typeof id !== "number") return
        const pending = this.#pending.get(id)
        if (!pending) return
        this.#pending.delete(id)
        const error = message.error as { code?: unknown; message?: unknown; data?: unknown } | undefined
        if (error) {
            pending.reject(
                new RpcError(typeof error.code === "number" ? error.code : -32603, String(error.message ?? "Unknown error"), error.data),
            )
        } else {
            pending.resolve(message.result)
        }
    }

    async #answer(id: unknown, method: string, params: unknown): Promise<void> {
        try {
            const result = await this.#handlers.request(method, params)
            this.#send({ jsonrpc: "2.0", id, result: result ?? null })
        } catch (error) {
            const code = error instanceof RpcError ? error.code : -32603
            const text = error instanceof Error ? error.message : String(error)
            this.#send({ jsonrpc: "2.0", id, error: { code, message: text } })
        }
    }
}
