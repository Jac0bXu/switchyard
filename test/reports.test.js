import test, { before, after } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { startApp, makeRepo, until } from "./helpers.js"
import { lastText } from "../src/hub.js"
import { threadReport } from "../src/prompts.js"

let app, id, repo
before(async () => {
  app = await startApp({ SWITCHYARD_APPROVAL: "auto", SWITCHYARD_BUDGET: "2" })
  repo = makeRepo(path.join(app.home, "repo"))
  id = (await app.api("POST", "/api/projects", { name: "Demo", directory: repo })).id
})
after(() => app?.close())

const run = async (title, brief) => {
  await app.api("POST", `/api/projects/${id}/threads`, { title, brief })
  return until(async () => (await app.state()).threads.find((t) => t.title === title && t.status === "review"), `${title} to report`)
}
const seenByModel = (text) => app.model.requests.some((r) => JSON.stringify(r).includes(text))

test("a report says what was committed and what was left behind", async () => {
  const done = await run("both", "RUN echo a > kept.txt && git add . && git commit -qm kept && echo b > forgotten.txt")
  assert.deepEqual(done.changes, { committed: ["kept.txt"], uncommitted: ["forgotten.txt"] })
  await until(() => seenByModel("[git] Committed on its branch: kept.txt. Not committed: forgotten.txt."), "the coordinator to hear it")
})

test("the coordinator knows the project folder, and threads know to leave it alone", async () => {
  await run("where", "say where")
  const requests = app.model.requests.map((r) => ({ coordinator: r.tools?.some((t) => t.function.name === "start_thread"), text: JSON.stringify(r) }))
  assert.ok(requests.some((r) => r.coordinator && r.text.includes(`Project folder: ${repo}`)))
  assert.ok(requests.some((r) => !r.coordinator && r.text.includes(`Project folder: ${repo} (the user's own checkout`)))
})

test("changed instructions reach a thread that already exists", async () => {
  const thread = await run("older", "say hi")
  await app.api("PATCH", `/api/projects/${id}`, { instructions: "USE SEMICOLONS" })
  await app.api("POST", `/api/threads/${thread.id}/messages`, { text: "and again" })
  await until(() => app.model.requests.some((r) => JSON.stringify(r).includes("and again") && JSON.stringify(r).includes("USE SEMICOLONS")), "the new instructions")
})

test("a model nobody can use is refused at once", async () => {
  await assert.rejects(app.api("POST", "/api/projects", { name: "Typo", directory: repo, threadModel: "fake/typo" }), /not available.*sign in/)
  assert.equal((await app.state()).projects.length, 1)
})

test("one message in OpenCode's interface renews the coordinator's budget once", async () => {
  const session = (await app.state()).projects[0].sessionID
  const send = (text) => app.api("POST", `/opencode/local/api/session/${session}/prompt`, { text })
  const count = async () => (await app.state()).threads.length
  const start = await count()
  await send("REPEAT start")
  await until(() => seenByModel("ask the user whether to continue"), "the budget to run out")
  assert.equal((await count()) - start, 2)
})

test("a report is never the answer to an earlier message", () => {
  const said = (text) => ({ type: "assistant", content: [{ type: "text", text }] })
  assert.equal(lastText([{ type: "idle" }, { type: "user" }, said("old")]), "")
  assert.equal(lastText([said("new"), { type: "user" }, said("old")]), "new")
})

test("a long report keeps its conclusion", () => {
  const text = threadReport({ id: "t", title: "t", status: "review" }, `${"x".repeat(20_000)} CONCLUSION: tests fail`)
  assert.match(text, /characters left out/)
  assert.match(text, /CONCLUSION: tests fail/)
})
