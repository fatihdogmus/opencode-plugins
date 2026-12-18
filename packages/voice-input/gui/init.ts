import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { base64 } from "./base64"

type Phase =
  | { kind: "idle" }
  | { kind: "starting"; attempt: number }
  | { kind: "recording"; since: number; capture: AudioCaptureHandle }
  | { kind: "transcribing" }

interface RpcFailure {
  type?: unknown
  message?: unknown
  data?: { message?: unknown }
}

/**
 * The mic glyph, from icons/mic.svg. Desktop has no built-in microphone icon (an unknown name draws a folder); the
 * drawing is the one Desktop's own dictation uses (`outline-mic`).
 */
const MIC = "voice-input:mic"
/** The longest recording, in seconds; the host stops the capture there. 16 kHz mono WAV is about 19 MB at 10 minutes. */
const MAX_SECONDS = 600
const SAMPLE_RATE = 16_000
/** The timer ticks this long after each whole second, so the redraw never lands just before it and shows the old one. */
const TICK_SLACK_MS = 20
/** A WAV file with no samples is its 44-byte header. */
const WAV_HEADER_BYTES = 44
/** Seconds to wait for the transcription (Server.RpcAsync clamps it to 300). */
const TRANSCRIBE_TIMEOUT = 300
// OpenCode starts an idle location's plugins on demand. The first call after a while can reach the location before the
// server part has registered its RPC there, which fails with rpc.unavailable for roughly the first second or two.
const RETRY_DELAYS_MS = [250, 500, 1000, 2000, 2000, 2000]

const failureOf = (res: ServerResponse): RpcFailure | undefined =>
  res.json && typeof res.json === "object" ? (res.json as RpcFailure) : undefined

export default plugin.defineWindow((ctx) => {
  const Audio = ctx.GetService("Audio")
  const Server = ctx.GetService("Server")
  const Composer = ctx.GetService("Composer")
  const System = ctx.GetService("System")
  const Toast = ctx.GetService("Toast")
  const I18n = ctx.GetService("I18n")

  const placement = ctx.options.placement === "pill" ? "pill" : "composer"
  const language = typeof ctx.options.language === "string" ? ctx.options.language : ""

  const changed = ctx.CreateSignal()
  let phase: Phase = { kind: "idle" }
  let attempts = 0
  let ticker: TaskHandle | undefined

  const set = (next: Phase) => {
    phase = next
    changed.Fire()
  }

  const stopTicker = () => {
    if (ticker !== undefined) task.cancel(ticker)
    ticker = undefined
  }

  // Redraws the timer as each second of the recording passes. With a 500 ms setInterval the timer moved only every
  // several seconds; task.delay runs on the host's frame clock, as the built-in plugins' timers do.
  const tick = () => {
    if (phase.kind !== "recording") return
    const ms = 1000 - ((Date.now() - phase.since) % 1000) + TICK_SLACK_MS

    ticker = task.delay(ms / 1000, () => {
      ticker = undefined
      if (phase.kind !== "recording") return
      // The host ends the capture at MAX_SECONDS: transcribe what it recorded.
      if (!phase.capture.Recording()) {
        void stop()
        return
      }
      changed.Fire()
      tick()
    })
  }

  const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

  const fail = (error: unknown) => {
    stopTicker()
    if (phase.kind === "recording") phase.capture.Cancel()
    set({ kind: "idle" })
    Toast.Error(I18n.T("error.title"), message(error))
  }

  const insert = (text: string) => {
    if (!text) {
      Toast.Info(I18n.T("nospeech"))
      return
    }
    if (!Composer.Active()) {
      System.CopyText(text)
      Toast.Info(I18n.T("copied"))
      return
    }
    const current = Composer.Text()

    Composer.InsertText(current && !/\s$/.test(current) ? ` ${text}` : text)
    Composer.Focus()
  }

  const transcribe = async (audio: string) => {
    const directory = Composer.Active() ? Composer.Directory() : ""
    const call = () =>
      Server.RpcAsync<{ output?: { text?: unknown } }>(
        "voice-input",
        "transcribe",
        { audio, mimeType: "audio/wav", ...(language ? { language } : {}) },
        { timeout: TRANSCRIBE_TIMEOUT, ...(directory ? { directory } : {}) },
      )
    let res = await call()

    for (const delay of RETRY_DELAYS_MS) {
      if (failureOf(res)?.type !== "rpc.unavailable") break
      await task.wait(delay / 1000)
      res = await call()
    }

    if (res.ok) {
      const text = res.json?.output?.text

      if (typeof text !== "string") throw new Error("The transcription response had no text")

      return text
    }
    const failure = failureOf(res)

    if (failure?.type === "rpc.unavailable") throw new Error(I18n.T("error.starting"))
    // Plugin RPC errors carry the user-facing reason in data.message.
    if (typeof failure?.data?.message === "string") throw new Error(failure.data.message)
    if (typeof failure?.message === "string") throw new Error(failure.message)
    throw new Error(res.error || `HTTP ${res.status}`)
  }

  const stop = async () => {
    if (phase.kind !== "recording") return
    const { capture } = phase

    stopTicker()
    set({ kind: "transcribing" })
    try {
      const wav = await capture.StopAsync()

      if (!wav || wav.length <= WAV_HEADER_BYTES) throw new Error(I18n.T("nospeech"))
      const text = await transcribe(base64(wav))

      set({ kind: "idle" })
      insert(text.trim())
    } catch (error) {
      fail(error)
    }
  }

  // A function, not an inline check: `phase` changes while start() awaits, which TypeScript's narrowing can't see.
  const stillStarting = (attempt: number) => phase.kind === "starting" && phase.attempt === attempt

  const start = async () => {
    if (phase.kind !== "idle") return
    const attempt = ++attempts

    set({ kind: "starting", attempt })
    try {
      const capture = await Audio.StartCaptureAsync({
        format: "wav",
        sampleRate: SAMPLE_RATE,
        channels: 1,
        maxSeconds: MAX_SECONDS,
      })

      // Cancelled (or the plugin reloaded) while the microphone was opening.
      if (!stillStarting(attempt)) {
        capture?.Cancel()
        return
      }
      if (!capture) throw new Error(I18n.T("error.microphone"))
      set({ kind: "recording", since: Date.now(), capture })
      tick()
    } catch (error) {
      if (stillStarting(attempt)) fail(error)
    }
  }

  const cancel = () => {
    if (phase.kind === "recording") phase.capture.Cancel()
    else if (phase.kind !== "starting") return
    stopTicker()
    set({ kind: "idle" })
  }

  const toggle = () => {
    if (phase.kind === "idle") void start()
    else if (phase.kind === "recording") void stop()
  }

  const elapsed = (since: number) => {
    const seconds = Math.max(0, Math.floor((Date.now() - since) / 1000))

    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
  }

  if (placement === "composer") {
    ctx.AddSlot({
      id: "mic",
      at: "composer.toolbar",
      render: (view) => {
        const current = phase
        const time = current.kind === "recording" ? elapsed(current.since) : ""

        return view.Memo("mic", `${current.kind}:${time}:${I18n.Locale().id}:${changed.Version()}`, () => {
          const recording = current.kind === "recording"
          const busy = current.kind === "starting" || current.kind === "transcribing"
          const label = recording
            ? I18n.T("button.recording")
            : current.kind === "idle"
              ? I18n.T("button.idle")
              : I18n.T("button.busy")
          const button = ui.iconButton({
            key: "voice-input-mic",
            icon: recording ? "stop" : busy ? "waveform" : MIC,
            label,
            help: label,
            variant: "ghost",
            size: "small",
            disabled: busy,
            ...(recording ? { color: "status-danger" as const } : {}),
            onPress: view.Handler(() => toggle()),
          })

          if (!recording) return button

          return ui.row({ key: "voice-input", gap: 4, align: "center" }, [
            ui.text(time, { key: "voice-input-time", size: 12, color: "status-danger" }),
            button,
          ])
        })
      },
    })
  } else {
    ctx.AddComposerPill({
      id: "mic",
      show: () => {
        changed.Version()
        const current = phase

        switch (current.kind) {
          case "idle":
            return { label: I18n.T("pill.idle"), title: I18n.T("pill.idle.title"), icon: MIC }
          case "starting":
            return { label: I18n.T("pill.starting"), icon: MIC }
          case "recording":
            return {
              label: I18n.T("pill.recording", { time: elapsed(current.since) }),
              title: I18n.T("pill.recording.title"),
              icon: "stop",
              tone: "danger",
            }
          case "transcribing":
            return { label: I18n.T("pill.transcribing"), icon: "outline-wave-audio", tone: "warning" }
        }
      },
      run: () => toggle(),
    })
  }

  ctx.AddCommand({
    id: "toggle",
    title: I18n.T("command.toggle"),
    group: I18n.T("group"),
    keywords: "voice mic microphone dictate speech record transcribe",
    section: "prompt",
    bind: "mod+alt+m",
    editable: true,
    slash: { name: "dictate" },
    run: () => toggle(),
  })

  ctx.AddCommand({
    id: "cancel",
    title: I18n.T("command.cancel"),
    group: I18n.T("group"),
    section: "prompt",
    enabled: () => {
      changed.Version()

      return phase.kind === "recording" || phase.kind === "starting"
    },
    run: () => cancel(),
  })

  ctx.Disposing.Connect(() => {
    stopTicker()
    if (phase.kind === "recording") phase.capture.Cancel()
    phase = { kind: "idle" }
  })
})
