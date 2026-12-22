import http from "node:http"
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { fileURLToPath } from "node:url"
import { UserError, MachineError } from "./hub.js"
import { forward, forwardSocket, matchProxy } from "./proxy.js"

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public")
const FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/icon.svg": ["icon.svg", "image/svg+xml"],
  "/icon-192.png": ["icon-192.png", "image/png"],
  "/icon-512.png": ["icon-512.png", "image/png"],
  "/manifest.webmanifest": ["manifest.webmanifest", "application/manifest+json"],
}
const SESSION_MS = 30 * 24 * 60 * 60 * 1000
const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'self'; img-src 'self' data:; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "permissions-policy": "microphone=(self), camera=(), geolocation=()",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
}

const digest = (value) => crypto.createHash("sha256").update(String(value)).digest()
const same = (a, b) => crypto.timingSafeEqual(digest(a), digest(b))

async function readJSON(req, limit = 1_000_000) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new UserError("Request is too large", 413)
    chunks.push(chunk)
  }
  if (!size) return {}
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    if (value && typeof value === "object" && !Array.isArray(value)) return value
  } catch {}
  throw new UserError("Expected a JSON object")
}

export function createApp({ hub, password, sessionKey, toolToken }) {
  // Changing the password signs every browser out.
  const key = crypto.createHmac("sha256", sessionKey).update(password).digest()
  const sign = (expires) => crypto.createHmac("sha256", key).update(`session.${expires}`).digest("base64url")
  const failures = []

  const signedIn = (req) => {
    const cookie = /(?:^|;\s*)switchyard=(\d+)\.([\w-]+)/.exec(req.headers.cookie ?? "")
    return Boolean(cookie && Number(cookie[1]) > Date.now() && same(cookie[2], sign(cookie[1])))
  }

  const isHTTPS = (req) => req.headers["x-forwarded-proto"] === "https"

  // Browsers always send Origin on these requests, so another site cannot act with the user's cookie.
  const sameOrigin = (req) => {
    const origin = req.headers.origin
    if (!origin) return req.headers["sec-fetch-site"] === undefined || req.headers["sec-fetch-site"] === "same-origin"
    try {
      return new URL(origin).host === req.headers.host
    } catch {
      return false
    }
  }

  const routes = [
    ["GET", "/api/state", () => hub.snapshot()],
    ["GET", "/api/machines/:id/models", async ({ id }) => {
      const machine = hub.machine(id)
      const models = await machine.models(machine.dir)
      return models
        .filter((m) => m.enabled !== false && (!m.type || m.type === "chat"))
        .map((m) => ({ id: `${m.providerID}/${m.id}`, name: m.name }))
    }],
    ["GET", "/api/usage", async () => ({ go: await hub.local.usage() })],
    ["GET", "/api/machines/:id/folders", ({ id }) => hub.folders(id)],
    ["POST", "/api/pair", async () => ({ url: await hub.local.pair(), reachable: Boolean(hub.local.publicURL) })],
    // Three minutes of 16 kHz speech is about 8 MB as base64.
    ["POST", "/api/voice", (_, { audio }) => hub.transcribe(audio), 9_000_000],
    ["POST", "/api/machines", (_, body) => hub.addMachine(body)],
    ["DELETE", "/api/machines/:id", ({ id }) => hub.removeMachine(id)],
    ["POST", "/api/projects", (_, body) => hub.createProject(body)],
    ["PATCH", "/api/projects/:id", ({ id }, body) => hub.updateProject(id, body)],
    ["DELETE", "/api/projects/:id", ({ id }) => hub.removeProject(id)],
    ["DELETE", "/api/projects/:id/memory/:memory", ({ id, memory }) => hub.forget(id, memory)],
    ["GET", "/api/projects/:id/messages", async ({ id }) =>
      (await hub.local.messages(hub.project(id).sessionID)).reverse()],
    ["POST", "/api/projects/:id/messages", ({ id }, { text }) => hub.say(id, text)],
    ["POST", "/api/projects/:id/stop", ({ id }) => hub.local.interrupt(hub.project(id).sessionID)],
    ["POST", "/api/projects/:id/threads", ({ id }, body) => ({ id: hub.startThread(id, body).id })],
    ["GET", "/api/threads/:id/messages", async ({ id }) => {
      const thread = hub.thread(id)
      if (!thread.sessionID) return [{ id: "brief", type: "user", text: thread.brief, time: { created: thread.created } }]
      return (await hub.machine(thread.machineID).messages(thread.sessionID)).reverse()
    }],
    ["POST", "/api/threads/:id/messages", async ({ id }, { text }) => void (await hub.messageThread(id, text))],
    ["POST", "/api/threads/:id/stop", async ({ id }) => void (await hub.stopThread(id))],
    ["POST", "/api/threads/:id/resolve", ({ id }) => void hub.resolveThread(id)],
    ["GET", "/api/threads/:id/diff", ({ id }) => {
      const thread = hub.thread(id)
      if (!thread.isolated) throw new UserError("Changes can be shown only for threads with their own worktree")
      return hub.machine(thread.machineID).diff(thread.directory, thread.from)
    }],
    ["POST", "/api/threads/:id/permissions/:request", ({ id, request }, { decision }) =>
      hub.decide(id, request, decision)],
  ].map(([method, pattern, run, limit]) => ({
    method,
    run,
    limit,
    regex: new RegExp(`^${pattern.replace(/:(\w+)/g, "(?<$1>[\\w-]+)")}$`),
  }))

  const events = (req, res) => {
    res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "text/event-stream", "x-accel-buffering": "no" })
    const send = (type, data) => {
      // A browser that stopped reading reconnects and reloads instead of filling memory here.
      if (res.writableLength > 4_000_000) return res.destroy()
      res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)
    }
    let pending
    const onState = () => {
      pending ??= setTimeout(() => {
        pending = undefined
        send("state", hub.snapshot())
      }, 50)
    }
    send("state", hub.snapshot())
    hub.on("state", onState)
    const ping = setInterval(() => res.write(": ping\n\n"), 20_000)
    res.on("close", () => {
      clearInterval(ping)
      clearTimeout(pending)
      hub.off("state", onState)
    })
  }

  const login = async (req, reply) => {
    const cutoff = Date.now() - 60_000
    while (failures[0] < cutoff) failures.shift()
    if (failures.length >= 10) throw new UserError("Too many attempts. Wait a minute and try again.", 429)
    const { password: given } = await readJSON(req, 10_000)
    // Others may have failed while this one was being read.
    if (failures.length >= 10) throw new UserError("Too many attempts. Wait a minute and try again.", 429)
    if (typeof given !== "string" || !same(given, password)) {
      failures.push(Date.now())
      throw new UserError("Wrong password", 401)
    }
    const expires = Date.now() + SESSION_MS
    reply(200, { ok: true }, {
      "set-cookie": `switchyard=${expires}.${sign(expires)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${isHTTPS(req) ? "; Secure" : ""}`,
    })
  }

  const server = http.createServer(async (req, res) => {
    const reply = (status, body, headers = {}) => {
      res.writeHead(status, { ...SECURITY_HEADERS, "content-type": "application/json", ...headers })
      res.end(JSON.stringify(body))
    }
    try {
      const { pathname } = new URL(req.url, "http://hub")

      if (pathname === "/internal/tool" && req.method === "POST") {
        // For the local OpenCode server only; anything that came through a proxy is refused.
        const proxied = req.headers["x-forwarded-for"] || req.headers["cf-connecting-ip"]
        const given = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1]
        if (proxied || !given || !same(given, toolToken)) return reply(404, { error: "Not found" })
        const { sessionID, name, input } = await readJSON(req)
        return reply(200, { result: await hub.tool(sessionID, name, input) })
      }

      if (req.method === "GET" && Object.hasOwn(FILES, pathname)) {
        const [file, type] = FILES[pathname]
        res.writeHead(200, { ...SECURITY_HEADERS, "content-type": type })
        return res.end(fs.readFileSync(path.join(PUBLIC, file)))
      }

      if (req.method !== "GET" && !sameOrigin(req)) return reply(403, { error: "Cross-site request refused" })
      if (pathname === "/api/login" && req.method === "POST") return await login(req, reply)
      const route = matchProxy(req.url)
      if (route) {
        if (!signedIn(req)) return reply(401, { error: "Sign in first" })
        const body = await hub.beforeForward(route, req.method, () => readJSON(req))
        return forward(hub, route, req, res, body && Buffer.from(JSON.stringify(body)))
      }
      if (!pathname.startsWith("/api/")) return reply(404, { error: "Not found" })
      if (!signedIn(req)) return reply(401, { error: "Sign in first" })
      if (pathname === "/api/logout" && req.method === "POST")
        return reply(200, { ok: true }, { "set-cookie": "switchyard=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0" })
      if (pathname === "/api/events" && req.method === "GET") return events(req, res)

      for (const route of routes) {
        const match = route.method === req.method && route.regex.exec(pathname)
        if (!match) continue
        const body = req.method === "GET" ? {} : await readJSON(req, route.limit)
        return reply(200, (await route.run(match.groups ?? {}, body)) ?? { ok: true })
      }
      reply(404, { error: "Not found" })
    } catch (error) {
      if (res.headersSent) return res.destroy()
      const known = error instanceof UserError || error instanceof MachineError
      if (!known) console.error(error)
      // A machine's own 401 must not look like the user being signed out.
      const status = error instanceof UserError ? error.status : known ? 502 : 500
      reply(status, { error: known ? error.message : "Something went wrong. See the server log." })
    }
  })
  server.on("upgrade", (req, socket, head) => {
    try {
      const route = matchProxy(req.url)
      // Browsers let any site open a WebSocket, so the origin has to be this one.
      if (!route?.api || !req.headers.origin || !sameOrigin(req) || !signedIn(req)) return socket.destroy()
      forwardSocket(hub, route, req, socket, head)
    } catch {
      socket.destroy()
    }
  })
  return server
}
