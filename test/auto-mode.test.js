import test, { before, after } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { startApp, until } from "./helpers.js"

let app, id
before(async () => {
  app = await startApp({ SWITCHYARD_APPROVAL: "auto" })
  id = (await app.api("POST", "/api/projects", { name: "auto" })).id
})
after(() => app?.close())

const start = async (brief) => {
  await app.api("POST", `/api/projects/${id}/threads`, { title: "t", brief })
  return (await app.state()).threads.at(-1).id
}
const reach = (thread, status) =>
  until(async () => {
    const s = await app.state()
    const t = s.threads.find((t) => t.id === thread)
    return t.status === status && { ...t, requests: s.permissions.filter((p) => p.threadID === thread) }
  }, `${status}`)

test("ordinary commands run on their own, and the model sees the task and the command only", async () => {
  const t = await reach(await start("RUN echo fine > ok.txt && cat ok.txt"), "review")
  assert.match(t.report, /fine/)
  const seen = app.model.decisions.at(-1)
  assert.equal(seen.action, "echo fine > ok.txt && cat ok.txt")
  assert.match(seen.task, /RUN echo fine/)
  assert.deepEqual(Object.keys(seen).sort(), ["action", "kind", "project_folder", "task"])
})

test("a rule stops a command, the user sees all of it and why, and answers once", async () => {
  const before = app.model.decisions.length
  // Raises one request for the folder and one for the commands.
  const thread = await start("RUN cd /tmp && env > /dev/null && echo ran")
  const { requests } = await reach(thread, "waiting")
  assert.equal(requests.length, 1)
  assert.match(requests[0].reason, /environment variables/)
  assert.equal(requests[0].command, "cd /tmp && env > /dev/null && echo ran")
  assert.deepEqual(requests[0].save, [])
  assert.equal(app.model.decisions.length, before)
  const answer = (decision) => app.api("POST", `/api/threads/${thread}/permissions/${requests[0].id}`, { decision })
  await assert.rejects(answer("always"), /only be allowed once/)
  await answer("once")
  assert.match((await reach(thread, "review")).report, /ran/)
})

test("the model stops a command, and rejecting it keeps it from running", async () => {
  const thread = await start("RUN echo RISKY > bad.txt")
  const { requests } = await reach(thread, "waiting")
  assert.match(requests[0].reason, /^It may/)
  await app.api("POST", `/api/threads/${thread}/permissions/${requests[0].id}`, { decision: "reject" })
  await until(async () => !["waiting", "working"].includes((await app.state()).threads.find((t) => t.id === thread).status), "the end")
})

test("commands cannot see the passwords that could approve them, and helper agents are off", async () => {
  const thread = await start("RUN node -p \"'names:' + Object.keys(process['e' + 'nv']).join()\"")
  const { report } = await reach(thread, "review")
  assert.match(report, /names:.*PATH/)
  assert.doesNotMatch(report, /SWITCHYARD_|OPENCODE_PASSWORD|OPENCODE_CONFIG_CONTENT/)
  const tools = app.model.requests.filter((r) => r.tools?.some((t) => t.function.name === "shell")).at(-1).tools.map((t) => t.function.name)
  assert.ok(!tools.includes("subagent"), tools.join())
})

test("web requests made from code are checked too", async () => {
  const hits = []
  const site = http.createServer((req, res) => (hits.push(req.url), res.end("page"))).listen(0, "127.0.0.1")
  await new Promise((r) => site.once("listening", r))
  const url = `http://127.0.0.1:${site.address().port}`
  try {
    const ok = await start(`EXEC return await fetch("${url}/fine").then((r) => r.status)`)
    await reach(ok, "review")
    assert.deepEqual(hits, ["/fine"])
    const bad = await start(`EXEC return await fetch("${url}/RISKY").then((r) => r.status)`)
    assert.equal((await reach(bad, "waiting")).requests[0].action, "webfetch")
    assert.deepEqual(hits, ["/fine"])
    await app.api("POST", `/api/threads/${bad}/stop`)
  } finally {
    site.close()
  }
})

test("changing the project to ask covers threads that already exist", async () => {
  const thread = await start("RUN echo one")
  await reach(thread, "review")
  await app.api("PATCH", `/api/projects/${id}`, { approval: "ask" })
  await app.api("POST", `/api/threads/${thread}/messages`, { text: "RUN echo two" })
  const { requests } = await reach(thread, "waiting")
  assert.equal(requests[0].reason, undefined)
  assert.deepEqual(requests[0].resources, ["echo two"])
})
