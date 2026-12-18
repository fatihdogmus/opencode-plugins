# @fatihdogmus/opencode-voice-input

OpenCode plugin that adds voice prompts to OpenCode Desktop and the TUI, transcribed with the OpenAI account selected in
OpenCode. The desktop app:

- **Mic button** in the composer's toolbar. Click to record (it turns into a red stop button with a timer), click again
  to transcribe. The text is typed into the prompt at the cursor for you to review and send (nothing is sent
  automatically). Works in session composers and the new-session composer.
  - Set `"placement": "pill"` in the options to show a **Dictate** pill above the composer instead.
- **Shortcut** `⌘⌥M` (`Ctrl+Alt+M` on Windows and Linux; changeable in **Settings > Shortcuts**), also `/dictate` and
  the command palette.
- **Cancel voice dictation** discards a recording in progress.
- Recordings stop on their own after 10 minutes and are transcribed.

The desktop part needs OpenCode Desktop 2.6 or later (GUI plugin contract 1.22). Version 1.x was an Electron GUI bundle,
which OpenCode Desktop no longer loads. OpenCode Desktop's own dictation (`⇧⌘M`) is separate: it needs the Hex app and
transcribes on your computer, while this plugin uses your OpenAI account.

## Install

Add the package to your global `~/.config/opencode/opencode.json(c)`. The TUI loads the TUI part of every plugin its
server runs:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@fatihdogmus/opencode-voice-input"],
}
```

Connect an OpenAI account with `/connect` if you haven't. The TUI also needs `ffmpeg` (`brew install ffmpeg`).

Before the desktop part first runs, OpenCode Desktop asks you to enable it and shows the capabilities it asks for:
`microphone` (recording) and `server-rpc` (sending the recording to the plugin's server part). It asks again after each
update, since approval is tied to the plugin's files.

## For agents

Follow these steps when a user asks you to install this plugin.

1. **Check the OpenAI account.** `opencode auth list` must show an `OpenAI` row. If it doesn't, ask the user to run
   `/connect` in OpenCode and sign in; don't start an OAuth flow yourself.
2. **Check ffmpeg** (only needed for the TUI) with `ffmpeg -version`. If it's missing, ask before installing it
   (`brew install ffmpeg` on macOS, the distribution's `ffmpeg` package on Linux, `winget install Gyan.FFmpeg` on
   Windows).
3. **Install it globally** with OpenCode's plugin command. It installs the package and adds it to the user's global
   config. Don't add this plugin to a project config: it is meant for every session, not one project. Don't edit
   OpenCode's database or run `npm install` yourself.

   ```sh
   opencode plugin add @fatihdogmus/opencode-voice-input
   ```

   Set [options](#options) such as `language` only if the user asks; that means replacing the entry in
   `~/.config/opencode/opencode.json(c)` with the object form and keeping every other entry.
4. **Verify** that `opencode plugin list` has a row with the ID `voice-input`. Config changes reload on their own;
   don't restart OpenCode or its service. Optionally, check transcription end to end. This sends a short clip through
   the user's OpenAI account; on macOS:

   ```sh
   say -o /tmp/voice-check.aiff "hello from voice input"
   ffmpeg -loglevel error -y -i /tmp/voice-check.aiff -c:a libopus /tmp/voice-check.webm
   opencode api post /api/rpc/voice-input/transcribe \
     --data "{\"input\":{\"audio\":\"$(base64 < /tmp/voice-check.webm | tr -d '\n')\",\"mimeType\":\"audio/webm\"}}"
   ```

   The reply's `output.text` should contain the sentence, and `output.account` names the account used.
5. **Tell the user** how to use it: the mic button in the composer's toolbar (or `⌘⌥M`) in OpenCode Desktop 2.6 or
   later, which asks them to enable the plugin first, and `ctrl+x v` (or `/dictate`) in the TUI. macOS asks for
   microphone access the first time they record. A TUI that was already open may need to be reopened before the
   shortcut works.

To remove it: `opencode plugin remove @fatihdogmus/opencode-voice-input`.

## TUI

The same package has a `./tui` part (`src/tui.tsx`), which the TUI loads automatically because the plugin is in the
server's config.

- **`<leader>v`** (`ctrl+x v` by default) or `/dictate` starts recording and stops it. The prompt footer shows
  nothing while idle; it shows `● 0:07 stop` while recording and `◌ transcribing…` after. **Cancel voice dictation** and
  **Copy last dictation** are in the command palette. Rebind the key in `cli.json` under `keybinds` as
  `"voice-input.dictate"`.
- Recording uses `ffmpeg` (`brew install ffmpeg`) with the system default microphone (macOS AVFoundation, Linux
  PulseAudio). macOS asks for microphone access for your terminal app the first time.
- The TUI plugin API cannot write to the prompt, so the transcript is put on the clipboard and the TUI's own
  `prompt.paste` command inserts it at the cursor. Your previous clipboard text is restored 1.5 s later (set
  `"restoreClipboard": false` to keep the transcript on the clipboard). If the paste can't happen, **Copy last
  dictation** copies it again.
- After adding the `./tui` export to an already running shared service, run `opencode service restart` once: Bun
  caches `package.json` exports, so the running service doesn't see the new part until it restarts.
- For testing without a microphone, `OPENCODE_VOICE_INPUT_TEST_FILE=/path/to/audio opencode` records that file instead.

## How transcription works

The desktop window records 16 kHz mono WAV with the plugin API's `Audio.StartCaptureAsync` and sends it to the
plugin's server part (`src/index.ts`) through its RPC, `voice-input.transcribe` (`Server.RpcAsync`). The TUI records
with ffmpeg and calls the same RPC:

1. `ctx.integration.connection.active("openai")` returns the OpenAI account selected in OpenCode (`/connect`,
   `opencode auth switch openai <label>`).
2. `ctx.integration.connection.resolve(connection)` returns its credential. OpenCode refreshes an OAuth token that
   expires within 5 minutes and stores the rotated refresh token, so the plugin never refreshes tokens itself.
3. The audio is uploaded depending on the account's sign-in method:
   - **Codex browser / device code** (`chatgpt-browser`, `chatgpt-headless`): `POST
     https://chatgpt.com/backend-api/transcribe` with the ChatGPT access token, `ChatGPT-Account-Id`,
     `originator: Codex Desktop` and a Codex Desktop user agent, as [codex-asr](https://github.com/Wangnov/codex-asr)
     does. This is Codex Desktop's dictation endpoint; it is not a public API and can change.
   - **API key**, `OPENAI_API_KEY`, or **Sign in with ChatGPT** (token sharing): `POST
     https://api.openai.com/v1/audio/transcriptions` with model `gpt-4o-mini-transcribe` (option `model`).

The token stays in the OpenCode server; the window only sends audio and receives text.

Test it without the GUI:

```sh
opencode api post /api/rpc/voice-input/transcribe --data '{"input":{"audio":"<base64>","mimeType":"audio/webm"}}'
```

## Options

```jsonc
{
  "plugins": [
    {
      "package": "@fatihdogmus/opencode-voice-input",
      "options": {
        "language": "tr", // optional language hint
        "model": "gpt-4o-mini-transcribe", // public-API model for API-key / token-sharing accounts
        "placement": "composer", // desktop: "composer" (mic in the composer's toolbar, default) | "pill"
        "microphone": "default", // TUI: ffmpeg input device (avfoundation index/name, pulse source, or dshow name)
        "ffmpegPath": "/opt/homebrew/bin/ffmpeg", // TUI: optional
        "restoreClipboard": true, // TUI: put the previous clipboard text back after pasting
      },
    },
  ],
}
```

## Files

- `src/index.ts`: server part, the `voice-input.transcribe` RPC.
- `src/rpc.ts`: the RPC contract.
- `gui/`: desktop part, loaded by OpenCode Desktop as is (no build step). `plugin.toml` is its manifest; `init.ts` has
  the recorder, mic button, pill and commands and inserts the text; `base64.ts` encodes the recording; `locales/` has
  its messages.
- `src/tui.tsx`, `src/tui-audio.ts`: TUI part: shortcut and commands, recording status, ffmpeg recorder, clipboard
  paste.

## Develop

This package lives in the [opencode-plugins](https://github.com/fatihdogmus/opencode-plugins) monorepo. From the
repository root:

```sh
pnpm install
pnpm --filter @fatihdogmus/opencode-voice-input check   # typecheck src/, test/ and gui/, run the tests
```

To try a local checkout, point the plugin entry at `packages/voice-input` instead of the package name. The desktop part
also runs with `opencode-desktop --plugin-dir packages/voice-input/gui --plugin-hot`, which reloads it on every save; it
still needs the server part installed for transcription. The Release workflow bumps only `package.json`, so update the
`version` in `gui/plugin.toml` by hand when the desktop part changes.
