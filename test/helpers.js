import { spawn, execFileSync } from "node:child_process"
import { createServer } from "node:net"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fakeModel } from "./fake-model.js"

const root = path.join(import.meta.dirname, "..")
export const PASSWORD = "test-password-123"

export const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

export async function until(check, label, ms = 10_000) {
  const end = Date.now() + ms
  let last
  while (Date.now() < end) {
    last = await check()
    if (last) return last
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

export function makeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true })
  const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "pipe" })
  git("init", "-q", "-b", "main")
  git("config", "user.email", "test@example.com")
  git("config", "user.name", "Test")
  fs.writeFileSync(path.join(dir, "README.md"), "hello\n")
  git("add", ".")
  git("commit", "-q", "-m", "first")
  return dir
}

export const fakeConfig = (model) => ({
  model: "fake/model",
  providers: {
    fake: {
      name: "Fake",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: model.url, apiKey: "none" },
      models: { model: { name: "Fake", capabilities: { tools: true, input: ["text", "audio", "image"], output: ["text"] } } },
    },
    judge: {
      name: "Judge",
      package: "@opencode/ai/providers/openai-compatible/decisions",
      settings: { baseURL: model.url, apiKey: "none" },
      models: { model: { name: "Judge", type: "decision", capabilities: { tools: false, input: ["text"], output: ["text"] } } },
    },
  },
})

/** Runs the real app and the real OpenCode in a throwaway home folder. */
export async function startApp(extra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "switchyard-test-"))
  const model = await fakeModel()
  const port = await freePort()
  const opencodePort = await freePort()
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    SWITCHYARD_PORT: String(port),
    SWITCHYARD_OPENCODE_PORT: String(opencodePort),
    SWITCHYARD_PASSWORD: PASSWORD,
    SWITCHYARD_VOICE_MODEL: "fake/model",
    SWITCHYARD_REVIEW_MODEL: "judge/model",
    SWITCHYARD_APPROVAL: "ask",
    ...extra,
    SWITCHYARD_COORDINATOR_MODEL: "fake/model",
    SWITCHYARD_THREAD_MODEL: "fake/model",
    SWITCHYARD_OPENCODE_CONFIG: JSON.stringify(fakeConfig(model)),
  }
  const base = `http://127.0.0.1:${port}`
  let log = ""
  let child
  const launch = () => {
    child = spawn(process.execPath, [path.join(root, "src/main.js")], { env, cwd: home })
    child.stdout.on("data", (d) => (log += d))
    child.stderr.on("data", (d) => (log += d))
  }
  launch()
  let cookie = ""
  const request = (method, route, body, headers = {}) =>
    fetch(base + route, {
      method,
      headers: { cookie, origin: base, ...(body ? { "content-type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    })
  const api = async (method, route, body) => {
    const res = await request(method, route, body)
    const data = await res.json()
    if (!res.ok) throw new Error(`${method} ${route}: ${res.status} ${data.error}`)
    return data
  }
  const online = () =>
    until(async () => (await api("GET", "/api/state").catch(() => null))?.machines.find((m) => m.id === "local")?.online, "OpenCode to start")
  const exit = () => new Promise((r) => (child.once("exit", r), child.kill("SIGTERM")))
  await until(() => fetch(base).then(() => true, () => false), "the web server")
  const login = await request("POST", "/api/login", { password: PASSWORD })
  cookie = login.headers.get("set-cookie").split(";")[0]
  try {
    await online()
  } catch (error) {
    await exit()
    throw new Error(`${error.message}\n${log}`)
  }
  return {
    home, base, model, request, api,
    log: () => log,
    cookie: () => cookie,
    state: () => api("GET", "/api/state"),
    async restart() {
      await exit()
      launch()
      await online()
    },
    async close() {
      await exit()
      model.close()
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    },
  }
}
