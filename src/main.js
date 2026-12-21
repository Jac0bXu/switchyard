#!/usr/bin/env node
import path from "node:path"
import os from "node:os"
import crypto from "node:crypto"
import { fileURLToPath } from "node:url"
import { Store } from "./store.js"
import { LocalMachine } from "./machine.js"
import { Hub } from "./hub.js"
import { createApp } from "./server.js"
import { COORDINATOR_PERMISSIONS, COORDINATOR_SYSTEM } from "./prompts.js"

const env = process.env
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..")
const dataDir = path.resolve(env.SWITCHYARD_DATA ?? path.join(os.homedir(), ".local", "share", "switchyard"))
const host = env.SWITCHYARD_HOST ?? "127.0.0.1"
const port = Number(env.SWITCHYARD_PORT ?? 4747)

const store = new Store(dataDir)
const login = env.SWITCHYARD_PASSWORD ? { value: env.SWITCHYARD_PASSWORD } : store.secret("password", 18)
if (login.value.length < 12) {
  console.error("SWITCHYARD_PASSWORD must have at least 12 characters: it gives full control of your agents.")
  process.exit(1)
}
const toolToken = crypto.randomBytes(32).toString("base64url")
const opencodeURL = env.SWITCHYARD_OPENCODE_URL?.replace(/\/+$/, "")
const extra = env.SWITCHYARD_OPENCODE_CONFIG ? JSON.parse(env.SWITCHYARD_OPENCODE_CONFIG) : {}

const local = new LocalMachine({
  dir: dataDir,
  port: Number(env.SWITCHYARD_OPENCODE_PORT ?? 4748),
  password: store.secret("opencode-password").value,
  publicURL: opencodeURL,
  env: {
    SWITCHYARD_HUB: `http://${host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host}:${port}`,
    SWITCHYARD_TOOL_TOKEN: toolToken,
  },
  config: {
    ...extra,
    agents: {
      ...extra.agents,
      coordinator: { mode: "primary", system: COORDINATOR_SYSTEM, permissions: COORDINATOR_PERMISSIONS },
    },
    plugins: [...(extra.plugins ?? []), path.join(root, "opencode-plugin")],
  },
})

const hub = new Hub({
  store,
  local,
  home: os.homedir(),
  projectsDir: path.resolve(env.SWITCHYARD_PROJECTS ?? path.join(os.homedir(), "projects")),
  // Agents must not reach the servers that decide what they may do.
  ports: [port, local.port],
  defaults: {
    coordinatorModel: env.SWITCHYARD_COORDINATOR_MODEL ?? "opencode-go/deepseek-v4.1-flash-fast",
    threadModel: env.SWITCHYARD_THREAD_MODEL ?? "opencode-go/deepseek-v4.1-flash-fast",
    voiceModel: env.SWITCHYARD_VOICE_MODEL ?? "opencode-go/mimo-v2.6-flash",
    reviewModel: env.SWITCHYARD_REVIEW_MODEL ?? "opencode-go/jev-1.16",
    approval: env.SWITCHYARD_APPROVAL === "ask" ? "ask" : "auto",
    maxThreads: Number(env.SWITCHYARD_MAX_THREADS ?? 0),
    budget: Number(env.SWITCHYARD_BUDGET ?? 20),
  },
})

const server = createApp({ hub, password: login.value, sessionKey: store.secret("session-key", 32).value, toolToken })
server.once("error", (error) => {
  console.error(
    error.code === "EADDRINUSE"
      ? `Port ${port} is in use. Stop the other program, or set SWITCHYARD_PORT.`
      : `Cannot listen on ${host}:${port}: ${error.message}`,
  )
  process.exit(1)
})
server.listen(port, host, async () => {
  console.log(`Switchyard is at http://${host}:${port}`)
  if (login.created) console.log(`Password: ${login.value}\n(saved in ${path.join(dataDir, "password")})`)
  else if (!env.SWITCHYARD_PASSWORD) console.log(`The password is in ${path.join(dataDir, "password")}`)
  hub.start()
  await local.start()
})

const quit = () => {
  hub.stop()
  server.close()
  server.closeAllConnections()
  setTimeout(() => process.exit(0), 300)
}
process.on("SIGINT", quit)
process.on("SIGTERM", quit)
process.on("SIGHUP", quit)
