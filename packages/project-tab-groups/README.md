# @fatihdogmus/opencode-project-tab-groups

OpenCode Desktop plugin that groups the tab strip by project.

- **Auto-grouping:** keeps each project's tabs next to each other with the plugin API's `Tabs.Move`. Groups keep the
  order of their first tab, so dragging a group's first tab moves the whole group, and a tab dragged out of its group
  snaps back. It works with top and side tabs.
- **Grouped switcher:** the **Switch tab by project…** command opens a searchable list of open tabs under project
  headings. Bind a key in **Settings > Shortcuts**.
- **Settings > Project tab groups** turns auto-grouping on or off. The **Toggle automatic tab grouping by project** and
  **Group tabs by project now** commands do the same from the command palette.

Sessions are grouped by their server project (worktrees join their main repo). New-session drafts join the project
whose folder or worktree they are in. Anything else is grouped by directory. Projects on another server have the
server's name in their label.

Requires OpenCode Desktop 2.6 or later (GUI plugin contract 1.22). Version 1.x was an Electron GUI bundle, which
OpenCode Desktop no longer loads.

### What OpenCode Desktop already does

- **Colors:** every tab shows its project's avatar in the project's color, so tabs of one project already share a
  color. GUI plugins can't style tabs any further (no CSS, no slot inside the tab strip), so the colored bars and
  dividers of 1.x are gone.
- **Project headers in side tabs:** OpenCode Desktop 2.6.4 and later can group the side tabs under project headers
  itself: **Settings > Preferences > Navigation > Sidebar**, then **List options > Sort: Manual > Group by: Project**.
  Its headers fold and can be dragged. The project labels on top tabs of 1.x can't be drawn by a plugin anymore.

## Install

Add the package to your global `~/.config/opencode/opencode.json(c)`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@fatihdogmus/opencode-project-tab-groups"],
}
```

OpenCode installs the package itself; no separate `npm install` is needed. Before the plugin first runs, OpenCode
Desktop asks you to enable it (again after each update, since approval is tied to the plugin's files). The plugin has no
effect in the TUI.

## For agents

Follow these steps when a user asks you to install this plugin.

1. **Install it globally** with OpenCode's plugin command. It installs the package and adds it to the user's global
   config. Don't add this plugin to a project config: it changes the whole desktop window, not one project. Don't edit
   OpenCode's database or run `npm install` yourself.

   ```sh
   opencode plugin add @fatihdogmus/opencode-project-tab-groups
   ```

2. **Verify** that `opencode plugin list` has a row with the ID `project-tab-groups`. Config changes reload on their
   own; don't restart OpenCode or its service.
3. **Tell the user** that OpenCode Desktop (2.6 or later) asks them to enable the plugin the first time it loads, that
   it then keeps tabs grouped by project, that **Settings > Project tab groups** turns that on or off, and that they can
   bind a key to **Switch tab by project…** in **Settings > Shortcuts**. It only affects the desktop app, not the TUI.

To remove it: `opencode plugin remove @fatihdogmus/opencode-project-tab-groups`.

## Develop

This package lives in the [opencode-plugins](https://github.com/fatihdogmus/opencode-plugins) monorepo. The GUI part is
the `gui/` folder: `plugin.toml`, `init.ts` and `locales/`. OpenCode Desktop loads it as is, so there is no build step.
From the repository root:

```sh
pnpm install
pnpm --filter @fatihdogmus/opencode-project-tab-groups check   # typecheck src/ and gui/
```

To try a local checkout, run `opencode-desktop --plugin-dir packages/project-tab-groups/gui --plugin-hot`. It loads the
folder for one launch and reloads it on every save. Or point the global plugin entry at `packages/project-tab-groups`.

`src/index.ts` is a server part that only declares the plugin ID, `project-tab-groups`. A GUI-only plugin takes the npm
package name as its ID instead. `gui/plugin.toml` uses the same ID, which prefixes the command IDs users bind keys to.
The Release workflow bumps only `package.json`, so update the `version` in `gui/plugin.toml` by hand when the GUI
changes.

## License

[MIT](LICENSE) © Muhammed Fatih Doğmuş.
