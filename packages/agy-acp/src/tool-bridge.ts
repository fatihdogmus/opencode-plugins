// Gives agy some of OpenCode's own tools (`subagent`, `execute`, …) through an MCP server inside this plugin. The server
// only takes calls and answers them: a call becomes a tool call of the OpenCode message (see `language-model.ts`), so
// OpenCode runs it with its own permissions, and the result it sends with the next model call goes back to agy.
import { createHash, randomUUID } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

/** Starts the server's name in agy, which names it in every call (`ServerName`). */
export const BRIDGE_PREFIX = "opencode_"
/** The name of the server for these tools, as `serverName` makes it. */
export const BRIDGE_NAME = new RegExp(`^${BRIDGE_PREFIX}[0-9a-f]{8}$`)
/** Marks the tool calls of this bridge, so their results are recognized in a later request, also after a restart. */
export const BRIDGE_CALL_PREFIX = "octool_"
/** A waiting call's response stream gets a comment this often, in ms, so neither side takes it for dead. */
const KEEP_ALIVE = 5_000
/**
 * agy gives up on an MCP call after 3 minutes. A call that takes longer is answered before that, in ms, with the notice
 * below; its result is then no longer awaited here and becomes a message (see `language-model.ts`).
 */
const ANSWER_WITHIN = 165_000
const STILL_RUNNING =
    "OpenCode is still running this call. Do not repeat it: its result will be sent to you as a message " +
    "(<opencode_tool_result>). If you have nothing else to do until then, end your turn."
const MAX_BODY = 32 * 1024 * 1024
const PROTOCOL_VERSION = "2025-06-18"

export interface BridgedTool {
    readonly name: string
    readonly description?: string
    readonly inputSchema: unknown
}

/** A call agy made: `input` is the arguments as JSON. */
export interface BridgedCall {
    readonly id: string
    readonly name: string
    readonly input: string
}

export type ToolContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }

export interface ToolOutput {
    readonly content: readonly ToolContent[]
    readonly isError: boolean
}

/** An entry of `mcpServers` in `session/new`. */
export interface McpServerEntry {
    readonly type: "http"
    readonly name: string
    readonly url: string
    readonly headers: readonly { readonly name: string; readonly value: string }[]
}

interface OpenCall extends BridgedCall {
    /** The JSON-RPC ID, which `notifications/cancelled` names. */
    readonly requestId: unknown
    readonly reply: (output: ToolOutput) => void
    /** Whether it was handed to OpenCode. */
    taken: boolean
}

interface RpcMessage {
    readonly id?: unknown
    readonly method?: unknown
    readonly params?: Record<string, unknown>
}

/**
 * agy keeps the schemas of a server's tools in one folder per server name, which every session rewrites when it starts:
 * under one name, a session without `subagent` would delete that schema for a session that has it. So the name depends
 * on the tools.
 */
function serverName(tools: readonly BridgedTool[]): string {
    return `${BRIDGE_PREFIX}${createHash("sha256").update(JSON.stringify(tools)).digest("hex").slice(0, 8)}`
}

function failure(text: string): ToolOutput {
    return { content: [{ type: "text", text }], isError: true }
}

/** The tools of one agy session. */
export class ToolBridge {
    readonly entry: McpServerEntry
    /** The tools OpenCode offers the session's agent now. */
    tools: readonly BridgedTool[]
    /** Whether agy has a turn that can take a call; without one a call is refused. */
    accepts: () => boolean = () => false
    /** Called when a call was added to the queue. */
    onCall: (() => void) | undefined
    readonly #calls = new Map<string, OpenCall>()
    readonly #answerWithin: number
    readonly #onClose: () => void

    constructor(entry: McpServerEntry, tools: readonly BridgedTool[], answerWithin: number, onClose: () => void) {
        this.entry = entry
        this.tools = tools
        this.#answerWithin = answerWithin
        this.#onClose = onClose
    }

    /** Whether agy made calls that `take()` has not returned yet. */
    get queued(): boolean {
        for (const call of this.#calls.values()) if (!call.taken) return true
        return false
    }

    /** The queued calls; their results are expected through `answer()`. */
    take(): BridgedCall[] {
        const calls = [...this.#calls.values()].filter((call) => !call.taken)
        for (const call of calls) call.taken = true
        return calls.map(({ id, name, input }) => ({ id, name, input }))
    }

    /** Whether agy still waits for the result of this call. */
    waits(id: string): boolean {
        return this.#calls.has(id)
    }

    answer(id: string, output: ToolOutput): void {
        const call = this.#calls.get(id)
        if (!call) return
        this.#calls.delete(id)
        call.reply(output)
    }

    /** Answers every open call with an error. */
    fail(reason: string): void {
        for (const id of [...this.#calls.keys()]) this.answer(id, failure(reason))
    }

    close(): void {
        this.fail("The OpenCode session was closed.")
        this.#onClose()
    }

    /** Adds a call agy made; returns a function that forgets it, for when agy stops waiting. */
    call(requestId: unknown, name: string, input: unknown, reply: (output: ToolOutput) => void): () => void {
        if (!this.tools.some((tool) => tool.name === name)) {
            reply(failure(`OpenCode offers no tool "${name}" to this agent. Available: ${this.tools.map((tool) => tool.name).join(", ") || "none"}.`))
            return () => {}
        }
        if (!this.accepts()) {
            reply(failure("OpenCode tools can only be called during a turn, and none is running."))
            return () => {}
        }
        const id = `${BRIDGE_CALL_PREFIX}${randomUUID().replaceAll("-", "")}`
        const timer = setTimeout(() => {
            // A call OpenCode never got has no result to wait for.
            const taken = this.#calls.get(id)?.taken
            this.answer(id, taken ? { content: [{ type: "text", text: STILL_RUNNING }], isError: false } : failure("OpenCode did not run this call in time."))
        }, this.#answerWithin)
        timer.unref?.()
        this.#calls.set(id, {
            id,
            name,
            input: JSON.stringify(input ?? {}),
            requestId,
            reply: (output) => {
                clearTimeout(timer)
                reply(output)
            },
            taken: false,
        })
        this.onCall?.()
        return () => {
            clearTimeout(timer)
            this.#calls.delete(id)
        }
    }

    /** agy gave up on a request. */
    cancelled(requestId: unknown): void {
        for (const call of this.#calls.values()) {
            if (call.requestId === requestId) this.answer(call.id, failure("Cancelled."))
        }
    }
}

async function readBody(request: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of request) {
        size += (chunk as Buffer).length
        if (size > MAX_BODY) throw new Error("request too large")
        chunks.push(chunk as Buffer)
    }
    return Buffer.concat(chunks).toString("utf8")
}

function send(response: ServerResponse, status: number, body?: unknown): void {
    const text = body === undefined ? "" : JSON.stringify(body)
    response.writeHead(status, { ...(text ? { "content-type": "application/json" } : {}), "content-length": Buffer.byteLength(text) })
    response.end(text)
}

/** One HTTP server on a loopback port for all sessions, started with the first; the bearer token tells them apart. */
export class ToolServer {
    readonly #bridges = new Map<string, ToolBridge>()
    readonly #answerWithin: number
    #listening: Promise<{ server: Server; url: string }> | undefined

    constructor(options: { readonly answerWithin?: number } = {}) {
        this.#answerWithin = options.answerWithin ?? ANSWER_WITHIN
    }

    async open(tools: readonly BridgedTool[]): Promise<ToolBridge> {
        this.#listening ??= this.#listen()
        const { url } = await this.#listening.catch((error: unknown) => {
            this.#listening = undefined
            throw error
        })
        const token = randomUUID()
        const entry: McpServerEntry = { type: "http", name: serverName(tools), url, headers: [{ name: "Authorization", value: `Bearer ${token}` }] }
        const bridge = new ToolBridge(entry, tools, this.#answerWithin, () => void this.#bridges.delete(token))
        this.#bridges.set(token, bridge)
        return bridge
    }

    async close(): Promise<void> {
        for (const bridge of [...this.#bridges.values()]) bridge.close()
        const listening = await this.#listening?.catch(() => undefined)
        this.#listening = undefined
        if (!listening) return
        await new Promise<void>((resolve) => {
            listening.server.close(() => resolve())
            listening.server.closeAllConnections()
        })
    }

    #listen(): Promise<{ server: Server; url: string }> {
        return new Promise((resolve, reject) => {
            const server = createServer((request, response) => {
                this.#handle(request, response).catch(() => {
                    if (!response.headersSent) send(response, 400)
                    else response.end()
                })
            })
            // Calls wait for minutes; `ANSWER_WITHIN` is the limit.
            server.requestTimeout = 0
            server.timeout = 0
            server.once("error", reject)
            server.listen(0, "127.0.0.1", () => {
                server.unref()
                resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` })
            })
        })
    }

    async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const bridge = this.#bridges.get(/^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1] ?? "")
        if (!bridge) return send(response, 401)
        // No stream of server messages is offered (GET), and there is no MCP session to end (DELETE).
        if (request.method !== "POST") return send(response, 405)
        const message = JSON.parse(await readBody(request)) as RpcMessage
        const { id, method, params } = message
        if (id === undefined || id === null) {
            if (method === "notifications/cancelled") bridge.cancelled(params?.requestId)
            return send(response, 202)
        }
        const result = (value: unknown) => send(response, 200, { jsonrpc: "2.0", id, result: value })
        switch (method) {
            case "initialize":
                return result({
                    protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_VERSION,
                    capabilities: { tools: {} },
                    serverInfo: { name: bridge.entry.name, version: "1" },
                })
            case "ping":
                return result({})
            case "tools/list":
                return result({ tools: bridge.tools })
            case "tools/call":
                return this.#call(bridge, id, params, response)
            default:
                return send(response, 200, { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } })
        }
    }

    /** Answers with an event stream: it can be kept alive for as long as the call takes. */
    #call(bridge: ToolBridge, requestId: unknown, params: Record<string, unknown> | undefined, response: ServerResponse): void {
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
        response.write(": waiting\n\n")
        const timer = setInterval(() => response.write(": waiting\n\n"), KEEP_ALIVE)
        timer.unref?.()
        let forget = () => {}
        response.once("close", () => {
            clearInterval(timer)
            forget()
        })
        forget = bridge.call(requestId, String(params?.name), params?.arguments, (output) => {
            clearInterval(timer)
            response.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: requestId, result: output })}\n\n`)
        })
    }
}
