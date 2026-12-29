// Keeps a model usable after its plugin instance was replaced. OpenCode caches the language model a provider gave it, also
// when it reloads the plugin (after an update or a config change), and goes on calling the one of the instance that was
// disposed. Such a model passes the call to a live instance instead. The list is on `globalThis`, since a reloaded plugin
// is a new copy of these modules.
import type { LanguageModelV3 } from "@ai-sdk/provider"

export interface Instance {
    readonly directory: string
    readonly model: (id: string) => LanguageModelV3
}

const KEY = Symbol.for("@fatihdogmus/opencode-agy-acp/instances")

function live(): Set<Instance> {
    const store = globalThis as unknown as Record<symbol, Set<Instance> | undefined>
    return (store[KEY] ??= new Set())
}

/** Adds a live instance; returns a function that removes it. */
export function register(instance: Instance): () => void {
    live().add(instance)
    return () => void live().delete(instance)
}

/** The instance itself while it is live, else the newest live one, preferably for the same directory. */
function current(instance: Instance): Instance {
    if (live().has(instance)) return instance
    const others = [...live()].reverse()
    return others.find((other) => other.directory === instance.directory) ?? others[0] ?? instance
}

/** The model as OpenCode gets it. */
export function lastingModel(instance: Instance, id: string): LanguageModelV3 {
    const own = instance.model(id)
    return {
        specificationVersion: own.specificationVersion,
        provider: own.provider,
        modelId: own.modelId,
        supportedUrls: own.supportedUrls,
        doGenerate: (options) => current(instance).model(id).doGenerate(options),
        doStream: (options) => current(instance).model(id).doStream(options),
    }
}
