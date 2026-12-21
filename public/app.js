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

/** Groups in the list, what needs the user first. */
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
  // Shown again each time, so that it is above a dialog opened since.
  if (toast.matches(":popover-open")) toast.hidePopover()
  toast.showPopover()
  toast.textContent = text
  clearTimeout(notify.timer)
  notify.timer = setTimeout(() => toast.hidePopover(), 6000)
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
const waitingIn = (id) => threadsOf(id).filter((t) => t.status === "waiting").length
const machineName = (id) => state.machines.find((m) => m.id === id)?.name ?? "Removed machine"

// --- navigation ---

function readHash() {
  const [projectID, threadID] = location.hash.slice(1).split("/")
  view = { project: projectID || null, thread: threadID || null }
}
const hashOf = (projectID, threadID) => (threadID ? `${projectID}/${threadID}` : (projectID ?? ""))
const go = (projectID, threadID) => {
  menu(false)
  location.hash = hashOf(projectID, threadID)
}

window.addEventListener("hashchange", () => {
  readHash()
  menu(false)
  render()
})

/** The list, which covers the page on a phone. */
function menu(open) {
  if (app.classList.contains("menu") === open) return
  app.classList.toggle("menu", open)
  document.getElementById("main").inert = open
  document.querySelector(".menu-button").setAttribute("aria-expanded", String(open))
  document.querySelector(open ? "#side [aria-current], #side button" : ".menu-button")?.focus()
}
window.addEventListener("keydown", (event) => event.key === "Escape" && !dialog.open && menu(false))

// --- data ---

function connect() {
  source?.close()
  source = new EventSource("/api/events")
  source.addEventListener("state", (event) => {
    const before = state
    state = JSON.parse(event.data)
    offline(false)
    if (before) alertUser(before)
    else loadUsage()
    render()
  })
  source.onerror = () => {
    offline(true)
    // EventSource hides the reason, so check whether the sign-in expired.
    if (source.readyState === EventSource.CLOSED) api("GET", "/api/state").then(() => setTimeout(connect, 2000), () => {})
  }
}

/** Says so when the page no longer updates, because everything on it may then be out of date. */
function offline(lost) {
  clearTimeout(offline.timer)
  const bar = document.getElementById("offline")
  if (!lost) bar.hidden = true
  // A restart or a short network change repairs itself before anyone needs to know.
  else if (state) offline.timer = setTimeout(() => (bar.hidden = false), 3000)
}

// Android allows notifications only from a service worker, so they are not offered there.
const canNotify = "Notification" in window && !/Android/.test(navigator.userAgent)

/** Tells the user what happened while they were looking at something else. */
function alertUser(before) {
  if (!canNotify || Notification.permission !== "granted" || (!document.hidden && document.hasFocus())) return
  const show = (title, body, hash) => {
    const note = new Notification(title, { body, tag: hash })
    note.onclick = () => {
      window.focus()
      location.hash = hash
      note.close()
    }
  }
  for (const t of state.threads) {
    if (!["waiting", "failed"].includes(t.status) || before.threads.find((o) => o.id === t.id)?.status === t.status) continue
    show(t.title, t.status === "waiting" ? "Needs your approval" : "Failed", hashOf(t.projectID, t.id))
  }
  for (const p of state.projects)
    if (!p.busy && before.projects.find((o) => o.id === p.id)?.busy) show(p.name, "The coordinator has replied", p.id)
}

// --- login ---

function renderLogin() {
  state = null
  offline(false)
  document.title = "Switchyard"
  if (dialog.open) dialog.close()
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
  // Replaced rather than added, so that the browser's back button is not caught here.
  if (!view.project && state.projects.length) return location.replace(`#${state.projects[0].id}`)
  if (!app.classList.contains("shell")) {
    app.className = "shell"
    app.replaceChildren(
      h("nav", { id: "side", "aria-label": "Projects and threads" }),
      h("section", { id: "main" }, h("header", { id: "head" }), h("div", { id: "approvals", role: "status" }), h("div", { id: "stage" })),
      h("div", { id: "shade", onclick: () => menu(false) }),
    )
  }
  const waiting = state.threads.filter((t) => t.status === "waiting").length
  document.title = `${waiting ? `(${waiting}) ` : ""}${thread()?.title ?? project()?.name ?? "Switchyard"}`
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
      "data-key": t.id,
      "aria-current": t.id === view.thread ? "page" : null,
      title: state.machines.length > 1 ? `${t.title} (${machineName(t.machineID)})` : t.title,
      onclick: () => go(t.projectID, t.id),
    },
    h("span", { class: "dot", "aria-hidden": "true" }),
    h("span", { class: "grow" }, t.title),
  )

function threadList(p) {
  const mine = threadsOf(p.id).toSorted((a, b) => b.updated - a.updated)
  const group = (status, label) => {
    const rows = mine.filter((t) => t.status === status)
    return rows.length > 0 && h("div", { role: "group", "aria-label": label }, h("h3", { "aria-hidden": "true" }, label), rows.map(threadRow))
  }
  const resolved = mine.filter((t) => t.status === "resolved")
  return h(
    "div",
    { class: "threads" },
    ORDER.map((status) => group(status, LABEL[status])),
    resolved.length > 0 &&
      h(
        "button",
        { class: "quiet", "data-key": "resolved", "aria-expanded": String(showResolved), onclick: () => ((showResolved = !showResolved), renderSide()) },
        `${showResolved ? "Hide" : "Show"} ${resolved.length} resolved`,
      ),
    // The open thread stays visible, whatever its state.
    resolved.filter((t) => showResolved || t.id === view.thread).map(threadRow),
  )
}

function renderSide() {
  const side = document.getElementById("side")
  const list = h(
    "div",
    { class: "list" },
    state.projects.map((p) => {
      const waiting = waitingIn(p.id)
      const open = p.id === view.project
      return h(
        "section",
        {},
        h(
          "div",
          { class: "line" },
          h(
            "button",
            { class: "row project", "data-key": p.id, title: p.name, "aria-current": open && !view.thread ? "page" : null, onclick: () => go(p.id) },
            h("span", { class: "grow" }, p.name),
            p.busy && h("span", { class: "dot busy", role: "img", "aria-label": "Coordinator is working" }),
            waiting > 0 && h("span", { class: "badge", "aria-label": `${waiting} waiting for you` }, String(waiting)),
          ),
          open && h("button", { class: "quiet add", "data-key": "new-thread", title: "New thread", "aria-label": `New thread in ${p.name}`, onclick: () => threadDialog(p) }, "+"),
        ),
        open && threadList(p),
      )
    }),
  )
  const nodes = [
    h("h1", {}, "Switchyard"),
    h("button", { "data-key": "new-project", onclick: () => projectDialog() }, "New project"),
    list,
    usageNode(),
    h(
      "div",
      { class: "foot" },
      canNotify && Notification.permission === "default" && h("button", { class: "row", "data-key": "notify", onclick: () => Notification.requestPermission().then(render) }, "Turn on notifications"),
      h("button", { class: "row", "data-key": "opencode", "aria-current": view.project === "opencode" ? "page" : null, onclick: () => go("opencode") }, "OpenCode"),
      h("button", { class: "row", "data-key": "machines", onclick: machinesDialog }, "Machines"),
      h("button", { class: "row", "data-key": "sign-out", onclick: () => attempt(() => api("POST", "/api/logout")).then(() => location.reload()) }, "Sign out"),
    ),
  ]
  // Updates arrive all the time. Replacing nodes that look the same would drop a click or the keyboard's place.
  const look = nodes.map((node) => node.outerHTML).join("")
  if (look === renderSide.look && side.firstChild) return
  renderSide.look = look
  const scroll = [side.scrollTop, side.querySelector(".list")?.scrollTop ?? 0]
  const focused = side.contains(document.activeElement) && document.activeElement.dataset.key
  side.replaceChildren(...nodes)
  ;[side.scrollTop, list.scrollTop] = scroll
  if (focused) side.querySelector(`[data-key="${focused}"]`)?.focus({ preventScroll: true })
}

// --- plan usage ---

let usage = null
const METERS = [["rolling", "5 hours"], ["weekly", "Week"], ["monthly", "Month"]]

async function loadUsage() {
  if (!state || document.hidden) return
  // Not being signed in to a plan, or being offline, only means there is nothing to show.
  usage = (await api("GET", "/api/usage").catch(() => null))?.go ?? null
  if (state && document.getElementById("side")) renderSide()
}
setInterval(loadUsage, 60_000)
document.addEventListener("visibilitychange", loadUsage)

const until = (time) => {
  const minutes = Math.max(1, Math.round((time - Date.now()) / 60_000))
  if (minutes < 60) return `${minutes} min`
  const hours = Math.round(minutes / 60)
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} d`
}

function usageNode() {
  return h(
    "div",
    { id: "usage" },
    usage && h("div", {}, h("h3", {}, "OpenCode Go"), h("small", {}, "Resets in")),
    usage &&
      METERS.map(([key, label]) => {
        const { percent, limited, resetsAt } = usage[key]
        const used = Math.round(percent)
        return h(
          "label",
          { class: limited || used >= 90 ? "high" : "", title: `${label}: ${limited ? "limit reached" : `${used}% used`}, resets in ${until(resetsAt)}` },
          h("span", {}, label),
          h("progress", { max: 100, value: used }),
          h("span", {}, limited ? "Full" : `${used}%`),
          h("small", {}, until(resetsAt)),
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
    ? [LABEL[t.status], state.machines.length > 1 && machineName(t.machineID), t.branch].filter(Boolean).join(", ")
    : p
      ? (p.error ?? (p.busy ? "Coordinator is working" : "Coordinator"))
      : view.project === "opencode" && "All sessions. New ones you start here run without the safety check."
  const head = document.getElementById("head")
  // Phones do not show the list, so its menu says when another thread is waiting.
  const elsewhere = state.threads.filter((o) => o.status === "waiting" && o !== t).length
  const parts = [
    h(
      "button",
      { class: "menu-button", "data-key": "menu", "aria-label": `Projects and threads${elsewhere ? `, ${elsewhere} waiting for you` : ""}`, "aria-expanded": String(app.classList.contains("menu")), onclick: () => menu(true) },
      "Menu",
      elsewhere > 0 && h("span", { class: "badge" }, String(elsewhere)),
    ),
    h("div", { class: "title" }, h("h2", {}, t?.title ?? p?.name ?? (view.project === "opencode" ? "OpenCode" : "Switchyard")), about && h("p", { class: p?.error && !t ? "error" : "" }, about)),
    speak.button,
    busy && h("button", { "data-key": "stop", onclick: () => attempt(() => api("POST", `${base}/stop`)) }, "Stop"),
    t && ["review", "failed", "stopped"].includes(t.status) && h("button", { "data-key": "resolve", onclick: () => attempt(() => api("POST", `${base}/resolve`)) }, "Resolve"),
    p && !t && h("button", { "data-key": "settings", onclick: () => contextDialog(project()) }, "Settings"),
  ].filter(Boolean)
  const look = `${key} ${parts.filter((part) => part !== speak.button).map((part) => part.outerHTML).join("")}`
  if (look === renderHead.look && head.firstChild) return
  renderHead.look = look
  const focused = head.contains(document.activeElement) && document.activeElement.dataset.key
  // Moving the voice button would drop its focus, so only what is around it is replaced.
  if (speak.button?.parentElement === head) {
    while (head.firstChild !== speak.button) head.firstChild.remove()
    while (speak.button.nextSibling) speak.button.nextSibling.remove()
    const at = parts.indexOf(speak.button)
    speak.button.before(...parts.slice(0, at))
    speak.button.after(...parts.slice(at + 1))
  } else head.replaceChildren(...parts)
  if (focused) head.querySelector(`[data-key="${focused}"]`)?.focus()
}

/** OpenCode's interface shows the request and its buttons. This adds what only Switchyard knows. */
function renderApprovals() {
  const requests = state.permissions.filter((r) => r.threadID === view.thread && r.reason)
  const area = document.getElementById("approvals")
  // Screen readers read it out again whenever it is replaced.
  const look = JSON.stringify(requests)
  if (look === area.dataset.look) return
  area.dataset.look = look
  area.replaceChildren(
    ...requests.map((r) =>
      h(
        "div",
        { class: "approval" },
        h("strong", {}, `The safety check stopped this. ${r.reason}.`),
        r.command && h("pre", {}, r.command),
        h("p", { class: "hint" }, "Answer below. In auto mode, \"Allow always\" allows it once."),
      ),
    ),
  )
}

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

/** The conversation itself is OpenCode's own interface, opened on the right session. */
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
            ? [
                h("h2", {}, "Not found"),
                h("p", {}, "It may have been removed."),
                (p || state.projects.length > 0) && h("button", { onclick: () => go((p ?? state.projects[0]).id) }, `Open ${(p ?? state.projects[0]).name}`),
              ].filter(Boolean)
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

/** Shows these in the dialog, and gives the keyboard back to where it was when the dialog closes. */
function present(...nodes) {
  dialog.replaceChildren(...nodes)
  dialog.querySelector("h2").id = "dialog-title"
  if (dialog.open) return
  present.from = document.activeElement?.dataset.key
  dialog.showModal()
}
// The button that opened it may have been replaced by an update since.
dialog.addEventListener("close", () => document.activeElement === document.body && document.querySelector(`[data-key="${present.from}"]`)?.focus())

function openDialog(title, fields, action, submit) {
  const error = h("p", { class: "error", role: "alert" })
  const button = h("button", { class: "primary" }, action)
  present(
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
}

dialog.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && event.target.matches("textarea")) event.target.form?.requestSubmit()
})
dialog.addEventListener("cancel", (event) => {
  const typed = [...dialog.querySelectorAll("textarea")].some((area) => area.value.trim() && area.value !== area.defaultValue)
  if (typed && !confirm("Discard what you wrote?")) event.preventDefault()
})

const machineSelect = (selected) =>
  h("select", { name: "machineID" }, state.machines.map((m) => h("option", { value: m.id, selected: m.id === selected }, m.name)))

const modelSelect = (name, value) => h("select", { name, class: "model" }, h("option", { value }, value))

/** Fills the model menus, the user's OpenCode plan first. */
async function loadModels(selects) {
  const models = await attempt(() => api("GET", "/api/machines/local/models"))
  if (!models) return
  const groups = Object.groupBy(models.toSorted((a, b) => a.name.localeCompare(b.name)), (m) => m.id.split("/")[0])
  const names = Object.keys(groups).sort((a, b) => (b === "opencode-go") - (a === "opencode-go") || a.localeCompare(b))
  for (const select of selects) {
    const current = select.value
    select.replaceChildren(
      ...(models.some((m) => m.id === current) ? [] : [h("option", { value: current }, current)]),
      ...names.map((name) => h("optgroup", { label: name === "opencode-go" ? "OpenCode Go" : name }, groups[name].map((m) => h("option", { value: m.id }, m.name)))),
    )
    select.value = current
  }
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
  const models = [modelSelect("coordinatorModel", d.coordinatorModel), modelSelect("threadModel", d.threadModel)]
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
        p ? "div" : "details",
        { class: p ? "all" : "more" },
        !p && h("summary", {}, "More options"),
        field("Instructions", h("textarea", { name: "instructions", rows: 4, maxLength: 16000, value: p?.instructions ?? "" }), "Given to the coordinator and every new thread."),
        field("Coordinator model", models[0]),
        field("Thread model", models[1]),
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
      field("Task", h("textarea", { name: "brief", rows: 6, required: true }), "Include what it needs to know. It does not see the coordinator's conversation."),
      field("Title (optional)", h("input", { name: "title", maxLength: 120, placeholder: "The start of the task" })),
    ],
    "Start thread",
    async ({ title, brief }) => {
      const start = brief.trim().split("\n")[0]
      const values = { brief, title: title.trim() || (start.length > 60 ? `${start.slice(0, 57)}...` : start) }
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
      h(
        "details",
        { class: "more" },
        h("summary", {}, "Behind Cloudflare Access"),
        field("Client ID", h("input", { name: "clientID", autocomplete: "off" }), "From an Access service token."),
        field("Client secret", h("input", { name: "clientSecret", type: "password", autocomplete: "off" })),
      ),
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
  present(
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
    h(
      "div",
      { class: "actions" },
      h("button", { class: "danger", onclick: () => attempt(() => removeProject(p)) }, "Remove project"),
      h("button", { autofocus: true, onclick: () => dialog.close() }, "Close"),
      h("button", { class: "primary", onclick: () => projectDialog(p) }, "Edit"),
    ),
  )
}

async function removeProject(p) {
  if (!confirm(`Remove ${p.name} from Switchyard? Its folder, its branches and the conversations in OpenCode are kept.`)) return
  await api("DELETE", `/api/projects/${p.id}`)
  dialog.close()
  location.replace("#")
}

function machinesDialog() {
  present(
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
}

async function pairDialog() {
  const pair = await attempt(() => api("POST", "/api/pair"))
  if (!pair) return
  present(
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
}

readHash()
api("GET", "/api/state").then(connect, () => {})
