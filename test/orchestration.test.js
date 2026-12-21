import test, { before, after } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { startApp, makeRepo, until } from "./helpers.js"

let app, repo, id
before(async () => {
  app = await startApp({ SWITCHYARD_MAX_THREADS: "2" })
  repo = makeRepo(path.join(app.home, "repo"))
  id = (await app.api("POST", "/api/projects", { name: "Demo", directory: repo, instructions: "USE TABS" })).id
})
after(() => app?.close())

const say = (text) => app.api("POST", `/api/projects/${id}/messages`, { text })
const transcript = async (route) => JSON.stringify(await app.api("GET", route))
const threadNamed = async (title) => (await app.state()).threads.find((t) => t.title === title)
const reach = (title, status) =>
  until(async () => {
    const t = await threadNamed(title)
    return t?.status === status && t
  }, `${title} to be ${status}`).catch(async (e) => {
    throw new Error(`${e.message}; it is ${JSON.stringify(await threadNamed(title))}\n${app.log()}`)
  })

test("the coordinator starts a thread, the user approves a command, and the report comes back", async () => {
  await say("START build RUN echo made > made.txt && git add . && git commit -qm made")
  const waiting = await reach("build", "waiting")
  assert.equal(waiting.isolated, true)
  assert.notEqual(waiting.directory, repo)
  const request = (await app.state()).permissions.find((p) => p.threadID === waiting.id)
  assert.equal(request.action, "shell")
  assert.equal(fs.existsSync(path.join(waiting.directory, "made.txt")), false, "nothing runs before approval")

  await app.api("POST", `/api/threads/${waiting.id}/permissions/${request.id}`, { decision: "once" })
  const done = await reach("build", "review")
  assert.match(done.report, /WORK DONE/)
  assert.equal(fs.readFileSync(path.join(done.directory, "made.txt"), "utf8"), "made\n")
  assert.equal(fs.existsSync(path.join(repo, "made.txt")), false, "the main checkout is untouched")
  const branch = execFileSync("git", ["branch", "--show-current"], { cwd: done.directory, encoding: "utf8" }).trim()
  assert.equal(branch, done.branch)
  assert.ok((await app.api("GET", `/api/threads/${done.id}/diff`)).some((f) => f.file === "made.txt"))

  await until(async () => (await transcript(`/api/projects/${id}/messages`)).includes("REPORT RECEIVED"), "the coordinator to read the report")
  const messages = await app.api("GET", `/api/projects/${id}/messages`)
  assert.equal(messages.filter((m) => m.metadata?.switchyard?.report === done.id).length, 1, "reported exactly once")
})

test("instructions and memory reach the coordinator and new threads", async () => {
  await say("REMEMBER deploy on fridays")
  await until(async () => (await app.state()).projects[0].memory.length === 1, "memory")
  await app.api("POST", `/api/projects/${id}/threads`, { title: "context", brief: "say hi" })
  await reach("context", "review")
  const seen = app.model.requests.filter((r) => JSON.stringify(r).includes("say hi")).map((r) => JSON.stringify(r)).join()
  assert.match(seen, /USE TABS/)
  assert.match(seen, /deploy on fridays/)
})

test("threads do not get coordinator tools and the coordinator gets no shell", async () => {
  const names = (r) => (r.tools ?? []).map((t) => t.function.name)
  const coordinator = app.model.requests.find((r) => names(r).includes("start_thread"))
  const thread = app.model.requests.find((r) => names(r).includes("shell"))
  assert.ok(coordinator && thread)
  assert.deepEqual(names(coordinator).filter((n) => ["shell", "read", "edit", "write", "webfetch", "execute"].includes(n)), [])
  assert.equal(names(thread).includes("start_thread"), false)
})

test("a finished thread can be messaged again and keeps its session", async () => {
  const before = await threadNamed("context")
  await app.api("POST", `/api/threads/${before.id}/messages`, { text: "one more thing" })
  const after = await until(async () => {
    const t = await threadNamed("context")
    return t.status === "review" && t.updated > before.updated && t
  }, "the follow-up")
  assert.equal(after.sessionID, before.sessionID)
  assert.match(await transcript(`/api/threads/${before.id}/messages`), /one more thing/)
})

test("extra threads wait for a free slot, and stopping frees it", async () => {
  await app.api("POST", `/api/projects/${id}/threads`, { title: "zeroth", brief: "SLOW" })
  await app.api("POST", `/api/projects/${id}/threads`, { title: "first", brief: "SLOW" })
  await app.api("POST", `/api/projects/${id}/threads`, { title: "second", brief: "quick" })
  assert.equal((await threadNamed("second")).status, "queued")
  const first = await until(async () => {
    const t = await threadNamed("first")
    return t.sessionID && t
  }, "first to start")
  await app.api("POST", `/api/threads/${first.id}/stop`)
  await reach("second", "review")
  assert.equal((await threadNamed("first")).status, "stopped")
})

test("speech is transcribed through OpenCode", async () => {
  const wav = Buffer.alloc(44 + 3200)
  wav.write("RIFF", 0)
  wav.write("WAVE", 8)
  assert.deepEqual(await app.api("POST", "/api/voice", { audio: wav.toString("base64") }), { text: "add a login page" })
  assert.equal((await app.request("POST", "/api/voice", { audio: "<nope>" })).status, 400)
})

test("a pairing link signs another client in to OpenCode, once", async () => {
  const { url } = await app.api("POST", "/api/pair")
  const first = await fetch(url)
  assert.ok((await first.json()).token, `HTTP ${first.status}`)
  const again = await fetch(url)
  assert.equal(again.ok, false)
})

test("projects and threads survive a restart", async () => {
  const before = await app.state()
  await app.restart()
  const now = await app.state()
  assert.deepEqual(now.threads.map((t) => [t.id, t.status]), before.threads.map((t) => [t.id, t.status]))
  await say("hello again")
  await until(async () => (await transcript(`/api/projects/${id}/messages`)).includes("hello again"), "a message after restart")
})
