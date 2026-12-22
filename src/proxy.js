import http from "node:http"
import https from "node:https"
import { MachineError } from "./machine.js"

/**
 * OpenCode's own web interface, served at /opencode/<machine>/ behind Switchyard's sign-in. The browser never gets
 * an OpenCode password: it is added here.
 *
 * The interface's files always come from the local OpenCode. Another machine only answers /api/ requests, and those
 * answers can never run as a page, because they share this site's address and its sign-in.
 */
const ROUTE = /^\/opencode\/([\w-]+)(\/.*)$/
const DROP_REQUEST = ["host", "connection", "cookie", "authorization", "origin", "referer", "content-length", "transfer-encoding", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto"]
const DROP_RESPONSE = ["connection", "keep-alive", "transfer-encoding", "set-cookie", "access-control-allow-origin", "access-control-allow-credentials", "strict-transport-security"]

const without = (headers, names) =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => !names.includes(name) && !name.startsWith("cf-")))

export function matchProxy(url) {
  const { pathname, search } = new URL(url, "http://hub")
  const match = ROUTE.exec(pathname)
  if (!match) return null
  const [, machineID, path] = match
  return { machineID, path, search, api: path.startsWith("/api/") }
}

const target = (hub, { machineID, path, search, api }) => {
  const machine = hub.machine(machineID)
  const server = api ? machine : hub.local
  if (!server.url) throw new MachineError("OpenCode is starting", 503)
  return { url: new URL(server.url + path + search), headers: server.auth() }
}

const open = (url, options) => (url.protocol === "https:" ? https : http).request(url, options)

export function forward(hub, route, req, res, body) {
  const { url, headers } = target(hub, route)
  const upstream = open(url, {
    method: req.method,
    headers: {
      ...without(req.headers, DROP_REQUEST),
      ...headers,
      ...(body ? { "content-length": body.length } : req.headers["content-length"] ? { "content-length": req.headers["content-length"] } : {}),
    },
  })
  upstream.on("response", (answer) => {
    const out = without(answer.headers, DROP_RESPONSE)
    out["x-content-type-options"] = "nosniff"
    out["referrer-policy"] = "no-referrer"
    out["x-frame-options"] = "SAMEORIGIN"
    if (route.api) out["content-security-policy"] = "default-src 'none'; sandbox; frame-ancestors 'self'"
    else out["content-security-policy"] = `${out["content-security-policy"] ?? "default-src 'self'"}; frame-ancestors 'self'`
    // A redirect could lead the browser anywhere, and this API has no use for one.
    if (answer.statusCode >= 300 && answer.statusCode < 400 && answer.statusCode !== 304) {
      answer.resume()
      return res.writeHead(502).end()
    }
    // A machine's own 401 must not look like the user being signed out.
    res.writeHead(answer.statusCode === 401 ? 502 : answer.statusCode, out)
    answer.pipe(res)
    answer.on("error", () => res.destroy())
  })
  upstream.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502, { "content-type": "application/json" }).end('{"message":"Cannot reach this machine"}')))
  res.on("close", () => upstream.destroy())
  if (body) upstream.end(body)
  else req.pipe(upstream)
}

/** Terminals use a WebSocket. */
export function forwardSocket(hub, route, req, socket, head) {
  const { url, headers } = target(hub, route)
  const upstream = open(url, {
    headers: { ...without(req.headers, DROP_REQUEST), ...headers, connection: "Upgrade", upgrade: "websocket" },
  })
  const fail = () => socket.destroy()
  socket.on("error", () => upstream.destroy())
  upstream.on("error", fail)
  upstream.on("response", fail)
  upstream.on("upgrade", (answer, peer, first) => {
    const lines = Object.entries(without(answer.headers, ["set-cookie", "connection", "upgrade"])).map(([k, v]) => `${k}: ${v}`)
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: websocket\r\n${lines.map((l) => `${l}\r\n`).join("")}\r\n`)
    if (first.length) socket.write(first)
    if (head.length) peer.write(head)
    peer.on("error", fail).on("close", fail)
    socket.on("close", () => peer.destroy())
    peer.pipe(socket).pipe(peer)
  })
  upstream.end()
}
