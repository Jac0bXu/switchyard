import { spawn } from "node:child_process"
import path from "node:path"
import { createServer } from "node:net"
import { createRequire } from "node:module"

const EVENT_TYPES = [
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "permission.asked",
  "permission.replied",
]

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export class MachineError extends Error {
  constructor(message, status) {
    super(message)
    this.status = status
  }
}

/** One OpenCode server. The hub talks to local and remote machines the same way. */
export class Machine {
  constructor({ id, name, url, password, headers = {} }) {
    Object.assign(this, { id, name, url: url?.replace(/\/+$/, ""), password, headers })
    this.online = false
    this.error = null
    this.stopped = false
  }

  auth() {
    return {
      ...this.headers,
      authorization: `Basic ${Buffer.from(`opencode:${this.password}`).toString("base64")}`,
    }
  }

  async call(method, route, { body, query, timeout = 30_000 } = {}) {
    if (!this.url) throw new MachineError(`Machine "${this.name}" is not running`, 503)
    const url = new URL(this.url + route)
    for (const [k, v] of Object.entries(query ?? {})) if (v != null) url.searchParams.set(k, v)
    let res
    try {
      res = await fetch(url, {
        method,
        headers: { ...this.auth(), ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeout),
        // Never forward the password to wherever a redirect points.
        redirect: "error",
      })
    } catch (error) {
      throw new MachineError(`Cannot reach machine "${this.name}": ${error.cause?.message ?? error.message}`, 502)
    }
    const text = await res.text()
    if (!res.ok) {
      let message = text.slice(0, 300)
      try {
        const parsed = JSON.parse(text)
        message = parsed.message ?? parsed.data?.message ?? parsed.error?.message ?? message
      } catch {}
      throw new MachineError(`${this.name}: ${message || res.statusText}`, res.status)
    }
    if (!text) return null
    try {
      return JSON.parse(text)
    } catch {
      throw new MachineError(`${this.name} did not answer like an OpenCode server`, 502)
    }
  }

  // --- the parts of the OpenCode API this project depends on ---

  info = () => this.call("GET", "/api/info", { timeout: 8_000 })
  location = (directory) => this.call("GET", "/api/location", { query: { "location[directory]": directory } })
  async models(directory) {
    // The list is empty until OpenCode has loaded it, and stays empty when no provider is connected.
    for (let i = 0; ; i++) {
      const { data } = await this.call("GET", "/api/model", { query: { "location[directory]": directory } })
      if (data.length || i >= 12) return data
      await sleep(250)
    }
  }
  /** The OpenCode Go allowance used so far, or null when this server is not signed in to a plan. */
  usage = async () => (await this.call("GET", "/api/experimental/usage/limits")).data?.go ?? null
  createSession = async (body) => (await this.call("POST", "/api/session", { body })).data
  shell = (id, command) => this.call("POST", `/api/session/${id}/shell`, { body: { command }, timeout: 60_000 })
  vcs = async (directory) =>
    (await this.call("GET", "/api/vcs", { query: { "location[directory]": directory } })).data
  /** Runs one short command of our own in a folder, in a session that is deleted afterwards. */
  async run(directory, command) {
    const session = await this.createSession({ title: "Switchyard folder check", location: { directory } })
    try {
      await this.shell(session.id, command)
      let result
      for (let i = 0; i < 80; i++) {
        result = (await this.messages(session.id, 10)).find((m) => m.type === "shell")
        if (result && result.status !== "running") break
        await sleep(125)
      }
      return { output: result?.output?.output?.trim() ?? "", exit: result?.exit }
    } finally {
      await this.call("DELETE", `/api/session/${session.id}`).catch(() => {})
    }
  }
  /**
   * Asks git itself. OpenCode's own answer is "no" until it has finished loading a folder, and a thread that believed
   * it would work in the user's checkout. Anything but a clear answer is an error, never a "no".
   */
  async isRepository(directory) {
    const { output, exit } = await this.run(directory, "LC_ALL=C git rev-parse --is-inside-work-tree")
    if (/not a git repository/.test(output)) return false
    if (exit !== 0 || output !== "true")
      throw new MachineError(`${this.name}: could not check ${directory} with git: ${output || "no answer"}`, 500)
    // Making a worktree needs OpenCode to have noticed the repository too.
    for (let i = 0; i < 80; i++) {
      if ((await this.vcs(directory))?.provider === "git") return true
      await sleep(125)
    }
    throw new MachineError(`${this.name}: OpenCode did not recognize the git repository in ${directory}`, 504)
  }

  transcribe = async (model, wav) =>
    (
      await this.generate("transcription", { model, audio: { data: wav, mime: "audio/wav" } }, 120_000)
    ).text

  decide = async (model, input, questions) => (await this.generate("decisions", { model, input, questions }, 15_000)).answers

  async generate(kind, body, timeout) {
    for (let attempt = 0; ; attempt++) {
      try {
        return (await this.call("POST", `/api/experimental/generate/${kind}`, { body, timeout })).data
      } catch (error) {
        // OpenCode loads its model list on the first request, and that request can arrive too early.
        if (attempt >= 10 || !/model not found/i.test(error.message)) throw error
        await sleep(500)
      }
    }
  }

  /** Sends a message once the folder's tools are loaded; OpenCode would otherwise run the turn without any. */
  async prompt(id, directory, body) {
    await this.ready(directory)
    return this.call("POST", `/api/session/${id}/prompt`, { body })
  }

  /** Like prompt(), for text the user did not write. OpenCode shows only its description. */
  async notify(id, directory, body) {
    await this.ready(directory)
    return this.call("POST", `/api/session/${id}/synthetic`, { body })
  }

  /** OpenCode loads a folder's tools in the background the first time the folder is used. */
  async ready(directory) {
    for (let i = 0; i < 120; i++) {
      const plugins = (await this.call("GET", "/api/plugin", { query: { "location[directory]": directory } })).data
      if (this.isReady(plugins)) return
      await sleep(250)
    }
    throw new MachineError(`${this.name}: OpenCode did not finish loading its tools`, 504)
  }

  isReady(plugins) {
    return plugins.length > 0
  }

  session = (id) => this.call("GET", `/api/session/${id}`)
  interrupt = (id) => this.call("POST", `/api/session/${id}/interrupt`, { timeout: 8_000 })
  active = async () => (await this.call("GET", "/api/session/active", { timeout: 10_000 })).data
  messages = async (id, limit = 100) =>
    (await this.call("GET", `/api/session/${id}/message`, { query: { limit, order: "desc" } })).data
  permissions = async (id) => (await this.call("GET", `/api/session/${id}/permission`)).data
  setPermissions = (id, permissions) => this.call("PATCH", `/api/session/${id}`, { body: { permissions } })
  replyPermission = (id, request, body) =>
    this.call("POST", `/api/session/${id}/permission/${request}/reply`, { body })
  setInstructions = (id, key, value) =>
    this.call("PUT", `/api/experimental/session/${id}/instructions/entries/${key}`, { body: { value } })
  createWorktree = (body) => this.call("POST", "/api/worktree", { body, timeout: 120_000 })
  /** What is committed since the thread's branch left `base`. */
  diff = async (directory, base) =>
    (await this.call("GET", "/api/vcs/diff", { query: { "location[directory]": directory, mode: "committed", base } })).data
  uncommitted = async (directory) =>
    (await this.call("GET", "/api/vcs/status", { query: { "location[directory]": directory } })).data

  /** Streams events until stop(). onConnect also runs after a reconnect, because missed events are not replayed. */
  async listen({ onConnect, onEvent, onChange }) {
    let delay = 500
    while (!this.stopped) {
      const abort = new AbortController()
      this.abort = abort
      try {
        if (!this.url) throw new Error(this.problem ?? "starting")
        const url = new URL(`${this.url}/api/event`)
        for (const type of EVENT_TYPES) url.searchParams.append("types", type)
        const connectTimer = setTimeout(() => abort.abort(new Error("timed out")), 15_000)
        const res = await fetch(url, { headers: this.auth(), signal: abort.signal, redirect: "error" })
        clearTimeout(connectTimer)
        if (res.status === 401) throw new Error("wrong password")
        if (!res.ok) throw new Error(`event stream returned HTTP ${res.status}`)
        this.online = true
        this.error = null
        delay = 500
        onChange()
        onConnect()
        let buffer = ""
        const decoder = new TextDecoder()
        for await (const chunk of res.body) {
          buffer += decoder.decode(chunk, { stream: true }).replaceAll("\r\n", "\n")
          let end
          while ((end = buffer.indexOf("\n\n")) >= 0) {
            const frame = buffer.slice(0, end)
            buffer = buffer.slice(end + 2)
            const data = frame
              .split("\n")
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trimStart())
              .join("\n")
            if (!data) continue
            try {
              onEvent(JSON.parse(data))
            } catch (error) {
              console.error(`[${this.name}] bad event:`, error.message)
            }
          }
        }
        throw new Error("connection closed")
      } catch (error) {
        if (this.stopped) return
        const changed = this.online || this.error !== error.message
        this.online = false
        this.error = error.cause?.message ?? error.message
        if (changed) onChange()
      }
      await sleep(delay)
      delay = Math.min(delay * 2, 30_000)
    }
  }

  stop() {
    this.stopped = true
    this.abort?.abort()
  }
}

const isFree = (port) =>
  new Promise((resolve) => {
    const probe = createServer()
    probe.once("error", () => resolve(false))
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)))
  })

export const opencodeBinary = () => {
  if (process.env.SWITCHYARD_OPENCODE_BIN) return process.env.SWITCHYARD_OPENCODE_BIN
  const manifest = createRequire(import.meta.url).resolve("@opencode/cli/package.json")
  return path.join(path.dirname(manifest), "bin", "opencode.exe")
}

/** The OpenCode server this hub starts and supervises on its own computer. */
export class LocalMachine extends Machine {
  constructor({ dir, config, env, port, password, publicURL }) {
    super({ id: "local", name: "This computer", password })
    Object.assign(this, { dir, config, extraEnv: env, port, publicURL, restarts: 0 })
  }

  isReady(plugins) {
    const ours = plugins.find((p) => p.id === "switchyard")
    if (ours?.state.status === "failed") throw new MachineError("The Switchyard plugin failed to load in OpenCode", 500)
    return ours?.state.status === "active"
  }

  /** A single-use link that signs OpenCode's own web interface or an app in to this server. */
  async pair() {
    const { code } = await this.call("POST", "/api/pair")
    return `${this.publicURL ?? this.url}/auth/connect/${code}`
  }

  async start() {
    if (this.stopped) return
    const { port } = this
    // The previous one may still be shutting down after a restart.
    for (let i = 0; !(await isFree(port)); i++) {
      if (this.stopped) return
      if (i === 20) {
        this.problem = `Port ${port} is in use, perhaps by an OpenCode left over from before. Stop that program, or set SWITCHYARD_OPENCODE_PORT.`
        console.error(this.problem)
      }
      await sleep(500)
    }
    if (this.stopped) return
    // The hub's own login password must not reach agents through their environment.
    const { SWITCHYARD_PASSWORD: _, ...inherited } = process.env
    const child = spawn(opencodeBinary(), ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
      cwd: this.dir,
      env: {
        ...inherited,
        ...this.extraEnv,
        OPENCODE_PASSWORD: this.password,
        OPENCODE_CONFIG_CONTENT: JSON.stringify(this.config),
      },
      stdio: ["ignore", "ignore", "pipe"],
    })
    this.child = child
    child.stderr.on("data", (d) => process.stderr.write(`[opencode] ${d}`))
    child.once("error", (error) => console.error("Could not start OpenCode:", error.message))
    child.once("exit", (code) => {
      this.url = undefined
      if (this.stopped) return
      const wait = Math.min(1000 * 2 ** this.restarts++, 30_000)
      console.error(`OpenCode stopped (code ${code}); restarting in ${wait / 1000}s`)
      setTimeout(() => this.start(), wait)
    })
    const url = `http://127.0.0.1:${port}`
    for (let i = 0; i < 120 && !this.stopped && child.exitCode === null; i++) {
      const ok = await fetch(`${url}/api/info`, { headers: this.auth(), signal: AbortSignal.timeout(2000) }).then(
        (r) => r.ok,
        () => false,
      )
      if (ok) {
        this.url = url
        this.problem = null
        setTimeout(() => (this.restarts = 0), 60_000).unref()
        return
      }
      await sleep(250)
    }
  }

  stop() {
    super.stop()
    this.child?.kill("SIGTERM")
  }
}
