// How agy's own tool calls appear in OpenCode: known agy tools are shown as OpenCode's native tools (`read`, `edit`,
// `write`, `shell`, `grep`, `glob`, `webfetch`, `websearch`) with OpenCode's field names, so OpenCode renders its
// usual cards instead of a raw argument dump. agy still runs every one of them; OpenCode only displays them.

/** A tool call as OpenCode shows it: the tool name and its input. */
export interface DisplayCall {
    readonly name: string
    readonly input: Record<string, unknown>
    /** Whether `name` is one of OpenCode's own tools (rather than `agy_<tool>`). */
    readonly native: boolean
}

type Args = Record<string, unknown>

function str(args: Args, ...keys: string[]): string | undefined {
    for (const key of keys) {
        const value = args[key]
        if (typeof value === "string" && value.length > 0) return value
    }
    return undefined
}

function int(args: Args, ...keys: string[]): number | undefined {
    for (const key of keys) {
        const value = args[key]
        const number = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN
        if (Number.isInteger(number) && number >= 0) return number
    }
    return undefined
}

/** Only the defined entries, so a card never shows `undefined` fields. */
function compact(input: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined))
}

/** agy's replacements, single (`Target`/`Replacement`) or several (`Edits`/`ReplacementChunks`). */
function replacements(args: Args): { oldString: string; newString: string }[] | undefined {
    const pair = (entry: unknown) => {
        if (typeof entry !== "object" || entry === null) return undefined
        const oldString = str(entry as Args, "Target", "TargetContent", "old_string", "oldString")
        const newString = (entry as Args).Replacement ?? (entry as Args).ReplacementContent ?? (entry as Args).new_string ?? (entry as Args).newString
        return oldString !== undefined && typeof newString === "string" ? { oldString, newString } : undefined
    }
    const list = args.Edits ?? args.ReplacementChunks
    if (Array.isArray(list)) {
        const edits = list.map(pair)
        return edits.length > 0 && edits.every((edit) => edit !== undefined) ? (edits as { oldString: string; newString: string }[]) : undefined
    }
    const single = pair(args)
    return single ? [single] : undefined
}

/** Joins several replacements into one edit card; the gaps between them are elided. */
const GAP = "\n…\n"

type Mapper = (args: Args) => Record<string, unknown> | undefined

const MAPPERS: Readonly<Record<string, readonly [name: string, map: Mapper]>> = {
    read_file: ["read", readInput],
    view_file: ["read", readInput],
    list_dir: ["read", (args) => withPath(str(args, "DirectoryPath", "Path", "path"))],
    write_file: ["write", (args) => {
        // `write` replaces the whole file; shown as one, an append would look as if the rest of the file was gone.
        if (/^true$/i.test(String(args.Append))) return undefined
        const path = str(args, "Path", "TargetFile", "AbsolutePath", "FilePath", "path")
        const content = args.Content ?? args.CodeContent ?? args.content
        return path && typeof content === "string" ? { path, content } : undefined
    }],
    write_to_file: ["write", (args) => MAPPERS.write_file![1](args)],
    edit_file: ["edit", editInput],
    replace_file_content: ["edit", editInput],
    multi_replace_file_content: ["edit", editInput],
    run_command: ["shell", (args) => {
        const command = str(args, "CommandLine", "command", "Command", "cmd")
        return command ? compact({ command, description: str(args, "toolSummary", "summary"), workdir: str(args, "Cwd", "cwd") }) : undefined
    }],
    grep_search: ["grep", (args) => {
        const pattern = str(args, "Query", "Pattern", "pattern", "query")
        return pattern ? compact({ pattern, path: str(args, "SearchPath", "Path", "path"), include: includes(args) }) : undefined
    }],
    find_by_name: ["glob", (args) => {
        const pattern = str(args, "Pattern", "pattern")
        return pattern ? compact({ pattern, path: str(args, "SearchDirectory", "SearchPath", "Path", "path") }) : undefined
    }],
    read_url_content: ["webfetch", (args) => {
        const url = str(args, "Url", "url", "URL")
        return url ? { url } : undefined
    }],
    search_web: ["websearch", (args) => {
        const query = str(args, "query", "Query")
        if (!query) return undefined
        const domain = str(args, "domain", "Domain")
        return { query: domain ? `${query} site:${domain}` : query }
    }],
}

function withPath(path: string | undefined): Record<string, unknown> | undefined {
    return path ? { path } : undefined
}

function readInput(args: Args): Record<string, unknown> | undefined {
    const path = str(args, "Path", "AbsolutePath", "TargetFile", "FilePath", "path")
    if (!path) return undefined
    const start = int(args, "StartLine")
    const end = int(args, "EndLine")
    return compact({
        path,
        offset: start,
        limit: start !== undefined && end !== undefined && end >= start ? end - start + 1 : undefined,
    })
}

function editInput(args: Args): Record<string, unknown> | undefined {
    const path = str(args, "Path", "TargetFile", "AbsolutePath", "FilePath", "path")
    const edits = replacements(args)
    if (!path || !edits) return undefined
    return {
        path,
        oldString: edits.map((edit) => edit.oldString).join(GAP),
        newString: edits.map((edit) => edit.newString).join(GAP),
    }
}

function includes(args: Args): string | undefined {
    const value = args.Includes ?? args.includes
    if (typeof value === "string") return value
    if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
        return value.length === 1 ? (value[0] as string) : value.length > 1 ? `{${value.join(",")}}` : undefined
    }
    return undefined
}

/** The agy tool's own name, sanitized for OpenCode (`agy_<tool>`), for tools without a native card. */
export function fallbackName(tool: string): string {
    return `agy_${tool.replace(/[^A-Za-z0-9_-]/g, "_")}`
}

/**
 * How one agy tool call is shown. A known tool whose arguments map cleanly becomes OpenCode's native tool; anything
 * else keeps `agy_<tool>` with agy's own arguments (and its title, when agy sent one).
 */
export function displayCall(tool: string, title: string | undefined, rawInput: unknown, native = true): DisplayCall {
    const args = typeof rawInput === "object" && rawInput !== null && !Array.isArray(rawInput) ? (rawInput as Args) : {}
    const mapper = native && Object.hasOwn(MAPPERS, tool) ? MAPPERS[tool] : undefined
    const mapped = mapper?.[1](args)
    if (mapper && mapped) return { name: mapper[0], input: mapped, native: true }
    const name = fallbackName(tool)
    return { name, input: { ...(title && title !== name ? { title } : {}), ...args }, native: false }
}

/** agy's wrapping of a tool result: `{ output: "…" }` (or `{ error: "…" }`). */
function unwrap(value: unknown): string | undefined {
    if (typeof value === "string") return value
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
    const record = value as Args
    for (const key of ["output", "error", "content", "text", "message"]) {
        if (typeof record[key] === "string") return record[key] as string
    }
    return undefined
}

/** The keys of agy's wrapping, for telling it from a JSON file or a command's JSON output with keys of its own. */
const WRAPPING = ["output", "error", "exit_code", "exitCode"]

/**
 * The text OpenCode shows as a tool's output: agy's own `{"output": "…"}` wrapping removed and line endings normalized,
 * so it reads as the file, command output or message it is. Other values are shown as indented JSON.
 */
export function outputText(rawOutput: unknown): string {
    if (rawOutput === undefined || rawOutput === null) return ""
    let text = unwrap(rawOutput)
    if (text === undefined) return JSON.stringify(rawOutput, null, 2)
    // agy sometimes sends the wrapped form as a JSON string itself.
    const trimmed = text.trim()
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        try {
            const parsed = JSON.parse(trimmed) as object
            const inner = Object.keys(parsed).every((key) => WRAPPING.includes(key)) ? unwrap(parsed) : undefined
            if (inner !== undefined) text = inner
        } catch {
            // Plain text that happens to look like an object.
        }
    }
    return text.replace(/\r\n/g, "\n")
}

/** agy's header on the output of a command that succeeded, with the duration it adds to long commands. */
const SUCCESS_HEADER = /^(?:Duration: [^\n]*\n)?Command exited with code 0\.\n\n(?:Command output:\n)?/

/** A successful command's output without agy's header, as OpenCode's own `shell` shows it. Other text is unchanged. */
export function commandOutput(text: string): string {
    return text.replace(SUCCESS_HEADER, "")
}
