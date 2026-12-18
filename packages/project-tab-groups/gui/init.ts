import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

interface Prefs {
  autoSort: boolean
}

interface Group {
  key: string
  label: string
}

interface ProjectInfo {
  name: string
  /** The project's own folder and its sandboxes (worktrees), trimmed. */
  folders: string[]
}

const DEFAULTS: Prefs = { autoSort: true }
/** How long the strip must stay unchanged before tabs move, so a drag or a burst of opens settles first. */
const SETTLE_MS = 400
/** How long a server whose projects could not be read waits before another try. */
const RETRY_MS = 30_000

const trim = (path: string) => path.replace(/[\\/]+$/, "") || path
const basename = (path: string) => trim(path).split(/[\\/]/).pop() || path

/** Strip order with each project's tabs moved together, groups in the order of their first tab. */
function groupedOrder(tabs: readonly TabInfo[], groupOf: (tab: TabInfo) => Group | undefined) {
  const order: string[] = []
  const members = new Map<string, string[]>()

  for (const tab of tabs) {
    const id = groupOf(tab)?.key ?? `solo:${tab.id}`
    const list = members.get(id)

    if (list) list.push(tab.id)
    else {
      members.set(id, [tab.id])
      order.push(id)
    }
  }

  return order.flatMap((id) => members.get(id) ?? [])
}

export default plugin.defineWindow((ctx) => {
  const Tabs = ctx.GetService("Tabs")
  const Sessions = ctx.GetService("Sessions")
  const Server = ctx.GetService("Server")
  const Servers = ctx.GetService("Servers")
  const Store = ctx.GetService("Store")
  const Dialog = ctx.GetService("Dialog")
  const I18n = ctx.GetService("I18n")

  const store = Store.Value<Prefs>("prefs", DEFAULTS)
  const prefs = (): Prefs => ({ ...DEFAULTS, ...store.Get() })

  // Projects per server key, read from `/api/project`; a server's entry is dropped when its projects change.
  const projects = new Map<string, Map<string, ProjectInfo>>()
  const loading = new Map<string, Promise<void>>()

  const loadProjects = (server: string) => {
    const pending = loading.get(server)

    if (pending) return pending
    const load = (async () => {
      const res = await Server.RequestAsync("GET", "/api/project", undefined, { server })
      const body = res.json as unknown

      if (!res.ok) return
      const items: unknown[] = Array.isArray(body)
        ? body
        : Array.isArray((body as { data?: unknown })?.data)
          ? (body as { data: unknown[] }).data
          : Array.isArray((body as { items?: unknown })?.items)
            ? (body as { items: unknown[] }).items
            : []
      const map = new Map<string, ProjectInfo>()

      for (const item of items) {
        const p = item as { id?: unknown; name?: unknown; canonical?: unknown; worktree?: unknown; sandboxes?: unknown }
        const folder = [p.canonical, p.worktree].find((value): value is string => typeof value === "string" && !!value)

        if (typeof p.id !== "string" || !folder) continue
        const sandboxes = Array.isArray(p.sandboxes) ? p.sandboxes.filter((s): s is string => typeof s === "string") : []
        const name = typeof p.name === "string" && p.name.trim() ? p.name.trim() : basename(folder)

        map.set(p.id, { name, folders: [folder, ...sandboxes].map(trim) })
      }
      projects.set(server, map)
      schedule()
    })()
      .catch((error) => console.warn("project-tab-groups: could not read projects", server, error))
      .finally(() => {
        // A successful read stays cached until a `project.*` event clears it; a failed one is retried after a pause,
        // not on every lookup.
        if (!projects.has(server))
          task.delay(RETRY_MS / 1000, () => {
            if (loading.get(server) === load) loading.delete(server)
          })
      })

    loading.set(server, load)

    return load
  }

  const projectsOf = (server: string) => {
    const map = projects.get(server)

    if (!map) void loadProjects(server)

    return map
  }

  Server.OnEvent("project.", { server: "*" }).Connect((event) => {
    const server = event.server ?? event.serverId

    projects.delete(server)
    loading.delete(server)
    void loadProjects(server)
  })

  // Projects on other servers can share a folder name with local ones (/Users/me and a devbox's /home/me), so their
  // labels name the server too.
  const withServer = (label: string, server: string) => {
    if (server === "local") return label
    const info = Servers.List().find((item) => item.key === server)

    return `${label} · ${info?.name || server}`
  }

  const groupOf = (tab: TabInfo): Group | undefined => {
    const session = tab.sessionId ? Sessions.Get(tab.sessionId, tab.server) : null
    const directory = session?.directory || tab.directory
    const known = projectsOf(tab.server)
    let projectID = session?.projectId && session.projectId !== "global" ? session.projectId : undefined

    // Drafts, and sessions the app holds no project for yet, join the project whose folder or worktree they are in.
    if (!projectID && directory && known) {
      const folder = trim(directory)

      for (const [id, project] of known) if (project.folders.includes(folder)) projectID = id
    }

    if (projectID) {
      const project = known?.get(projectID)
      const label = project?.name ?? (directory ? basename(directory) : projectID)

      return { key: `${tab.server}\n${projectID}`, label: withServer(label, tab.server) }
    }

    if (!directory) return

    return { key: `${tab.server}\ndir:${trim(directory)}`, label: withServer(basename(directory), tab.server) }
  }

  const sort = () => {
    const tabs = Tabs.List()
    const current = tabs.map((tab) => tab.id)
    const target = groupedOrder(tabs, groupOf)

    target.forEach((id, index) => {
      if (current[index] === id) return
      // Tabs.Move counts positions from 1.
      Tabs.Move(id, index + 1)
      current.splice(current.indexOf(id), 1)
      current.splice(index, 0, id)
    })
  }

  let timer: TaskHandle | undefined

  const cancelTimer = () => {
    if (timer !== undefined) task.cancel(timer)
    timer = undefined
  }

  // Debounced: every change restarts the wait, so tabs move only once the strip has been still for SETTLE_MS. The wait
  // runs on task.delay, the host's frame-clock scheduler, rather than setTimeout: in voice-input, a setInterval timer
  // redrew only every several seconds.
  function schedule() {
    if (!prefs().autoSort) return
    cancelTimer()
    timer = task.delay(SETTLE_MS / 1000, () => {
      timer = undefined
      if (prefs().autoSort) sort()
    })
  }

  Tabs.Changed.Connect(() => schedule())
  store.Changed.Connect(() => schedule())

  // A session's project can arrive after its tab opens. Sessions.Changed fires on every streamed change, so only a
  // change of an open session's project or folder schedules a sort.
  const placed = new Map<string, string>()

  Sessions.Changed.Connect((session) => {
    const where = `${session.projectId ?? ""}\n${session.directory}`
    const key = `${session.serverId}\n${session.id}`

    if (placed.get(key) === where) return
    placed.set(key, where)
    if (Tabs.List().some((tab) => tab.sessionId === session.id && tab.server === session.serverId)) schedule()
  })

  ctx.Disposing.Connect(() => cancelTimer())
  schedule()

  const title = (tab: TabInfo) => {
    if (tab.kind === "draft") return tab.title.trim() || I18n.T("tab.draft")

    return tab.title.trim() || I18n.T("tab.untitled")
  }

  const openSwitcher = async () => {
    const tabs = Tabs.List()

    await Promise.all([...new Set(tabs.map((tab) => tab.server))].map((server) => loadProjects(server)))
    const byID = new Map(tabs.map((tab) => [tab.id, tab]))
    const ordered = groupedOrder(tabs, groupOf)
      .map((id) => byID.get(id))
      .filter((tab): tab is TabInfo => !!tab)
    const grouped = ordered.map((tab) => ({ tab, group: groupOf(tab) }))
    // Ungrouped tabs go last, under one heading: the dialog shows a heading per run of options with the same group.
    const options = [...grouped.filter((item) => item.group), ...grouped.filter((item) => !item.group)].map(
      ({ tab, group }) => ({
        value: tab.id,
        label: title(tab),
        group: group?.label ?? I18n.T("group.other"),
      }),
    )
    const picked = await Dialog.SelectAsync({
      title: I18n.T("switch.title"),
      placeholder: I18n.T("switch.placeholder"),
      options,
      value: tabs.find((tab) => tab.active)?.id,
    })

    if (picked) Tabs.Focus(picked)
  }

  ctx.AddCommand({
    id: "switch",
    title: I18n.T("command.switch"),
    group: I18n.T("command.group"),
    section: "navigation",
    run: () => {
      void openSwitcher()
    },
  })

  ctx.AddCommand({
    id: "sort",
    title: I18n.T("command.sort"),
    group: I18n.T("command.group"),
    section: "navigation",
    run: () => sort(),
  })

  ctx.AddCommand({
    id: "auto-sort",
    title: I18n.T("command.autoSort"),
    group: I18n.T("command.group"),
    section: "navigation",
    run: () => store.Set({ ...prefs(), autoSort: !prefs().autoSort }),
  })

  ctx.AddSettingsPage({
    id: "settings",
    title: I18n.T("title"),
    entries: [
      { id: "auto-sort", title: I18n.T("settings.autoSort"), description: I18n.T("settings.autoSort.description") },
    ],
    render: (view) => {
      const current = prefs()

      return view.Memo("settings", `${store.Version()}:${I18n.Locale().id}`, () =>
        ui.settingsList({ key: "project-tab-groups" }, [
          ui.settingsRow(
            {
              id: "auto-sort",
              title: I18n.T("settings.autoSort"),
              description: I18n.T("settings.autoSort.description"),
            },
            ui.switch({
              key: "auto-sort-switch",
              label: I18n.T("settings.autoSort"),
              checked: current.autoSort,
              onChange: (event) => store.Set({ ...current, autoSort: event.checked === true }),
            }),
          ),
        ]),
      )
    },
  })
})
