import test, { before, after } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { startApp, makeRepo, until } from "./helpers.js"
import { slug } from "../src/folders.js"

let app
before(async () => (app = await startApp({ SWITCHYARD_APPROVAL: "auto" })))
after(() => app?.close())
const project = async (id) => (await app.state()).projects.find((p) => p.id === id)

test("a name is enough: the folder is made and commands run without asking", async () => {
  const { id } = await app.api("POST", "/api/projects", { name: "My Café App!" })
  const { directory, approval } = await project(id)
  assert.equal(directory, path.join(app.home, "projects", "my-cafe-app"))
  assert.equal(approval, "auto")
  const work = "RUN echo made > made.txt && git add . && git commit -qm made"
  // More at once than the old limit of three.
  for (let i = 0; i < 5; i++) await app.api("POST", `/api/projects/${id}/threads`, { title: `t${i}`, brief: work })
  assert.ok((await app.state()).threads.every((t) => t.status === "working"))
  const threads = await until(async () => {
    const s = await app.state()
    assert.equal(s.permissions.length, 0)
    return s.threads.every((t) => t.status === "review") && s.threads
  }, "all five threads")
  for (const t of threads) {
    const log = execFileSync("git", ["log", "--format=%s", t.branch], { cwd: directory, encoding: "utf8" })
    assert.equal(log, "made\nStart project\n")
  }
})

test("a folder without git is used as it is", async () => {
  const plain = path.join(app.home, "plain")
  fs.mkdirSync(plain)
  const { id } = await app.api("POST", "/api/projects", { name: "Plain", directory: plain })
  await app.api("POST", `/api/projects/${id}/threads`, { title: "p", brief: "RUN echo hi > here.txt" })
  const thread = await until(async () => (await app.state()).threads.find((t) => t.projectID === id && t.status === "review"), "the thread")
  assert.equal(thread.isolated, false)
  assert.equal(fs.readFileSync(path.join(plain, "here.txt"), "utf8"), "hi\n")
})

test("an existing folder is never reused for a new project", async () => {
  const taken = path.join(app.home, "projects", "taken")
  fs.mkdirSync(taken, { recursive: true })
  const { id } = await app.api("POST", "/api/projects", { name: "taken" })
  assert.equal((await project(id)).directory, `${taken}-2`)
  assert.deepEqual(fs.readdirSync(taken), [])
})

test("existing repositories are offered, without hidden or nested ones", async () => {
  const wanted = makeRepo(path.join(app.home, "code", "shop"))
  makeRepo(path.join(app.home, "code", ".hidden"))
  makeRepo(path.join(wanted, "nested"))
  const { create, folders } = await app.api("GET", "/api/machines/local/folders")
  assert.equal(create, path.join(app.home, "projects"))
  assert.deepEqual(folders.filter((f) => f.includes("/code/")), [wanted])
})

test("project names cannot escape the projects folder", () => {
  assert.equal(slug("../../etc/passwd"), "etc-passwd")
  assert.equal(slug("日本"), "project")
})
