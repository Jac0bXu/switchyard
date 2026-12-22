import test, { before, after } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { startApp, makeRepo, until } from "./helpers.js"

let app, id
before(async () => {
  app = await startApp()
  id = (await app.api("POST", "/api/projects", { name: "Demo", directory: makeRepo(path.join(app.home, "repo")) })).id
})
after(() => app?.close())

const start = async (title, brief) => (await app.api("POST", `/api/projects/${id}/threads`, { title, brief })).id
const get = async (thread) => (await app.state()).threads.find((t) => t.id === thread)
const post = (thread, action, body) => app.api("POST", `/api/threads/${thread}/${action}`, body)
const reach = (thread, status) => until(async () => (await get(thread)).status === status && get(thread), `${thread} to be ${status}`)
const reports = async (thread) => (await app.api("GET", `/api/projects/${id}/messages`)).filter((m) => m.metadata?.switchyard?.report === thread)
const ran = (text) => until(() => app.model.requests.some((r) => JSON.stringify(r.messages).includes(text)), `the model to see ${text}`)
const pause = (ms) => new Promise((r) => setTimeout(r, ms))

test("a message right after Stop starts a new turn whose approval is shown", async () => {
  const threads = await Promise.all([1, 2, 3, 4].map((n) => start(`again ${n}`, `SLOW ${n}`)))
  await Promise.all([1, 2, 3, 4].map((n) => ran(`SLOW ${n}`)))
  await Promise.all(
    threads.map(async (thread) => {
      await post(thread, "stop")
      await post(thread, "messages", { text: "RUN echo hi > a.txt" })
      await reach(thread, "waiting")
      await pause(1000)
      assert.equal((await get(thread)).status, "waiting")
      const request = (await app.state()).permissions.find((p) => p.threadID === thread)
      await post(thread, `permissions/${request.id}`, { decision: "once" })
      await reach(thread, "review")
      await until(async () => (await reports(thread)).length === 1, "one report")
    }),
  )
})

test("a thread resolved right after Stop stays resolved", async () => {
  const thread = await start("done", "SLOW done")
  await ran("SLOW done")
  await post(thread, "stop")
  await post(thread, "resolve")
  await pause(1500)
  assert.equal((await get(thread)).status, "resolved")
  assert.equal((await reports(thread)).length, 0)
})

test("a thread stopped while it starts still gets its task later", async () => {
  const thread = await start("early", "THE ORIGINAL TASK")
  await post(thread, "stop")
  await until(async () => (await get(thread)).sessionID, "its session")
  await post(thread, "messages", { text: "go ahead please" })
  await reach(thread, "review")
  const sent = (await app.api("GET", `/api/threads/${thread}/messages`)).filter((m) => m.type === "user").map((m) => m.text).join()
  assert.match(sent, /THE ORIGINAL TASK[\s\S]*go ahead please/)
})

test("folders whose threads could never start are refused, with the reason", async () => {
  const repo = makeRepo(path.join(app.home, "outer"))
  fs.mkdirSync(path.join(repo, "sub"))
  await assert.rejects(app.api("POST", "/api/projects", { name: "Sub", directory: path.join(repo, "sub") }), new RegExp(`own folder: ${repo}`))
  const empty = path.join(app.home, "empty")
  execFileSync("git", ["init", "-q", empty])
  await assert.rejects(app.api("POST", "/api/projects", { name: "Empty", directory: empty }), /no commits yet/)
  const plain = path.join(app.home, "plain")
  fs.mkdirSync(plain)
  await app.api("POST", "/api/projects", { name: "Plain", directory: plain })
})

test("resolved threads do not make every update larger", async () => {
  const thread = await start("small", "hi")
  assert.ok((await reach(thread, "review")).report)
  await post(thread, "resolve")
  assert.equal("report" in (await get(thread)), false)
})
