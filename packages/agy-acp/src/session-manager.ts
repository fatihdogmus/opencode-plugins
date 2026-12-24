// Maps OpenCode sessions to agy sessions: one agy ACP session (in its own process) per OpenCode session, turns run
// one at a time, idle processes stop, and a stopped session is resumed or replaced on the next turn.
import type { AgySession } from "./agy-session.ts"

interface Entry {
    session?: AgySession
    /** The ACP session ID, kept after the process stops so the next turn can resume it. */
    acpId?: string
    idle?: NodeJS.Timeout
    /** The tail of this session's turn queue. */
    queue: Promise<void>
    /**
     * The agy conversation's context occupancy: the last `usage_update.used` of a normal turn. Unknown for a new
     * conversation and after a compaction. Kept across an idle stop and `session/resume`, since agy keeps the context.
     */
    contextUsed?: number
}

export interface Lease {
    readonly session: AgySession
    /** True when agy has no earlier conversation for this OpenCode session (new or replaced, not resumed). */
    readonly fresh: boolean
    /** The last known context occupancy of this agy conversation, in tokens; `undefined` when unknown. */
    readonly contextUsed: () => number | undefined
    /** Records the occupancy a normal turn reported, or `undefined` once it is unknown (after a compaction). */
    readonly setContextUsed: (tokens: number | undefined) => void
    /** Stops the process; the next turn resumes the conversation in a new one, or starts over with `fresh`. */
    readonly retire: (options?: { readonly fresh?: boolean }) => Promise<void>
    /** Ends the turn: the next queued turn may run, and the idle timer starts. */
    readonly release: () => void
}

/** Opens an agy session, resuming `resumeId` when given and possible. */
export type Opener = (resumeId: string | undefined) => Promise<AgySession>

export class SessionManager {
    readonly #entries = new Map<string, Entry>()
    readonly #idleTimeout: number
    #closed = false

    constructor(options: { idleTimeout: number }) {
        this.#idleTimeout = options.idleTimeout
    }

    /** Waits for earlier turns of the session, then returns its live agy session, opening one if needed. */
    async acquire(sessionID: string, open: Opener): Promise<Lease> {
        if (this.#closed) throw new Error("agy-acp is shutting down")
        const entry = this.#entry(sessionID)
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
            this.#scheduleIdle(sessionID, entry)
            unlock()
        }
        const occupancy = {
            contextUsed: () => entry.contextUsed,
            setContextUsed: (tokens: number | undefined) => {
                entry.contextUsed = tokens
            },
        }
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
            if (entry.session?.alive) return { session: entry.session, fresh: false, retire, release, ...occupancy }
            if (entry.session) {
                // Died since the last turn (crash or idle stop): make sure it is gone.
                await entry.session.close().catch(() => undefined)
                entry.session = undefined
            }
            const session = await open(entry.acpId)
            if (this.#closed) {
                await session.close()
                throw new Error("agy-acp is shutting down")
            }
            entry.session = session
            entry.acpId = session.id
            // A new conversation (not a resumed one) starts with an unknown occupancy.
            if (!session.resumed) entry.contextUsed = undefined
            return { session, fresh: !session.resumed, retire, release, ...occupancy }
        } catch (error) {
            release()
            throw error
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

    /** Forgets an OpenCode session and stops its process. */
    async forget(sessionID: string): Promise<void> {
        const entry = this.#entries.get(sessionID)
        if (!entry) return
        this.#entries.delete(sessionID)
        if (entry.idle) clearTimeout(entry.idle)
        await entry.session?.close()
    }

    /** Stops every process; used on plugin unload. */
    async closeAll(): Promise<void> {
        this.#closed = true
        const entries = [...this.#entries.values()]
        this.#entries.clear()
        await Promise.all(
            entries.map(async (entry) => {
                if (entry.idle) clearTimeout(entry.idle)
                await entry.session?.close().catch(() => undefined)
            }),
        )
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
            entry = { queue: Promise.resolve() }
            this.#entries.set(sessionID, entry)
        }
        return entry
    }

    #scheduleIdle(sessionID: string, entry: Entry): void {
        if (this.#closed || this.#idleTimeout <= 0 || this.#entries.get(sessionID) !== entry) return
        if (entry.idle) clearTimeout(entry.idle)
        entry.idle = setTimeout(() => {
            entry.idle = undefined
            const session = entry.session
            if (!session || session.busy) return
            // Keep `acpId`: the next turn resumes the conversation in a new process.
            entry.session = undefined
            void session.close()
        }, this.#idleTimeout)
        entry.idle.unref?.()
    }
}
