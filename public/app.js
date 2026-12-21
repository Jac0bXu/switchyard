import { markdown } from "/markdown.js"

const app = document.getElementById("app")
const dialog = document.getElementById("dialog")
const toast = document.getElementById("toast")

let state = null
let messages = []
let live = { sessionID: null, text: "" }
let view = { project: null, thread: null }
let tab = "threads"
let showResolved = false
let source = null
const drafts = new Map()

const GROUPS = [
  ["Waiting on you", ["waiting"]],
  ["Ready for review", ["review", "failed"]],
  ["Working", ["working"]],
  ["Queued", ["queued"]],
  ["Stopped", ["stopped"]],
]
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
const currentSession = () => (view.thread ? thread()?.sessionID : project()?.sessionID)
const machineName = (id) => state.machines.find((m) => m.id === id)?.name ?? "Removed machine"

// --- navigation ---

function readHash() {
  const [projectID, threadID] = location.hash.slice(1).split("/")
  view = { project: projectID || null, thread: threadID || null }
}
const go = (projectID, threadID) => (location.hash = threadID ? `${projectID}/${threadID}` : (projectID ?? ""))

window.addEventListener("hashchange", () => {
  readHash()
  messages = []
  live = { sessionID: null, text: "" }
  render()
  loadMessages(true)
})

// --- data ---

let loading = 0
async function loadMessages(jump = false) {
  if (!project()) return
  const ticket = ++loading
  const path = view.thread ? `/api/threads/${view.thread}/messages` : `/api/projects/${view.project}/messages`
  const next = await attempt(() => api("GET", path))
  // A slower answer for a conversation the user already left is dropped.
  if (!next || ticket !== loading) return
  messages = next
  live = { sessionID: null, text: "" }
  renderMessages(jump)
}

let reload
const scheduleReload = () => {
  clearTimeout(reload)
  reload = setTimeout(() => loadMessages(), 150)
}

function connect() {
  source?.close()
  source = new EventSource("/api/events")
  source.addEventListener("state", (event) => {
    const first = !state
    state = JSON.parse(event.data)
    if (!project() && state.projects.length) go(state.projects[0].id)
    render()
    if (first) loadMessages(true)
  })
  source.addEventListener("messages", (event) => {
    if (JSON.parse(event.data).sessionID === currentSession()) scheduleReload()
  })
  source.addEventListener("delta", (event) => {
    const delta = JSON.parse(event.data)
    if (delta.sessionID !== currentSession()) return
    live = { sessionID: delta.sessionID, text: live.text + delta.text }
    renderLive()
  })
  source.onopen = () => state && loadMessages()
  source.onerror = () => {
    // EventSource hides the reason, so check whether the sign-in expired.
    if (source.readyState === EventSource.CLOSED) api("GET", "/api/state").then(() => setTimeout(connect, 2000), () => {})
  }
}

// --- login ---

function renderLogin() {
  state = null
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
  if (app.className !== "shell") {
    app.className = "shell"
    app.replaceChildren(
      h("nav", { id: "side", "aria-label": "Projects" }),
      h("section", { id: "chat" }),
      h("aside", { id: "overview", "aria-label": "Overview" }),
    )
  }
  renderSide()
  renderChat()
  renderOverview()
  renderMessages()
}

function renderSide() {
  document.getElementById("side").replaceChildren(
    h("h1", {}, "Switchyard"),
    h("button", { onclick: () => projectDialog() }, "New project"),
    h(
      "ul",
      {},
      state.projects.map((p) => {
        const waiting = threadsOf(p.id).filter((t) => t.status === "waiting").length
        return h(
          "li",
          {},
          h(
            "button",
            { class: "row", "aria-current": p.id === view.project ? "page" : null, onclick: () => go(p.id) },
            h("span", {}, p.name),
            waiting > 0 && h("span", { class: "badge", title: "Waiting on you" }, String(waiting)),
          ),
        )
      }),
    ),
    h("div", { class: "spacer" }),
    h("button", { class: "quiet", onclick: () => attempt(() => api("POST", "/api/logout")).then(() => location.reload()) }, "Sign out"),
  )
}

let chatKey = null
function renderChat() {
  const chat = document.getElementById("chat")
  const p = project()
  if (!p) {
    chatKey = null
    chat.replaceChildren(
      h(
        "div",
        { class: "empty" },
        h("h2", {}, "Start a project"),
        h("p", {}, "Pick a folder, then tell the coordinator what you want done. It splits the work into threads and reports back."),
        h("button", { class: "primary", onclick: () => projectDialog() }, "New project"),
      ),
    )
    return
  }
  const t = thread()
  const key = `${p.id}/${t?.id ?? ""}`
  if (chatKey !== key) {
    chatKey = key
    const input = h("textarea", {
      id: "input",
      rows: 3,
      placeholder: t ? "Message this thread" : "Tell the coordinator what you want done",
      "aria-label": "Message",
      value: drafts.get(key) ?? "",
      oninput: () => drafts.set(key, input.value),
      onkeydown: (event) => {
        // On a phone, Enter makes a new line and Send sends.
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !matchMedia("(pointer: coarse)").matches) {
          event.preventDefault()
          form.requestSubmit()
        }
      },
    })
    const send = h("button", { class: "primary" }, "Send")
    const mic = voiceButton(input)
    const form = h(
      "form",
      {
        class: "composer",
        onsubmit: async (event) => {
          event.preventDefault()
          const text = input.value.trim()
          if (!text || send.disabled) return
          send.disabled = true
          const path = t ? `/api/threads/${t.id}/messages` : `/api/projects/${p.id}/messages`
          // The text stays in the box unless it was really sent.
          if (await attempt(() => api("POST", path, { text }))) {
            input.value = ""
            drafts.delete(key)
            loadMessages(true)
          }
          send.disabled = false
        },
      },
      input,
      mic,
      send,
    )
    chat.replaceChildren(
      h("header", { id: "chat-head" }),
      h("div", { id: "messages" }),
      h("div", { id: "approvals" }),
      form,
    )
  }
  renderHead(p, t)
  renderApprovals(t)
}

function renderHead(p, t) {
  const busy = t ? ["working", "waiting", "queued"].includes(t.status) : p.busy
  const base = t ? `/api/threads/${t.id}` : `/api/projects/${p.id}`
  document.getElementById("chat-head").replaceChildren(
    ...[
      t && h("button", { class: "quiet", onclick: () => go(p.id) }, "Back to coordinator"),
      h(
        "div",
        { class: "title" },
        h("h2", {}, t ? t.title : p.name),
        h(
          "p",
          {},
          t
            ? [LABEL[t.status], machineName(t.machineID), t.branch ?? t.directory].filter(Boolean).join(" · ")
            : p.error
              ? p.error
              : p.busy
                ? "Coordinator is working"
                : "Coordinator",
        ),
      ),
      t?.isolated && h("button", { onclick: () => diffDialog(t) }, "Changes"),
      t && ["review", "failed", "stopped"].includes(t.status) &&
        h("button", { onclick: () => attempt(() => api("POST", `${base}/resolve`)) }, "Resolve"),
      busy && h("button", { onclick: () => attempt(() => api("POST", `${base}/stop`)) }, "Stop"),
    ].filter(Boolean),
  )
}

function renderApprovals(t) {
  const requests = state.permissions.filter((r) => r.threadID === t?.id)
  document.getElementById("approvals").replaceChildren(
    ...requests.map((r) => {
      const decide = (decision) => attempt(() => api("POST", `/api/threads/${t.id}/permissions/${r.id}`, { decision }))
      return h(
        "div",
        { class: "approval", role: "group", "aria-label": "Approval request" },
        h("strong", {}, `This thread wants to use ${r.action.replaceAll("_", " ")}`),
        r.message && h("p", {}, r.message),
        r.reason && h("p", {}, `Stopped by the safety check. ${r.reason}.`),
        h("pre", {}, r.command ?? r.resources.join("\n")),
        r.save.length > 0 && h("p", { class: "hint" }, `"Always allow" covers: ${r.save.join(", ")}`),
        h(
          "div",
          { class: "actions" },
          h("button", { class: "primary", onclick: () => decide("once") }, "Allow once"),
          r.save.length > 0 && h("button", { onclick: () => decide("always") }, "Always allow"),
          h("button", { onclick: () => decide("reject") }, "Reject"),
        ),
      )
    }),
  )
}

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

/** Click to record, click again to turn the speech into text in the box, where it can be edited before sending. */
function voiceButton(input) {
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
        input.setRangeText(`${input.value && !/\s$/.test(input.value) ? " " : ""}${text}`, input.value.length, input.value.length, "end")
        input.dispatchEvent(new Event("input"))
        input.focus()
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

// --- messages ---

function toolRow(part) {
  const status = part.state.status
  const output = part.state.error?.message ?? (part.state.content ?? []).map((c) => c.text ?? `[${c.type}]`).join("\n")
  const input = part.state.input
  const hint = input && typeof input === "object" ? (input.command ?? input.title ?? input.path ?? input.filePath ?? input.pattern ?? "") : ""
  return h(
    "details",
    { class: `tool ${status}` },
    h("summary", {}, h("span", {}, part.name.replaceAll("_", " ")), h("code", {}, String(hint).slice(0, 120)), status === "error" && h("em", {}, "failed")),
    h("pre", {}, JSON.stringify(input, null, 2) ?? ""),
    output && h("pre", {}, output.slice(0, 20_000)),
  )
}

function messageNode(m) {
  const report = m.metadata?.switchyard?.report
  if (m.type === "user" && report) {
    const known = state.threads.find((t) => t.id === report)
    return h(
      "details",
      { class: "report" },
      h("summary", {}, `${m.metadata.switchyard.title}: ${(LABEL[m.metadata.switchyard.status] ?? "").toLowerCase()}`),
      markdown(m.text.replace(/^<thread-report[^\n]*\n/, "").replace(/\n<\/thread-report>$/, "")),
      known && h("button", { onclick: () => go(known.projectID, known.id) }, "Open thread"),
    )
  }
  if (m.type === "user") return h("div", { class: "msg user" }, markdown(m.text))
  if (m.type === "assistant") {
    const parts = m.content
      .map((c) => (c.type === "text" && c.text.trim() ? h("div", { class: "text" }, markdown(c.text)) : c.type === "tool" ? toolRow(c) : null))
      .filter(Boolean)
    if (m.error) parts.push(h("p", { class: "error" }, m.error.message))
    return parts.length ? h("div", { class: "msg assistant" }, parts) : null
  }
  if (m.type === "compaction") return h("p", { class: "divider" }, "Earlier messages were summarized")
  return null
}

function renderMessages(jump = false) {
  const box = document.getElementById("messages")
  if (!box) return
  const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 80
  // Keep opened tool calls open across refreshes.
  const open = new Set([...box.querySelectorAll("[data-id]")].flatMap((n) => [...n.querySelectorAll("details")].map((d, i) => d.open && `${n.dataset.id}:${i}`)))
  const nodes = messages.map((m) => {
    const inner = messageNode(m)
    if (!inner) return null
    const node = h("div", {}, inner)
    node.dataset.id = m.id
    node.querySelectorAll("details").forEach((d, i) => (d.open = open.has(`${m.id}:${i}`)))
    return node
  })
  box.replaceChildren(...nodes.filter(Boolean), h("div", { id: "live", class: "msg assistant" }))
  renderLive()
  if (jump || atEnd) box.scrollTop = box.scrollHeight
}

function renderLive() {
  const node = document.getElementById("live")
  if (!node) return
  const box = node.parentElement
  const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 80
  // The stored message may already hold what was streamed.
  const last = messages.findLast((m) => m.type === "assistant")
  const stored = last?.content.filter((c) => c.type === "text").map((c) => c.text).join("") ?? ""
  node.replaceChildren(...(live.text && !stored.endsWith(live.text) ? [markdown(live.text)] : []))
  if (atEnd) box.scrollTop = box.scrollHeight
}

// --- overview ---

function renderOverview() {
  const pane = document.getElementById("overview")
  const p = project()
  if (!p) return pane.replaceChildren()
  const tabs = h(
    "div",
    { class: "tabs", role: "tablist" },
    [["threads", "Threads"], ["context", "Context"], ["machines", "Machines"]].map(([id, label]) =>
      h("button", { role: "tab", "aria-selected": String(tab === id), onclick: () => ((tab = id), renderOverview()) }, label),
    ),
  )
  pane.replaceChildren(tabs, h("div", { class: "pane", role: "tabpanel" }, { threads: threadsPane, context: contextPane, machines: machinesPane }[tab](p)))
}

const threadRow = (t) =>
  h(
    "button",
    { class: `row thread ${t.status}`, "aria-current": t.id === view.thread ? "page" : null, onclick: () => go(t.projectID, t.id) },
    h("span", { class: "dot", "aria-hidden": "true" }),
    h("span", { class: "grow" }, h("span", {}, t.title), h("small", {}, `${LABEL[t.status]} · ${machineName(t.machineID)}`)),
  )

function threadsPane(p) {
  const mine = threadsOf(p.id).toSorted((a, b) => b.updated - a.updated)
  const resolved = mine.filter((t) => t.status === "resolved")
  return [
    ...GROUPS.map(([label, statuses]) => {
      const found = mine.filter((t) => statuses.includes(t.status))
      return found.length > 0 && h("section", {}, h("h3", {}, `${label} (${found.length})`), found.map(threadRow))
    }),
    resolved.length > 0 &&
      h(
        "section",
        {},
        h("button", { class: "quiet", "aria-expanded": String(showResolved), onclick: () => ((showResolved = !showResolved), renderOverview()) }, `Resolved (${resolved.length})`),
        showResolved && resolved.map(threadRow),
      ),
    !mine.length && h("p", { class: "hint" }, "No threads yet. The coordinator starts them when you ask for work, or you can start one yourself."),
    h("button", { onclick: () => threadDialog(p) }, "New thread"),
  ]
}

function contextPane(p) {
  return [
    h("section", {}, h("h3", {}, "Folder"), h("p", { class: "path" }, p.directory), h("p", { class: "hint" }, machineName(p.machineID))),
    h("section", {}, h("h3", {}, "Models"), h("p", {}, `Coordinator: ${p.coordinatorModel}`), h("p", {}, `Threads: ${p.threadModel}`)),
    h(
      "section",
      {},
      h("h3", {}, "Commands"),
      h("p", {}, p.approval === "auto" ? "Checked automatically; you are asked about risky ones" : "Threads ask before running commands"),
    ),
    h("section", {}, h("h3", {}, "Instructions"), p.instructions ? markdown(p.instructions) : h("p", { class: "hint" }, "None yet")),
    h("button", { onclick: () => projectDialog(p) }, "Edit project"),
    h(
      "section",
      {},
      h("h3", {}, "Memory"),
      p.memory.length
        ? h(
            "ul",
            { class: "memory" },
            p.memory.map((m) =>
              h("li", {}, h("span", {}, m.text), h("button", { class: "quiet", "aria-label": `Remove memory: ${m.text}`, onclick: () => attempt(() => api("DELETE", `/api/projects/${p.id}/memory/${m.id}`)) }, "Remove")),
            ),
          )
        : h("p", { class: "hint" }, "The coordinator saves lasting decisions here."),
    ),
  ]
}

function machinesPane() {
  return [
    ...state.machines.map((m) =>
      h(
        "section",
        { class: "machine" },
        h("h3", {}, m.name),
        h("p", { class: m.online ? "ok" : "error" }, m.online ? "Online" : `Offline${m.error ? `: ${m.error}` : ""}`),
        m.url && h("p", { class: "path" }, m.url),
        !m.url && h("button", { onclick: pairDialog }, "Connect an OpenCode app"),
        m.url && h("button", { class: "quiet", onclick: () => confirm(`Remove ${m.name}? Its files are not touched.`) && attempt(() => api("DELETE", `/api/machines/${m.id}`)) }, "Remove"),
      ),
    ),
    h("button", { onclick: () => machineDialog() }, "Add machine"),
  ]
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
  dialog.showModal()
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
  dialog.showModal()
}

async function diffDialog(t) {
  const files = await attempt(() => api("GET", `/api/threads/${t.id}/diff`))
  if (!files) return
  dialog.replaceChildren(
    h("h2", {}, "Changes"),
    files.length ? null : h("p", { class: "hint" }, "No changes compared with the main branch."),
    ...files.map((f) =>
      h(
        "details",
        { class: "diff" },
        h("summary", {}, h("code", {}, f.file), h("span", { class: "ok" }, `+${f.additions}`), h("span", { class: "error" }, `-${f.deletions}`)),
        h("pre", {}, f.patch.split("\n").map((line) => h("span", { class: line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "" }, `${line}\n`))),
      ),
    ),
    h("div", { class: "actions" }, h("button", { onclick: () => dialog.close() }, "Close")),
  )
  for (const node of [...dialog.childNodes]) if (node.nodeType === 3) node.remove()
  dialog.showModal()
}

readHash()
api("GET", "/api/state").then(connect, () => {})
