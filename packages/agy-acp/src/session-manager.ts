// Maps OpenCode sessions to agy sessions: one agy ACP session (in its own process) per OpenCode session, turns run
// one at a time, idle processes stop, and a stopped session is resumed or replaced on the next turn.
import type { AgySession } from "./agy-session.ts"

interface Entry {
    session?: AgySession
    /** The ACP session ID, kept after the process stops so the next turn can resume it. */
    acpId?: string
    /** True until agy was sent a prompt in this conversation: it knows nothing of the OpenCode session yet. */
    empty: boolean
    idle?: NodeJS.Timeout
    /** The tail of this session's turn queue. */
    queue: Promise<void>
    /** Aborted, with the reason, once the entry is not used any more; also stops an agy that is still starting. */
    readonly gone: AbortController
    /** Settles, never rejects, when the agy session being opened is open or has failed. */
    opening?: Promise<unknown>
    /**
     * The agy conversation's context occupancy: the last `usage_update.used` of a normal turn. Unknown for a new
     * conversation and after a compaction. Kept across an idle stop and `session/resume`, since agy keeps the context.
     */
    contextUsed?: number
}

export interface Lease {
    readonly session: AgySession
    /** True when agy was told nothing of this OpenCode session yet (a new or replaced conversation, not a resumed one). */
    readonly fresh: boolean
    /** Records that agy was sent a prompt; until then every lease is `fresh`. */
    readonly prompted: () => void
    /** The last known context occupancy of this agy conversation, in tokens; `undefined` when unknown. */
    readonly contextUsed: () => number | undefined
    /** Records the occupancy a normal turn reported, or `undefined` once it is unknown (after a compaction). */
    readonly setContextUsed: (tokens: number | undefined) => void
    /** Stops the process; the next turn resumes the conversation in a new one, or starts over with `fresh`. */
    readonly retire: (options?: { readonly fresh?: boolean }) => Promise<void>
    /** Ends the turn: the next queued turn may run, and the idle timer starts. */
    readonly release: () => void
}

/** Opens an agy session, resuming `resumeId` when given and possible; gives up when `signal` is aborted. */
export type Opener = (resumeId: string | undefined, signal: AbortSignal) => Promise<AgySession>

const shuttingDown = () => new Error("agy-acp is shutting down")

export class SessionManager {
    readonly #entries = new Map<string, Entry>()
    readonly #idleTimeout: number
    #closed = false

    constructor(options: { idleTimeout: number }) {
        this.#idleTimeout = options.idleTimeout
    }

    /** Waits for earlier turns of the session, then returns its live agy session, opening one if needed. */
    async acquire(sessionID: string, open: Opener): Promise<Lease> {
        if (this.#closed) throw shuttingDown()
        const entry = this.#entry(sessionID)
        const gone = entry.gone.signal
        let unlock!: () => void
        const turn = new Promise<void>((resolve) => (unlock = resolve))
        const previous = entry.queue
        entry.queue = previous.then(() => turn)
        await previous
        await this.#recycle(entry)
        if (entry.idle) {
            clearTimeout(entry.idle)
            entry.idle = undefined
        }
        let released = false
        const release = () => {
            if (released) return
            released = true
            if (entry.session?.interrupted) {
                void this.#recycle(entry).finally(unlock)
                return
            }
            this.#scheduleIdle(entry)
            unlock()
        }
        const lease = (session: AgySession): Lease => ({
            session,
            fresh: entry.empty,
            prompted: () => {
                entry.empty = false
            },
            contextUsed: () => entry.contextUsed,
            setContextUsed: (tokens) => {
                entry.contextUsed = tokens
            },
            retire,
            release,
        })
        const retire = async (options: { readonly fresh?: boolean } = {}) => {
            const session = entry.session
            entry.session = undefined
            if (options.fresh) {
                entry.acpId = undefined
                entry.contextUsed = undefined
            }
            await session?.close().catch(() => undefined)
        }
        try {
            // The plugin was unloaded or the session deleted while this turn waited.
            gone.throwIfAborted()
            if (entry.session?.alive) return lease(entry.session)
            if (entry.session) {
                // Died since the last turn (crash or idle stop): make sure it is gone.
                await entry.session.close().catch(() => undefined)
                entry.session = undefined
            }
            // Nothing is lost with an empty conversation, and a new one gets the current instructions.
            const opening = open(entry.empty ? undefined : entry.acpId, gone).then(async (session) => {
                if (gone.aborted) await session.close()
                return session
            })
            entry.opening = opening.catch(() => undefined)
            const session = await opening
            gone.throwIfAborted()
            entry.session = session
            entry.acpId = session.id
            if (!session.resumed) {
                entry.empty = true
                // A new conversation starts with an unknown occupancy.
                entry.contextUsed = undefined
            }
            return lease(session)
        } catch (error) {
            release()
            // An agy that was stopped while it started fails with an error of its own.
            throw gone.aborted ? gone.reason : error
        }
    }

    /** The live agy session of an OpenCode session, if any. */
    get(sessionID: string): AgySession | undefined {
        const session = this.#entries.get(sessionID)?.session
        return session?.alive ? session : undefined
    }

    /** Stops the process of a session whose turn was cancelled outside a lease; the next turn resumes in a new one. */
    recycle(sessionID: string): void {
        const entry = this.#entries.get(sessionID)
        if (entry?.session?.interrupted) entry.queue = entry.queue.then(() => this.#recycle(entry))
    }

    /** Forgets an OpenCode session and stops its process, also one that is still starting. */
    async forget(sessionID: string): Promise<void> {
        const entry = this.#entries.get(sessionID)
        if (!entry) return
        this.#entries.delete(sessionID)
        await this.#stop(entry, new Error("The OpenCode session was deleted"))
    }

    /** Stops every process, also those that are still starting; used on plugin unload. */
    async closeAll(): Promise<void> {
        this.#closed = true
        const entries = [...this.#entries.values()]
        this.#entries.clear()
        await Promise.all(entries.map((entry) => this.#stop(entry, shuttingDown())))
    }

    async #stop(entry: Entry, reason: Error): Promise<void> {
        entry.gone.abort(reason)
        if (entry.idle) clearTimeout(entry.idle)
        await Promise.all([entry.session?.close().catch(() => undefined), entry.opening])
    }

    /**
     * Stops a process whose turn was cancelled, once agy has ended that turn: agy can be left stuck, or go on with work of
     * the cancelled turn. `acpId` stays, so the next turn resumes the conversation.
     */
    async #recycle(entry: Entry): Promise<void> {
        const session = entry.session
        if (!session?.interrupted) return
        await session.ended()
        if (entry.session === session) entry.session = undefined
        await session.close().catch(() => undefined)
    }

    #entry(sessionID: string): Entry {
        let entry = this.#entries.get(sessionID)
        if (!entry) {
            entry = { empty: true, queue: Promise.resolve(), gone: new AbortController() }
            this.#entries.set(sessionID, entry)
        }
        return entry
    }

    #scheduleIdle(entry: Entry): void {
        if (this.#idleTimeout <= 0 || entry.gone.signal.aborted) return
        if (entry.idle) clearTimeout(entry.idle)
        entry.idle = setTimeout(() => {
            entry.idle = undefined
            const session = entry.session
            if (!session) return
            // A turn left running, or waiting for the result of an OpenCode tool: look again later.
            if (session.alive && (session.busy || session.awaited)) return this.#scheduleIdle(entry)
            // Keep `acpId`: the next turn resumes the conversation in a new process.
            entry.session = undefined
            void session.close()
        }, this.#idleTimeout)
        entry.idle.unref?.()
    }
}
