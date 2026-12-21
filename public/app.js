const app = document.getElementById("app")
const dialog = document.getElementById("dialog")
const toast = document.getElementById("toast")

let state = null
let view = { project: null, thread: null }
let showResolved = false
let source = null
/** OpenCode pages that are loaded, by conversation, most recently used last. */
const frames = new Map()
const KEEP_FRAMES = matchMedia("(max-width: 800px)").matches ? 1 : 4

const ORDER = ["waiting", "failed", "review", "working", "queued", "stopped"]
const LABEL = { waiting: "Needs approval", review: "Reported", failed: "Failed", working: "Working", queued: "Queued", stopped: "Stopped", resolved: "Resolved" }

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value)
    else if (key === "class") node.className = value
    else if (key in node && key !== "list") node[key] = value
    else node.setAttribute(key, value === true ? "" : value)
  }
  node.append(...children.flat().filter((c) => c != null && c !== false))
  return node
}

function notify(text) {
  toast.textContent = text
  toast.className = "show"
  clearTimeout(notify.timer)
  notify.timer = setTimeout(() => (toast.className = ""), 6000)
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await res.json().catch(() => ({}))
  if (res.status === 401 && path !== "/api/login") {
    source?.close()
    renderLogin()
    throw new Error("Signed out")
  }
  if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`)
  return data
}

const attempt = async (work) => {
  try {
    return await work()
  } catch (error) {
    if (error.message !== "Signed out") notify(error.message)
  }
}

const project = () => state?.projects.find((p) => p.id === view.project)
const thread = () => state?.threads.find((t) => t.id === view.thread)
const threadsOf = (id) => state.threads.filter((t) => t.projectID === id)
const machineName = (id) => state.machines.find((m) => m.id === id)?.name ?? "Removed machine"

// --- navigation ---

function readHash() {
  const [projectID, threadID] = location.hash.slice(1).split("/")
  view = { project: projectID || null, thread: threadID || null }
}
const go = (projectID, threadID) => (location.hash = threadID ? `${projectID}/${threadID}` : (projectID ?? ""))

window.addEventListener("hashchange", () => {
  readHash()
  app.classList.remove("menu")
  render()
})

// --- data ---

function connect() {
  source?.close()
  source = new EventSource("/api/events")
  source.addEventListener("state", (event) => {
    const first = !state
    state = JSON.parse(event.data)
    if (first) loadUsage()
    if (!view.project && state.projects.length) return go(state.projects[0].id)
    render()
  })
  source.onerror = () => {
    // EventSource hides the reason, so check whether the sign-in expired.
    if (source.readyState === EventSource.CLOSED) api("GET", "/api/state").then(() => setTimeout(connect, 2000), () => {})
  }
}

// --- login ---

function renderLogin() {
  state = null
  frames.clear()
  const password = h("input", { type: "password", autocomplete: "current-password", required: true, id: "password" })
  const error = h("p", { class: "error", role: "alert" })
  app.className = "login"
  app.replaceChildren(
    h(
      "form",
      {
        onsubmit: async (event) => {
          event.preventDefault()
          try {
            await api("POST", "/api/login", { password: password.value })
            connect()
          } catch (e) {
            error.textContent = e.message
          }
        },
      },
      h("h1", {}, "Switchyard"),
      h("label", { htmlFor: "password" }, "Password"),
      password,
      error,
      h("button", { class: "primary" }, "Sign in"),
    ),
  )
  password.focus()
}

// --- main layout ---

function render() {
  if (!state) return
  if (!app.classList.contains("shell")) {
    app.className = "shell"
    app.replaceChildren(
      h("nav", { id: "side", "aria-label": "Projects and threads" }),
      h("section", { id: "main" }, h("header", { id: "head" }), h("div", { id: "approvals" }), h("div", { id: "stage" })),
      h("div", { id: "shade", onclick: () => app.classList.remove("menu") }),
    )
  }
  renderSide()
  renderHead()
  renderApprovals()
  renderStage()
}

const threadRow = (t) =>
  h(
    "button",
    {
      class: `row thread ${t.status}`,
      "aria-current": t.id === view.thread ? "page" : null,
      title: `${LABEL[t.status]} on ${machineName(t.machineID)}`,
      onclick: () => go(t.projectID, t.id),
    },
    h("span", { class: "dot", "aria-hidden": "true" }),
    h("span", { class: "grow" }, t.title),
    h("small", {}, LABEL[t.status]),
  )

function threadList(p) {
  const mine = threadsOf(p.id).toSorted((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || b.updated - a.updated)
  const resolved = mine.filter((t) => t.status === "resolved")
  // The open thread stays visible, whatever its state.
  const shown = (t) => t.status !== "resolved" || showResolved || t.id === view.thread
  return h(
    "div",
    { class: "threads" },
    mine.filter(shown).map(threadRow),
    resolved.length > 0 &&
      h("button", { class: "quiet", "aria-expanded": String(showResolved), onclick: () => ((showResolved = !showResolved), renderSide()) }, `${showResolved ? "Hide" : "Show"} ${resolved.length} resolved`),
    h("button", { class: "quiet", onclick: () => threadDialog(p) }, "New thread"),
  )
}

function renderSide() {
  const side = document.getElementById("side")
  const scroll = side.querySelector(".list")?.scrollTop ?? 0
  const list = h(
    "div",
    { class: "list" },
    state.projects.map((p) => {
      const waiting = threadsOf(p.id).filter((t) => t.status === "waiting").length
      const open = p.id === view.project
      return h(
        "section",
        {},
        h(
          "button",
          { class: `row project${p.busy ? " working" : ""}`, "aria-current": open && !view.thread ? "page" : null, onclick: () => go(p.id) },
          h("span", { class: "grow" }, p.name),
          waiting > 0 && h("span", { class: "badge", title: "Waiting on you" }, String(waiting)),
        ),
        open && threadList(p),
      )
    }),
  )
  side.replaceChildren(
    h("h1", {}, "Switchyard"),
    h("button", { onclick: () => projectDialog() }, "New project"),
    list,
    usageNode(),
    h(
      "div",
      { class: "foot" },
      h("button", { class: "row", "aria-current": view.project === "opencode" ? "page" : null, onclick: () => go("opencode") }, "OpenCode"),
      h("button", { class: "row", onclick: machinesDialog }, "Machines"),
      h("button", { class: "row", onclick: () => attempt(() => api("POST", "/api/logout")).then(() => location.reload()) }, "Sign out"),
    ),
  )
  list.scrollTop = scroll
}

// --- plan usage ---

let usage = null
const METERS = [["rolling", "5 hours"], ["weekly", "Week"], ["monthly", "Month"]]

async function loadUsage() {
  if (!state || document.hidden) return
  // Not being signed in to a plan, or being offline, only means there is nothing to show.
  usage = (await api("GET", "/api/usage").catch(() => null))?.go ?? null
  document.getElementById("usage")?.replaceWith(usageNode())
}
setInterval(loadUsage, 60_000)
document.addEventListener("visibilitychange", loadUsage)

const until = (time) => {
  const minutes = Math.max(1, Math.round((time - Date.now()) / 60_000))
  if (minutes < 60) return `${minutes} min`
  const hours = Math.round(minutes / 60)
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} days`
}

function usageNode() {
  return h(
    "div",
    { id: "usage" },
    usage && h("h3", {}, "OpenCode Go usage"),
    usage &&
      METERS.map(([key, label]) => {
        const { percent, limited, resetsAt } = usage[key]
        const used = Math.round(percent)
        return h(
          "label",
          { class: limited || used >= 90 ? "high" : "", title: `Resets in ${until(resetsAt)}` },
          h("span", {}, label),
          h("progress", { max: 100, value: used }),
          h("span", {}, `${used}%`),
          h("small", {}, limited ? `Limit reached. Resets in ${until(resetsAt)}` : `Resets in ${until(resetsAt)}`),
        )
      }),
  )
}

let speak = { key: null, button: null }
function renderHead() {
  const p = project()
  const t = thread()
  const busy = t ? ["working", "waiting", "queued"].includes(t.status) : p?.busy
  const base = t ? `/api/threads/${t.id}` : `/api/projects/${p?.id}`
  const key = p && `${p.id}/${t?.id ?? ""}`
  // Kept across updates so that a recording is not cut off.
  if (speak.key !== key) speak = { key, button: key && voiceButton(`${base}/messages`) }
  const about = t
    ? [LABEL[t.status], machineName(t.machineID), t.branch].filter(Boolean).join(", ")
    : p
      ? (p.error ?? (p.busy ? "Coordinator is working" : "Coordinator"))
      : view.project === "opencode" && "Sessions started here run outside your projects, without the safety check"
  const head = document.getElementById("head")
  const parts = [
    h("button", { class: "menu-button", "aria-label": "Projects and threads", onclick: () => app.classList.toggle("menu") }, "Menu"),
    h("div", { class: "title" }, h("h2", {}, t?.title ?? p?.name ?? (view.project === "opencode" ? "OpenCode" : "Switchyard")), about && h("p", { class: p?.error && !t ? "error" : "" }, about)),
    speak.button,
    busy && h("button", { onclick: () => attempt(() => api("POST", `${base}/stop`)) }, "Stop"),
    t && ["review", "failed", "stopped"].includes(t.status) && h("button", { onclick: () => attempt(() => api("POST", `${base}/resolve`)) }, "Resolve"),
    p && !t && h("button", { onclick: () => contextDialog(p) }, "Project"),
  ].filter(Boolean)
  // Moving the voice button would drop its focus, so only what is around it is replaced.
  if (speak.button?.parentElement === head) {
    while (head.firstChild !== speak.button) head.firstChild.remove()
    while (speak.button.nextSibling) speak.button.nextSibling.remove()
    const at = parts.indexOf(speak.button)
    speak.button.before(...parts.slice(0, at))
    speak.button.after(...parts.slice(at + 1))
  } else head.replaceChildren(...parts)
}

/** OpenCode's interface shows the request and its buttons. This adds what only Switchyard knows. */
function renderApprovals() {
  const requests = state.permissions.filter((r) => r.threadID === view.thread && r.reason)
  document.getElementById("approvals").replaceChildren(
    ...requests.map((r) =>
      h(
        "div",
        { class: "approval", role: "status" },
        h("strong", {}, `The safety check stopped this. ${r.reason}.`),
        r.command && h("pre", {}, r.command),
        h("p", { class: "hint" }, "Answer below. In auto mode, \"Allow always\" allows it once."),
      ),
    ),
  )
}

/** The conversation itself is OpenCode's own interface, opened on the right session. */
/**
 * OpenCode draws its first frames at a lower resolution, which looks blurry on sharp screens.
 * Keep its page covered until it draws at the screen's own resolution. Never wait long for that:
 * it may stay lower on a slow computer.
 */
function showWhenSharp(frame) {
  frame.classList.add("opening")
  const started = Date.now()
  let drawn = 0
  const timer = setInterval(() => {
    let widest = 0
    try {
      const page = frame.contentDocument
      const loading = page.getElementById("shell-skeleton")
      // Canvases exist, at a default size, before anything is drawn on them.
      if (page.URL !== "about:blank" && !(loading && !loading.hidden))
        for (const canvas of page.querySelectorAll("canvas")) widest = Math.max(widest, canvas.width)
    } catch {
      // Not readable: the limit below shows it.
    }
    if (widest) drawn ||= Date.now()
    const sharp = widest && frame.clientWidth && widest >= frame.clientWidth * devicePixelRatio * 0.97
    if (frame.isConnected && !sharp && !(drawn && Date.now() - drawn > 2000) && Date.now() - started < 15000) return
    clearInterval(timer)
    frame.classList.remove("opening")
  }, 30)
}

function renderStage() {
  const stage = document.getElementById("stage")
  const p = project()
  const t = thread()
  const wanted =
    view.project === "opencode"
      ? { key: "opencode", src: "/opencode/local/" }
      : t?.sessionID
        ? { key: t.sessionID, src: `/opencode/${t.machineID}/?sidebar-closed=1&session=${t.sessionID}` }
        : p && !view.thread && { key: p.sessionID, src: `/opencode/local/?sidebar-closed=1&session=${p.sessionID}` }
  const online = state.machines.find((m) => m.id === (t?.machineID ?? "local"))?.online
  // A page that is already loaded reconnects by itself.
  const ready = wanted && (online || frames.has(wanted.key))

  if (ready) {
    let frame = frames.get(wanted.key)
    // The user may have gone somewhere else inside that page.
    const there = frame?.contentWindow?.location?.search
    if (frame && wanted.key !== "opencode" && shownKey !== wanted.key && there && new URLSearchParams(there).get("session") !== wanted.key) {
      frame.remove()
      frame = null
    }
    if (!frame) {
      frame = h("iframe", { title: "Conversation", allow: "microphone; clipboard-read; clipboard-write; fullscreen", src: wanted.src })
      stage.append(frame)
      showWhenSharp(frame)
    }
    frames.delete(wanted.key)
    frames.set(wanted.key, frame)
    for (const [key, old] of frames)
      if (frames.size > KEEP_FRAMES) {
        old.remove()
        frames.delete(key)
      }
  }
  shownKey = ready ? wanted.key : null
  for (const [key, frame] of frames) frame.hidden = key !== shownKey

  stage.querySelector(".empty")?.remove()
  if (ready) return
  stage.append(
    h(
      "div",
      { class: "empty" },
      wanted
        ? [h("h2", {}, "Connecting"), h("p", {}, `Waiting for OpenCode on ${machineName(t?.machineID ?? "local")}.`)]
        : t
          ? [h("h2", {}, t.status === "queued" ? "Waiting to start" : t.status === "failed" ? "This thread could not start" : "Starting"), h("p", {}, t.report ?? "Its own copy of the project is being made.")]
          : view.thread || (view.project && !p)
            ? [h("h2", {}, "Not found"), h("p", {}, "It may have been removed.")]
            : [
                h("h2", {}, "Start a project"),
                h("p", {}, "Give it a name, then tell the coordinator what you want done. It splits the work into threads and reports back."),
                h("button", { class: "primary", onclick: () => projectDialog() }, "New project"),
              ],
    ),
  )
}
let shownKey = null

// --- voice ---

const MAX_RECORDING = 180

/** 16 kHz mono WAV, which the transcription model accepts whatever format the browser records in. */
async function toWav(blob) {
  const context = new AudioContext()
  const decoded = await context.decodeAudioData(await blob.arrayBuffer()).finally(() => context.close())
  const offline = new OfflineAudioContext(1, Math.max(1, Math.ceil(decoded.duration * 16000)), 16000)
  const source = offline.createBufferSource()
  source.buffer = decoded
  source.connect(offline.destination)
  source.start()
  const samples = (await offline.startRendering()).getChannelData(0)
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2))
  const ascii = (at, text) => [...text].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)))
  ascii(0, "RIFF")
  view.setUint32(4, 36 + samples.length * 2, true)
  ascii(8, "WAVEfmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, 16000, true)
  view.setUint32(28, 32000, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  ascii(36, "data")
  view.setUint32(40, samples.length * 2, true)
  samples.forEach((s, i) => view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 32767, true))
  return new Blob([view], { type: "audio/wav" })
}

const toBase64 = (blob) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result.split(",")[1])
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })

/** Click to record, click again to turn the speech into text, which can be edited before it is sent to `path`. */
function voiceButton(path) {
  let recorder = null
  let timer
  const label = (text, name) => {
    button.textContent = text
    button.setAttribute("aria-label", name)
  }
  const start = async () => {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("The microphone needs an https address, or localhost")
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true }).catch((e) => {
      throw new Error(e.name === "NotAllowedError" ? "Allow the microphone in your browser to use voice input" : "No microphone was found")
    })
    const chunks = []
    recorder = new MediaRecorder(stream)
    recorder.ondataavailable = (event) => chunks.push(event.data)
    recorder.onstop = async () => {
      clearInterval(timer)
      stream.getTracks().forEach((track) => track.stop())
      const recorded = new Blob(chunks, { type: recorder.mimeType })
      recorder = null
      button.classList.remove("recording")
      button.disabled = true
      label("Transcribing", "Transcribing")
      await attempt(async () => {
        const { text } = await api("POST", "/api/voice", { audio: await toBase64(await toWav(recorded)) })
        if (!text) throw new Error("No speech was heard")
        openDialog("Send message", [field("Message", h("textarea", { name: "text", rows: 6, required: true, value: text }))], "Send", (values) =>
          api("POST", path, values),
        )
      })
      button.disabled = false
      label("Speak", "Start voice input")
    }
    recorder.start()
    button.classList.add("recording")
    const began = Date.now()
    const tick = () => {
      const seconds = Math.floor((Date.now() - began) / 1000)
      label(`Done ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`, "Finish voice input")
      // Leaving the conversation also ends the recording.
      if (seconds >= MAX_RECORDING || !button.isConnected) recorder?.stop()
    }
    tick()
    timer = setInterval(tick, 500)
  }
  const button = h("button", { type: "button", class: "mic", onclick: () => (recorder ? recorder.stop() : attempt(start)) })
  label("Speak", "Start voice input")
  return button
}

// --- dialogs ---

const field = (label, control, hint) => h("label", { class: "field" }, h("span", {}, label), control, hint && h("small", {}, hint))

function openDialog(title, fields, action, submit) {
  const error = h("p", { class: "error", role: "alert" })
  const button = h("button", { class: "primary" }, action)
  dialog.replaceChildren(
    h(
      "form",
      {
        onsubmit: async (event) => {
          event.preventDefault()
          button.disabled = true
          error.textContent = ""
          try {
            await submit(Object.fromEntries(new FormData(event.target)))
            dialog.close()
          } catch (e) {
            error.textContent = e.message
          }
          button.disabled = false
        },
      },
      h("h2", {}, title),
      fields,
      error,
      h("div", { class: "actions" }, h("button", { type: "button", onclick: () => dialog.close() }, "Cancel"), button),
    ),
  )
  if (!dialog.open) dialog.showModal()
}

const machineSelect = (selected) =>
  h("select", { name: "machineID" }, state.machines.map((m) => h("option", { value: m.id, selected: m.id === selected }, m.name)))

function modelInput(name, value) {
  return h("input", { name, value, list: "models", spellcheck: false })
}

async function loadModels(list) {
  const models = await api("GET", "/api/machines/local/models").catch(() => [])
  models.sort((a, b) => b.id.startsWith("opencode-go/") - a.id.startsWith("opencode-go/") || a.id.localeCompare(b.id))
  list.replaceChildren(...models.map((m) => h("option", { value: m.id }, m.name)))
}

/** A menu of folders to choose from, so nobody has to know a path. */
function folderField() {
  const select = h("select", { name: "folder" })
  const input = h("input", { name: "directory", placeholder: "/home/you/code/app", spellcheck: false, "aria-label": "Folder path" })
  const hint = h("small", {})
  const other = h("div", {}, input)
  let create = null
  const update = () => {
    other.hidden = select.value !== "other"
    input.required = !other.hidden
    hint.textContent = select.value === "new" ? `Made for you in ${create}` : "Each thread works in its own copy when this is a git repository."
  }
  select.onchange = update
  const load = async (machineID) => {
    select.replaceChildren(h("option", { value: "" }, "Loading folders"))
    const found = await attempt(() => api("GET", `/api/machines/${machineID}/folders`))
    create = found?.create
    select.replaceChildren(
      ...[
        create && h("option", { value: "new" }, "New folder"),
        found?.folders.length > 0 && h("optgroup", { label: "Existing projects" }, found.folders.map((f) => h("option", { value: `path:${f}` }, f))),
        h("option", { value: "other" }, "Another folder"),
      ].filter(Boolean),
    )
    update()
  }
  return { load, node: h("div", { class: "field" }, field("Folder", select), other, hint) }
}

function projectDialog(p) {
  const d = p ?? state.defaults
  const models = h("datalist", { id: "models" })
  const folder = !p && folderField()
  const machine = !p && state.machines.length > 1 && machineSelect("local")
  if (machine) machine.onchange = () => folder.load(machine.value)
  openDialog(
    p ? "Edit project" : "New project",
    [
      field("Name", h("input", { name: "name", required: true, maxLength: 120, value: p?.name ?? "" })),
      machine && field("Machine", machine),
      folder && folder.node,
      h(
        "details",
        { class: "more", open: Boolean(p) },
        h("summary", {}, "More options"),
        field("Instructions", h("textarea", { name: "instructions", rows: 4, maxLength: 16000, value: p?.instructions ?? "" }), "Given to the coordinator and every new thread."),
        field("Coordinator model", modelInput("coordinatorModel", d.coordinatorModel)),
        field("Thread model", modelInput("threadModel", d.threadModel)),
        field(
          "Commands",
          h(
            "select",
            { name: "approval" },
            h("option", { value: "auto", selected: d.approval === "auto" }, "Auto: check them for me"),
            h("option", { value: "ask", selected: d.approval === "ask" }, "Ask me first"),
          ),
          "In auto mode a safety check lets ordinary commands run and asks you about risky ones. It can make mistakes.",
        ),
      ),
      models,
    ],
    p ? "Save" : "Create project",
    async ({ folder: choice, ...values }) => {
      if (p) return api("PATCH", `/api/projects/${p.id}`, values)
      if (!choice) throw new Error("The folders are still loading")
      if (choice === "new") delete values.directory
      else if (choice !== "other") values.directory = choice.slice(5)
      const { id } = await api("POST", "/api/projects", values)
      go(id)
    },
  )
  folder && folder.load("local")
  loadModels(models)
}

function threadDialog(p) {
  openDialog(
    "New thread",
    [
      field("Title", h("input", { name: "title", required: true, maxLength: 120 })),
      field("Task", h("textarea", { name: "brief", rows: 6, required: true }), "The thread does not see the coordinator's conversation."),
    ],
    "Start thread",
    async (values) => {
      const { id } = await api("POST", `/api/projects/${p.id}/threads`, values)
      go(p.id, id)
    },
  )
}

function machineDialog() {
  openDialog(
    "Add machine",
    [
      h("p", { class: "hint" }, "Any computer running opencode serve that this server can reach."),
      field("Name", h("input", { name: "name", required: true, maxLength: 80 })),
      field("Address", h("input", { name: "url", required: true, type: "url", placeholder: "https://worker.example.com" })),
      field("OpenCode password", h("input", { name: "password", type: "password", required: true, autocomplete: "off" })),
      field("Access client ID", h("input", { name: "clientID", autocomplete: "off" }), "Optional. A Cloudflare Access service token, if the address is behind Access."),
      field("Access client secret", h("input", { name: "clientSecret", type: "password", autocomplete: "off" })),
    ],
    "Add machine",
    ({ clientID, clientSecret, ...values }) =>
      api("POST", "/api/machines", {
        ...values,
        headers: clientID ? { "CF-Access-Client-Id": clientID, "CF-Access-Client-Secret": clientSecret } : {},
      }),
  )
}

function contextDialog(p) {
  dialog.replaceChildren(
    h("h2", {}, p.name),
    h("h3", {}, "Folder"),
    h("p", { class: "path" }, p.directory),
    h("p", { class: "hint" }, machineName(p.machineID)),
    h("h3", {}, "Models"),
    h("p", {}, `Coordinator: ${p.coordinatorModel}`),
    h("p", {}, `Threads: ${p.threadModel}`),
    h("h3", {}, "Commands"),
    h("p", {}, p.approval === "auto" ? "Checked automatically; you are asked about risky ones" : "Threads ask before running commands"),
    h("h3", {}, "Instructions"),
    h("p", { class: p.instructions ? "pre" : "hint" }, p.instructions || "None yet"),
    h("h3", {}, "Memory"),
    p.memory.length
      ? h(
          "ul",
          { class: "memory" },
          p.memory.map((m) => {
            const item = h("li", {}, h("span", {}, m.text), h("button", { class: "quiet", "aria-label": `Remove memory: ${m.text}`, onclick: () => attempt(() => api("DELETE", `/api/projects/${p.id}/memory/${m.id}`).then(() => item.remove())) }, "Remove"))
            return item
          }),
        )
      : h("p", { class: "hint" }, "The coordinator saves lasting decisions here."),
    h("div", { class: "actions" }, h("button", { onclick: () => dialog.close() }, "Close"), h("button", { class: "primary", onclick: () => projectDialog(p) }, "Edit project")),
  )
  if (!dialog.open) dialog.showModal()
}

function machinesDialog() {
  dialog.replaceChildren(
    h("h2", {}, "Machines"),
    ...state.machines.map((m) =>
      h(
        "section",
        { class: "machine" },
        h("div", { class: "grow" }, h("strong", {}, m.name), h("p", { class: m.online ? "ok" : "error" }, m.online ? "Online" : `Offline${m.error ? `: ${m.error}` : ""}`), m.url && h("p", { class: "path" }, m.url)),
        !m.url && h("button", { onclick: pairDialog }, "Connect an OpenCode app"),
        m.url && h("button", { onclick: () => confirm(`Remove ${m.name}? Its files are not touched.`) && attempt(() => api("DELETE", `/api/machines/${m.id}`).then(() => dialog.close())) }, "Remove"),
      ),
    ),
    h("div", { class: "actions" }, h("button", { onclick: () => dialog.close() }, "Close"), h("button", { class: "primary", onclick: () => machineDialog() }, "Add machine")),
  )
  if (!dialog.open) dialog.showModal()
}

async function pairDialog() {
  const pair = await attempt(() => api("POST", "/api/pair"))
  if (!pair) return
  dialog.replaceChildren(
    h("h2", {}, "Connect an OpenCode app"),
    h("p", {}, "Open this link on the other device, or paste it as the server address in an OpenCode app. It works once and expires in 5 minutes."),
    h("pre", {}, pair.url),
    h("p", { class: "hint" }, "Anyone who uses the link gets full control of OpenCode on this computer."),
    pair.reachable ? "" : h("p", { class: "error" }, "This address works only on the server itself. Set SWITCHYARD_OPENCODE_URL to reach it from other devices."),
    h(
      "div",
      { class: "actions" },
      h("button", { onclick: () => navigator.clipboard.writeText(pair.url).then(() => notify("Copied"), () => notify("Copy the link by hand")) }, "Copy link"),
      h("button", { onclick: () => dialog.close() }, "Close"),
    ),
  )
  if (!dialog.open) dialog.showModal()
}

readHash()
api("GET", "/api/state").then(connect, () => {})
