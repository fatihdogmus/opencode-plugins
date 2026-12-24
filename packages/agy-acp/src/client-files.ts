// Serves agy's `fs/read_text_file` requests: a file agy asks this client to read, after OpenCode's `read` rules (and
// `external_directory`, outside the project) allowed it.
import { readFile, realpath, stat } from "node:fs/promises"
import { resolve } from "node:path"
import { permissionChecks, type PathContext, type PermissionCheck } from "./permission.ts"
import { RpcError } from "./rpc.ts"

const MAX_BYTES = 8 * 1024 * 1024
const INVALID_PARAMS = -32602
const NOT_FOUND = -32002

export interface ReadRequest {
    readonly sessionId?: string
    readonly path?: string
    /** First line to return, 1-based. */
    readonly line?: number | null
    /** Number of lines to return. */
    readonly limit?: number | null
}

const real = (path: string) => realpath(path).catch(() => path)

/** Reads a UTF-8 text file. The path is checked with every symlink resolved, so a link cannot leave the project unseen. */
export async function readClientFile(
    request: ReadRequest,
    context: PathContext,
    assert: (check: PermissionCheck) => Promise<void>,
): Promise<{ content: string }> {
    if (typeof request.path !== "string" || request.path.length === 0) throw new RpcError(INVALID_PARAMS, "path is required")
    const path = await realpath(resolve(context.directory, request.path)).catch(() => {
        throw new RpcError(NOT_FOUND, `File not found: ${request.path}`)
    })
    const resolved: PathContext = { directory: await real(context.directory), internal: await Promise.all(context.internal.map(real)) }
    for (const check of permissionChecks({ toolCall: { name: "client_view_file", kind: "read", locations: [{ path }] } }, resolved)) {
        try {
            await assert(check)
        } catch {
            throw new RpcError(INVALID_PARAMS, `Reading ${request.path} was not permitted`)
        }
    }
    const info = await stat(path)
    if (!info.isFile() || info.size > MAX_BYTES) throw new RpcError(INVALID_PARAMS, `Not a text file under ${MAX_BYTES} bytes: ${request.path}`)
    let text: string
    try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(path))
    } catch {
        throw new RpcError(INVALID_PARAMS, `Not a UTF-8 text file: ${request.path}`)
    }
    if (text.includes("\0")) throw new RpcError(INVALID_PARAMS, `Not a text file: ${request.path}`)
    if (request.line == null && request.limit == null) return { content: text }
    const lines = text.split("\n")
    const start = Math.max(0, (request.line ?? 1) - 1)
    return { content: lines.slice(start, request.limit == null ? undefined : start + request.limit).join("\n") }
}
