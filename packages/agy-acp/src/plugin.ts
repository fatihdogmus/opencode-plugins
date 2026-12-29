// The OpenCode V2 plugin: registers the `agy` provider and backs its models with agy ACP sessions.
import { appendFileSync } from "node:fs"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { ProviderEditor } from "@opencode/plugin/promise/provider"
import type { AISDKHooks } from "@opencode/plugin/promise/aisdk"
import type { SessionHooks } from "@opencode/plugin/promise/session"
import type { AgySession } from "./agy-session.ts"
import {
    FALLBACK_MODELS,
    groupCatalog,
    modelsFromSession,
    parseSavedCatalog,
    PROVIDER_ID,
    readAgyModels,
    toModelInfo,
    type AgyModel,
    type CatalogModel,
} from "./catalog.ts"
import { workspaceRoots, type PermissionRule } from "./directories.ts"
import { lastingModel, register, type Instance } from "./instances.ts"
import { createLanguageModel, HEADERS, type ModelDependencies, type RunningTurn, type SessionContext } from "./language-model.ts"
import { acpArgs, conversationsDirectory, readOptions } from "./options.ts"
import {
    buildSystemAppend,
    buildTranscript,
    instructionsFromSystem,
    lateReplyMessage,
    titleFrom,
    type Instructions,
    type PromptMessage,
    type SystemPart,
} from "./prompt.ts"
import { SessionManager } from "./session-manager.ts"
import { INBOX_EVENTS, SteerWatch } from "./steer.ts"
import { ToolServer } from "./tool-bridge.ts"

export const PLUGIN_ID = "agy-acp"
export const PROVIDER_NAME = "Antigravity (agy)"
/** `aisdk:` routes the provider through the `aisdk` hooks, where this plugin supplies the model; nothing is installed. */
export const PROVIDER_PACKAGE = "aisdk:@fatihdogmus/opencode-agy-acp"
const CLIENT_VERSION = "0.1.0"
const CATALOG_KEY = "catalog"
/** A saved catalog older than this is refreshed with `agy models` in the background. */
const CATALOG_MAX_AGE = 24 * 60 * 60_000
const HOOK_OPTIONS = { providerID: PROVIDER_ID } as const
/** The events that end an execution (a run with all its model calls); `data: { sessionID }`, `interrupted` also `reason`. */
const EXECUTION_END_EVENTS = ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"] as const
const SESSION_DELETED = "session.deleted"

const COMPACTION_NOTE =
    "agy keeps the full conversation in its own session and compacts it there; nothing was sent to agy for this " +
    "compaction. Plain-text transcript up to this point (tool calls and reasoning omitted):"

function log(message: string, detail?: unknown): void {
    console.warn(`[agy-acp] ${message}`, detail ?? "")
}

export interface SetupOverrides {
    /** Replaces `agy models` (tests). */
    readonly readModels?: (command: string) => Promise<AgyModel[]>
    readonly stopTimings?: ModelDependencies["stopTimings"]
    /** Replaces the handover settings (tests). */
    readonly steer?: { readonly confirmDelay?: number; readonly handoverGrace?: number }
}

export async function setup(ctx: Plugin.Context, overrides: SetupOverrides = {}): Promise<() => Promise<void>> {
    const options = readOptions(ctx.options)
    const manager = new SessionManager({ idleTimeout: options.idleTimeout })
    const readModels = overrides.readModels ?? ((command: string) => readAgyModels(command))

    // The catalog: saved from an earlier run, else agy's list as of this release, refreshed from agy in the background.
    const saved = parseSavedCatalog(await ctx.storage.get(CATALOG_KEY).catch(() => undefined))
    let agyModels: readonly AgyModel[] = saved?.models ?? FALLBACK_MODELS
    let catalog = new Map<string, CatalogModel>(groupCatalog(agyModels).map((model) => [model.id, model]))
    let catalogWrites = Promise.resolve()
    let disposed = false

    function learnModels(next: readonly AgyModel[]): void {
        if (next.length === 0 || disposed) return
        const changed = JSON.stringify(next) !== JSON.stringify(agyModels)
        agyModels = next
        catalog = new Map(groupCatalog(next).map((model) => [model.id, model]))
        catalogWrites = catalogWrites.then(async () => {
            if (disposed) return
            await ctx.storage
                .set(CATALOG_KEY, { savedAt: Date.now(), models: next.map(({ id, name }) => ({ id, name })) })
                .catch((error: unknown) => log("could not save the agy model list", error))
            if (changed && !disposed) await ctx.provider.reload().catch((error: unknown) => log("could not register the agy model list", error))
        })
    }

    // The latest instructions OpenCode built for each session (from the `context` hook), for agy's system prompt.
    const instructions = new Map<string, Instructions>()

    async function resolveContext(sessionID: string, agent: string | undefined, tools: readonly string[]): Promise<SessionContext> {
        const info = (await ctx.session.get({ sessionID })) as unknown as {
            location: { directory: string }
            subpath?: string
            agent?: string
            projectID: string
            permissions?: PermissionRule[]
        }
        const directory = info.subpath ? join(info.location.directory, info.subpath) : info.location.directory
        const agentID = agent ?? info.agent
        const agentInfo = agentID
            ? await ctx.agent
                  .get({ agentID, location: { directory: info.location.directory } })
                  .then((result) => (result as unknown as { data?: { system?: string; permissions?: PermissionRule[] } }).data)
                  .catch((error: unknown) => {
                      log(`could not read agent ${agentID}`, error)
                      return undefined
                  })
            : undefined
        const worktrees = options.worktrees
            ? await ctx.worktree
                  .list({ projectID: info.projectID })
                  .then((list) => (list as unknown as { directory: string }[]).map((entry) => entry.directory))
                  .catch((error: unknown) => {
                      log("could not list the project's worktrees", error)
                      return [] as string[]
                  })
            : []
        const roots = workspaceRoots({
            directory,
            worktrees,
            rules: [...(agentInfo?.permissions ?? []), ...(info.permissions ?? [])],
            configured: options.additionalDirectories,
        })
        const known = instructions.get(sessionID)
        const role = {
            ...(agentID ? { agent: agentID } : {}),
            ...(agentInfo?.system ? { agentPrompt: agentInfo.system } : {}),
            ...(known?.project ? { instructions: known.project } : {}),
        }
        const systemAppend = buildSystemAppend(role, options.appendLimit)
        const withTools = tools.length > 0 ? buildSystemAppend({ ...role, tools, ...(known ? { toolGuidance: known.tools } : {}) }, options.appendLimit) : undefined
        return {
            cwd: roots.cwd,
            additionalDirectories: roots.additionalDirectories,
            ...(systemAppend ? { systemAppend } : {}),
            ...(withTools ? { systemAppendWithTools: withTools } : {}),
            paths: { directory: roots.cwd, internal: [roots.cwd, ...worktrees] },
        }
    }

    const logFile = options.logFile
    const trace = logFile
        ? (event: string, data: Record<string, unknown>) => {
              try {
                  appendFileSync(logFile, `${JSON.stringify({ time: new Date().toISOString(), event, ...data })}\n`)
              } catch (error) {
                  log("could not write the log file", error)
              }
          }
        : undefined

    // A message sent to a session while its agy turn runs reaches agy through a handover; see `language-model.ts`.
    const steers = new SteerWatch(overrides.steer?.confirmDelay === undefined ? {} : { confirmDelay: overrides.steer.confirmDelay })
    const running = new Map<string, RunningTurn>()
    const subscription = new AbortController()

    // An execution spans every model call of a run. When one ends while an agy turn is still carried over, no model call
    // will take the turn over any more (the user interrupted, the run failed, or the waiting message was withdrawn).
    function executionEnded(event: unknown): void {
        const { type, data, created } = (event ?? {}) as { type?: unknown; data?: { sessionID?: unknown; reason?: unknown }; created?: unknown }
        if (typeof type !== "string" || !(EXECUTION_END_EVENTS as readonly string[]).includes(type)) return
        if (typeof data?.sessionID !== "string") return
        if (type === "session.execution.interrupted") {
            // OpenCode cancels the message stream only once agy sends something more, which can take as long as agy's
            // running command. An event from before the turn began belongs to an earlier execution.
            const turn = running.get(data.sessionID)
            if (turn && typeof created === "number" && created >= turn.since) turn.interrupt()
        }
        try {
            const session = manager.get(data.sessionID)
            if (!session?.carrying) return
            if (!session.cancelCarried()) {
                // agy has ended the turn by itself. After an interrupt, a message with the rest would start the session again.
                session.releaseCarried({ deliver: type !== "session.execution.interrupted" })
                return
            }
            manager.recycle(data.sessionID)
            const why = type.slice("session.execution.".length) + (typeof data.reason === "string" ? ` (${data.reason})` : "")
            log(`the session ${why} before OpenCode continued its agy turn; the turn was cancelled`)
        } catch (error) {
            log("could not cancel the agy turn of a session whose execution ended", error)
        }
    }

    function sessionDeleted(event: unknown): void {
        const { type, data } = (event ?? {}) as { type?: unknown; data?: { sessionID?: unknown } }
        if (type !== SESSION_DELETED || typeof data?.sessionID !== "string") return
        instructions.delete(data.sessionID)
        manager.forget(data.sessionID).catch((error: unknown) => log("could not stop the agy of a deleted session", error))
    }

    const listening = (async () => {
        try {
            const events = ctx.event.subscribe({ types: [...INBOX_EVENTS, ...EXECUTION_END_EVENTS, SESSION_DELETED], signal: subscription.signal })
            for await (const event of events) {
                steers.observe(event)
                executionEnded(event)
                sessionDeleted(event)
            }
        } catch (error) {
            if (!disposed) log("could not follow the session inbox; messages sent during a turn will wait for its end", error)
            return
        } finally {
            steers.clear()
        }
        if (!disposed) log("the session inbox stream ended; messages sent during a turn will wait for its end")
    })()

    // Text agy sends while no turn runs has no OpenCode message to stream into. A synthetic message carries it into the
    // session and starts a model call, which shows the text as agy's reply without calling agy (see `language-model.ts`).
    // `queue`: a turn that has started meanwhile is not handed over for it.
    function onLateReply(sessionID: string, text: string): void {
        trace?.("late.reply", { sessionID, length: text.length })
        void (async () => {
            await ctx.session.synthetic({ sessionID, text: lateReplyMessage(text), description: "agy replied after its turn had ended", delivery: "queue" })
        })().catch((error: unknown) => log(`could not add agy's late reply to session ${sessionID}: ${text}`, error))
    }

    const toolServer = new ToolServer()
    const deps: ModelDependencies = {
        ...(trace ? { trace } : {}),
        toolServer,
        openCodeTools: options.openCodeTools,
        steers,
        running,
        ...(overrides.steer?.handoverGrace === undefined ? {} : { handoverGrace: overrides.steer.handoverGrace }),
        manager,
        launch: { command: options.agyPath, args: acpArgs(options), cwd: ctx.location.directory },
        clientVersion: CLIENT_VERSION,
        handoffLimit: options.handoffLimit,
        showTools: options.showTools,
        nativeTools: options.nativeTools,
        compactAt: options.compactAt,
        inactivityTimeout: options.inactivityTimeout,
        authMethod: options.authMethod,
        conversations: conversationsDirectory(options),
        onLateReply,
        ...(overrides.stopTimings ? { stopTimings: overrides.stopTimings } : {}),
        model: (id) => catalog.get(id),
        resolveContext,
        assert: (input) => ctx.permission.assert(input as never),
        onSessionOpened: (session: AgySession) => learnModels(modelsFromSession(session.response)),
        log,
    }
    const models = new Map<string, ReturnType<typeof createLanguageModel>>()
    const instance: Instance = {
        directory: ctx.location.directory,
        model: (id) => {
            let model = models.get(id)
            if (!model) {
                model = createLanguageModel(id, deps)
                models.set(id, model)
            }
            return model
        },
    }
    const languageModel = (id: string) => lastingModel(instance, id)
    const unregister = register(instance)

    const registrations: { dispose(): Promise<void> }[] = []
    const dispose = async () => {
        disposed = true
        unregister()
        // Before anything is awaited, so a model call that arrives meanwhile does not start agy.
        const closing = manager.closeAll()
        subscription.abort()
        await listening
        await Promise.all(registrations.map((registration) => registration.dispose().catch(() => undefined)))
        await closing
        await toolServer.close()
        await catalogWrites
    }

    try {
        registrations.push(await ctx.provider.transform((editor: ProviderEditor) => {
            editor.add({
                info: { id: PROVIDER_ID, name: PROVIDER_NAME, activation: "enabled", package: PROVIDER_PACKAGE } as never,
                models: [...catalog.values()].map(toModelInfo),
            })
        }))
        registrations.push(await ctx.aisdk.hook("sdk", (input: AISDKHooks["sdk"]) => {
            input.sdk = { languageModel }
        }, HOOK_OPTIONS))
        registrations.push(await ctx.aisdk.hook("language", (input: AISDKHooks["language"]) => {
            input.language = languageModel(input.model.id)
        }, HOOK_OPTIONS))
        registrations.push(await ctx.session.hook("context", (event: SessionHooks["context"]) => {
            instructions.set(event.sessionID, instructionsFromSystem(event.system as unknown as SystemPart[]))
        }, HOOK_OPTIONS))
        registrations.push(await ctx.session.hook("model.request", (event: SessionHooks["model.request"]) => {
            // Background generation would spend an agy turn nobody asked for: refuse it clearly.
            if (event.kind === "generate") {
                throw new Error("agy-acp serves agent turns only; background generation is not sent to agy")
            }
            event.headers[HEADERS.session] = event.sessionID
            event.headers[HEADERS.agent] = event.agent
            event.headers[HEADERS.kind] = event.kind
            if (event.model.variant) event.headers[HEADERS.variant] = event.model.variant
        }, HOOK_OPTIONS))
        registrations.push(await ctx.session.hook("title", async (event: SessionHooks["title"]) => {
            // A title costs no agy turn: it is the first line of the first user message.
            const messages = (await ctx.session.context({ sessionID: event.sessionID }).catch(() => [])) as unknown as {
                type?: string
                text?: string
            }[]
            event.result = titleFrom(messages.find((message) => message.type === "user" && message.text?.trim())?.text)
        }, HOOK_OPTIONS))
        registrations.push(await ctx.session.hook("compaction", (event: SessionHooks["compaction"]) => {
            // agy compacts its own session; OpenCode gets a transcript checkpoint without an agy turn.
            const transcript = buildTranscript(event.messages as unknown as PromptMessage[], undefined, options.handoffLimit)
            const body = transcript ? `${transcript.omitted ? "[older messages omitted]\n\n" : ""}${transcript.text}` : undefined
            event.result = { summary: body ? `${COMPACTION_NOTE}\n\n${body}` : COMPACTION_NOTE }
        }, HOOK_OPTIONS))
        registrations.push(await ctx.session.hook("retry", (event: SessionHooks["retry"]) => {
            // A retry would send the turn to agy again, after agy may already have run tools.
            event.decision = { retry: false }
        }, HOOK_OPTIONS))
    } catch (error) {
        await dispose()
        throw error
    }

    if (!saved || Date.now() - saved.savedAt > CATALOG_MAX_AGE) {
        void readModels(options.agyPath).then(learnModels, (error: unknown) => log("could not list agy's models; using the saved or built-in list", error))
    }

    return dispose
}
