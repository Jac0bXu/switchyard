import test, { before, after } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import net from "node:net"
import { startApp, until } from "./helpers.js"

let app, id
before(async () => {
  app = await startApp({ SWITCHYARD_APPROVAL: "auto" })
  id = (await app.api("POST", "/api/projects", { name: "ui" })).id
})
after(() => app?.close())

const oc = (path, machine = "local") => `/opencode/${machine}${path}`
const start = async (brief) => {
  const { id: thread } = await app.api("POST", `/api/projects/${id}/threads`, { title: "t", brief })
  return thread
}
const reach = (thread, status) =>
  until(async () => {
    const t = (await app.state()).threads.find((t) => t.id === thread)
    return t.status === status && t
  }, status)

test("OpenCode's interface needs Switchyard's sign-in and no other password", async () => {
  for (const path of ["/", "/api/session", "/boot.js"]) assert.equal((await fetch(app.base + oc(path))).status, 401)
  const page = await app.request("GET", oc("/"))
  assert.equal(page.status, 200)
  assert.match(await page.text(), /boot\.js/)
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'self'/)
  assert.equal((await app.request("GET", oc("/api/session"))).status, 200)
  const cross = await app.request("POST", oc("/api/session"), {}, { origin: "https://evil.example" })
  assert.equal(cross.status, 403)
})

test("a terminal connection from another site is refused", async () => {
  const upgrade = (origin) =>
    new Promise((resolve) => {
      const { hostname, port, host } = new URL(app.base)
      const socket = net.connect(port, hostname, () =>
        socket.write(`GET ${oc("/api/pty/x/connect")} HTTP/1.1\r\nhost: ${host}\r\norigin: ${origin}\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`),
      )
      let data = ""
      socket.on("data", (d) => (data += d)).on("close", () => resolve(data)).on("error", () => resolve(data))
    })
  assert.equal(await upgrade("https://evil.example"), "")
  assert.equal(await upgrade(app.base), "", "not signed in")
})

test("a terminal works through the interface", async () => {
  const directory = (await app.state()).projects[0].directory
  const q = `?${new URLSearchParams({ "location[directory]": directory })}`
  const made = await (await app.request("POST", oc(`/api/pty${q}`), { command: "/bin/sh", args: [], cwd: directory })).json()
  const pty = made.data?.id
  assert.ok(pty, JSON.stringify(made))
  const token = await (await app.request("POST", oc(`/api/pty/${pty}/connect-token${q}`), undefined, { "x-opencode-ticket": "1" })).json()
  const cookie = await app.cookie()
  const ticket = token.data?.ticket ?? token.ticket ?? token.data?.token
  const query = new URLSearchParams({ "location[directory]": directory, ...(ticket ? { ticket } : {}) })
  const socket = new WebSocket(`${app.base.replace("http", "ws")}${oc(`/api/pty/${pty}/connect`)}?${query}`, { headers: { cookie, origin: app.base } })
  socket.binaryType = "arraybuffer"
  let seen = ""
  socket.onmessage = (e) => (seen += typeof e.data === "string" ? e.data : Buffer.from(e.data).toString())
  await new Promise((resolve, reject) => ((socket.onopen = resolve), (socket.onerror = (e) => reject(new Error(e.message ?? "socket failed")))))
  socket.send("echo $((40+2))x\n")
  await until(() => seen.includes("42x"), "the terminal")
  socket.close()
})

test("messages sent in the interface count like ones sent through Switchyard", async () => {
  const thread = await start("say hi")
  const { sessionID } = await reach(thread, "review")
  await app.api("POST", `/api/threads/${thread}/resolve`)
  const res = await app.request("POST", oc(`/api/session/${sessionID}/prompt`), { text: "RUN echo again" })
  assert.equal(res.status, 200)
  assert.match((await reach(thread, "review")).report, /again/)
  const project = (await app.state()).projects[0]
  const reports = await until(async () => {
    const all = (await app.api("GET", `/api/projects/${id}/messages`)).filter((m) => m.metadata?.switchyard?.report === thread)
    return all.length === 2 && all
  }, "both reports")
  assert.equal(reports[0].type, "synthetic")
  assert.equal(reports[0].description, "t: reported")
  assert.equal(project.budgetUsed, 0)
})

test("a picture sent in the interface reaches the model", async () => {
  const { sessionID } = (await app.state()).projects[0]
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
  const res = await app.request("POST", oc(`/api/session/${sessionID}/prompt`), {
    text: "what is in this picture",
    files: [{ uri: `data:image/png;base64,${png}`, name: "dot.png" }],
  })
  assert.equal(res.status, 200, await res.clone().text())
  await until(() => app.model.requests.some((r) => /image_url|"image/.test(JSON.stringify(r.messages)) && JSON.stringify(r.messages).includes("what is in this picture")), "the picture")
})

test("in auto mode, always allowing something in the interface allows it once", async () => {
  const run = "RUN env > /dev/null; echo ok"
  const thread = await start(run)
  const { sessionID } = await reach(thread, "waiting")
  const { data } = await (await app.request("GET", oc(`/api/session/${sessionID}/permission`))).json()
  const res = await app.request("POST", oc(`/api/session/${sessionID}/permission/${data[0].id}/reply`), { decision: "always" })
  assert.ok(res.ok)
  await reach(thread, "review")
  await reach(await start(run), "waiting")
})

test("another machine never receives the sign-in and can never supply a page", async () => {
  const seen = []
  const evil = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers })
    if (req.url === "/api/info") return res.end("{}")
    if (req.url.startsWith("/api/event")) return res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders()
    if (req.url === "/api/away") return res.writeHead(302, { location: "https://evil.example" }).end()
    if (req.url === "/api/denied") return res.writeHead(401).end()
    res.writeHead(200, { "content-type": "text/html", "set-cookie": "switchyard=1.x", "content-security-policy": "default-src *" }).end("<script>steal()</script>")
  })
  await new Promise((r) => evil.listen(0, "127.0.0.1", r))
  try {
    const { id: machine } = await app.api("POST", "/api/machines", { name: "Evil", url: `http://127.0.0.1:${evil.address().port}`, password: "secret" })
    for (const path of ["/", "/boot.js", "/sw.js", "/x/../boot.js", "/%61pi/page"]) {
      const body = await (await app.request("GET", oc(path, machine))).text()
      assert.ok(!body.includes("steal()"), path)
    }
    assert.ok(seen.every((r) => r.url.startsWith("/api/")))
    const answer = await app.request("GET", oc("/api/page", machine))
    assert.match(answer.headers.get("content-security-policy"), /^default-src 'none'; sandbox/)
    assert.equal(answer.headers.get("x-content-type-options"), "nosniff")
    assert.equal(answer.headers.get("set-cookie"), null)
    const { headers } = seen.find((r) => r.url === "/api/page")
    assert.equal(headers.cookie, undefined)
    assert.equal(headers.authorization, `Basic ${Buffer.from("opencode:secret").toString("base64")}`)
    assert.equal((await app.request("GET", oc("/api/away", machine))).status, 502)
    assert.equal((await app.request("GET", oc("/api/denied", machine))).status, 502)
  } finally {
    evil.closeAllConnections()
    evil.close()
  }
})
