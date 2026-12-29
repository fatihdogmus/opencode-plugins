// Tells a running agy turn that the user sent another message to its session. OpenCode delivers such a `steer` message
// only between model calls, and one agy turn is one model call, so the message would wait for the whole turn; the plugin
// ends the OpenCode message early instead (see `language-model.ts`). This module only watches OpenCode's inbox events.

/** The inbox events a `SteerWatch` needs, as `ctx.event.subscribe` types. */
export const INBOX_EVENTS = [
    "session.inbox.enqueued",
    "session.inbox.delivered",
    "session.inbox.cancelled",
    "session.inbox.delivery.changed",
] as const

/** How long a steer message must stay pending before it counts, in ms: a message delivered at once is not worth a handover. */
const DEFAULT_CONFIRM_DELAY = 250

interface Item {
    /** Whether the message is a `steer` message of a kind that counts. */
    steer: boolean
    due: boolean
    timer: NodeJS.Timeout | undefined
}

interface Watched {
    readonly onDue: () => void
}

export interface Watch {
    /** True while a steer message that has been pending for the confirmation delay is still pending; false once stopped. */
    readonly due: boolean
    stop(): void
}

function record(value: unknown): Record<string, unknown> | undefined {
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined
}

export class SteerWatch {
    readonly #delay: number
    readonly #watched = new Map<string, Watched>()
    /**
     * The undelivered messages of every session, watched or not: one sent while agy starts, or left over from the last
     * message, is pending before the turn's watch begins.
     */
    readonly #pending = new Map<string, Map<string, Item>>()

    constructor(options: { readonly confirmDelay?: number } = {}) {
        this.#delay = options.confirmDelay ?? DEFAULT_CONFIRM_DELAY
    }

    /**
     * Starts watching a session; `onDue` runs once for each message that becomes due from now on. A message that is due
     * already only shows in `due`. A session has one watch: watching it again stops the earlier one.
     */
    watch(sessionID: string, onDue: () => void): Watch {
        const watched: Watched = { onDue }
        this.#watched.set(sessionID, watched)
        const active = () => this.#watched.get(sessionID) === watched
        const anyDue = () => [...(this.#pending.get(sessionID)?.values() ?? [])].some((item) => item.due)
        return {
            get due() {
                return active() && anyDue()
            },
            stop: () => {
                if (active()) this.#watched.delete(sessionID)
            },
        }
    }

    /** Forgets every pending message; for when the events end, since deliveries would go unnoticed from then on. */
    clear(): void {
        for (const items of this.#pending.values()) for (const item of items.values()) clearTimeout(item.timer)
        this.#pending.clear()
    }

    /** Takes one raw event; anything that is not an inbox event is ignored. */
    observe(event: unknown): void {
        const type = record(event)?.type
        const data = record(record(event)?.data)
        const sessionID = data?.sessionID
        const inboxID = data?.inboxID
        if (typeof type !== "string" || typeof sessionID !== "string" || typeof inboxID !== "string") return
        const items = this.#pending.get(sessionID)
        switch (type) {
            case "session.inbox.enqueued": {
                const item = record(data?.item)
                if (!item || items?.has(inboxID)) return
                // Compactions and moves are not messages the model is waiting for.
                if (item.type !== "user" && item.type !== "synthetic") return
                const entry: Item = { steer: false, due: false, timer: undefined }
                if (items) items.set(inboxID, entry)
                else this.#pending.set(sessionID, new Map([[inboxID, entry]]))
                this.#setSteer(sessionID, entry, item.delivery === "steer")
                return
            }
            case "session.inbox.delivery.changed": {
                const entry = items?.get(inboxID)
                if (entry) this.#setSteer(sessionID, entry, data?.delivery === "steer")
                return
            }
            case "session.inbox.delivered":
            case "session.inbox.cancelled": {
                const entry = items?.get(inboxID)
                if (!items || !entry) return
                clearTimeout(entry.timer)
                items.delete(inboxID)
                if (items.size === 0) this.#pending.delete(sessionID)
                return
            }
        }
    }

    #setSteer(sessionID: string, entry: Item, steer: boolean): void {
        if (entry.steer === steer) return
        entry.steer = steer
        if (!steer) {
            if (entry.timer) clearTimeout(entry.timer)
            entry.timer = undefined
            entry.due = false
            return
        }
        entry.timer = setTimeout(() => {
            entry.timer = undefined
            entry.due = true
            try {
                this.#watched.get(sessionID)?.onDue()
            } catch {
                // The caller's problem must not break event delivery.
            }
        }, this.#delay)
        entry.timer.unref?.()
    }
}
