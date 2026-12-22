import test, { before, after } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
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
const reach = (thread, status, ms = 20_000) =>
  until(async () => {
    const t = await get(thread)
    return t.status === status && t
  }, `${thread} to be ${status}`, ms).catch(async (e) => assert.fail(`${e.message}: ${JSON.stringify(await get(thread))}\n${app.log()}`))
const reports = async (thread) =>
  (await app.api("GET", `/api/projects/${id}/messages`)).filter((m) => m.metadata?.switchyard?.report === thread).map((m) => m.metadata.switchyard.status)
const ran = (text) => until(() => app.model.requests.some((r) => JSON.stringify(r.messages).includes(text)), `the model to see ${text}`)

test("a restart ends cut-off turns, says why, and tells the coordinator once", async () => {
  const first = await start("first", "SLOW one")
  const follow = await start("follow", "hello")
  const asking = await start("asking", "hello")
  await Promise.all([reach(follow, "review"), reach(asking, "review")])
  await app.api("POST", `/api/threads/${follow}/messages`, { text: "SLOW again" })
  await app.api("POST", `/api/threads/${asking}/messages`, { text: "RUN echo x > b.txt" })
  await Promise.all([ran("SLOW one"), ran("SLOW again"), reach(asking, "waiting")])
  await app.restart()
  for (const thread of [first, follow, asking]) {
    assert.match((await reach(thread, "stopped")).report, /because OpenCode was restarted/)
    await until(async () => (await reports(thread)).includes("stopped"), "the coordinator to be told")
  }
  assert.deepEqual(await reports(first), ["stopped"])
  assert.deepEqual(await reports(follow), ["review", "stopped"])
  await app.api("POST", `/api/threads/${follow}/messages`, { text: "carry on" })
  await reach(follow, "review")
})

test("a restart while threads are being prepared does not fail them", async () => {
  const threads = []
  for (const wait of [100, 400, 800]) {
    threads.push(await start(`early ${wait}`, `hello ${wait}`))
    await new Promise((r) => setTimeout(r, wait))
    await app.restart()
  }
  for (const thread of threads) {
    const { status } = await until(async () => {
      const t = await get(thread)
      return !["working", "queued"].includes(t.status) && t
    }, "the thread to end", 30_000)
    // The turn itself may have been running already.
    assert.ok(["review", "stopped"].includes(status), `${status}: ${(await get(thread)).report}`)
  }
})

test("a conversation deleted in OpenCode fails its thread only, and the coordinator gets a new one", async () => {
  const gone = await start("gone", "SLOW gone")
  await ran("SLOW gone")
  const other = await start("other", "SLOW other")
  await ran("SLOW other")
  const { sessionID } = await get(gone)
  const old = (await app.state()).projects[0].sessionID
  for (const session of [sessionID, old]) await app.request("DELETE", `/opencode/local/api/session/${session}`)
  await app.restart()
  assert.match((await reach(gone, "failed")).report, /was deleted/)
  await reach(other, "stopped")
  const fresh = await until(async () => {
    const [project] = (await app.state()).projects
    return project.sessionID !== old && project.sessionID
  }, "a new coordinator conversation")
  await app.api("POST", `/api/projects/${id}/messages`, { text: "are you there" })
  await until(async () => JSON.stringify(await app.api("GET", `/api/projects/${id}/messages`)).includes("HELLO"), `an answer in ${fresh}`)
})

test("a thread whose folder was removed says so", async () => {
  const thread = await start("cleaned", "hello")
  const { directory } = await reach(thread, "review")
  execFileSync("git", ["worktree", "remove", "--force", directory], { cwd: path.join(app.home, "repo") })
  await app.api("POST", `/api/threads/${thread}/messages`, { text: "one more" })
  assert.match((await reach(thread, "failed")).report, /was removed\. Start a new thread/)
})

test("a conversation deleted while its thread runs ends the thread at once", async () => {
  const thread = await start("deleted", "SLOW deleted")
  await ran("SLOW deleted")
  await app.request("DELETE", `/opencode/local/api/session/${(await get(thread)).sessionID}`)
  await reach(thread, "failed")
})
