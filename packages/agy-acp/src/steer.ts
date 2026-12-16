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
    readonly items: Map<string, Item>
}

export interface Watch {
    /** True while a steer message that has been pending for the confirmation delay is still pending. */
    readonly due: boolean
    stop(): void
}

function record(value: unknown): Record<string, unknown> | undefined {
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined
}

export class SteerWatch {
    readonly #delay: number
    readonly #watched = new Map<string, Watched>()

    constructor(options: { readonly confirmDelay?: number } = {}) {
        this.#delay = options.confirmDelay ?? DEFAULT_CONFIRM_DELAY
    }

    /**
     * Starts watching a session; `onDue` runs once for each message that becomes due. Only events seen from now on count.
     * A session has one watch: watching it again stops the earlier one.
     */
    watch(sessionID: string, onDue: () => void): Watch {
        this.#drop(sessionID)
        const watched: Watched = { onDue, items: new Map() }
        this.#watched.set(sessionID, watched)
        return {
            get due() {
                return [...watched.items.values()].some((item) => item.due)
            },
            stop: () => {
                if (this.#watched.get(sessionID) === watched) this.#drop(sessionID)
            },
        }
    }

    /** Takes one raw event; anything that is not an inbox event of a watched session is ignored. */
    observe(event: unknown): void {
        const type = record(event)?.type
        const data = record(record(event)?.data)
        const sessionID = data?.sessionID
        const inboxID = data?.inboxID
        if (typeof type !== "string" || typeof sessionID !== "string" || typeof inboxID !== "string") return
        const watched = this.#watched.get(sessionID)
        if (!watched) return
        switch (type) {
            case "session.inbox.enqueued": {
                const item = record(data?.item)
                if (!item || watched.items.has(inboxID)) return
                // Compactions and moves are not messages the model is waiting for.
                if (item.type !== "user" && item.type !== "synthetic") return
                const entry: Item = { steer: false, due: false, timer: undefined }
                watched.items.set(inboxID, entry)
                this.#setSteer(watched, entry, item.delivery === "steer")
                return
            }
            case "session.inbox.delivery.changed": {
                const entry = watched.items.get(inboxID)
                if (entry) this.#setSteer(watched, entry, data?.delivery === "steer")
                return
            }
            case "session.inbox.delivered":
            case "session.inbox.cancelled": {
                const entry = watched.items.get(inboxID)
                if (!entry) return
                if (entry.timer) clearTimeout(entry.timer)
                watched.items.delete(inboxID)
                return
            }
        }
    }

    #setSteer(watched: Watched, entry: Item, steer: boolean): void {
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
                watched.onDue()
            } catch {
                // The caller's problem must not break event delivery.
            }
        }, this.#delay)
        entry.timer.unref?.()
    }

    #drop(sessionID: string): void {
        const watched = this.#watched.get(sessionID)
        if (!watched) return
        this.#watched.delete(sessionID)
        for (const item of watched.items.values()) if (item.timer) clearTimeout(item.timer)
        watched.items.clear()
    }
}
