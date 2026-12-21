import test, { before, after } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { opencodeBinary } from "../src/machine.js"
import { startApp, makeRepo, until, fakeConfig, freePort } from "./helpers.js"

// A second OpenCode server with its own home folder stands in for another computer.
let app, remote, url, repo
const password = "remote-password"
const startRemote = async () => {
  const home = path.join(app.home, "remote-home")
  fs.mkdirSync(home, { recursive: true })
  remote = spawn(opencodeBinary(), ["serve", "--port", new URL(url).port], {
    cwd: home,
    env: { PATH: process.env.PATH, HOME: home, OPENCODE_PASSWORD: password, OPENCODE_CONFIG_CONTENT: JSON.stringify(fakeConfig(app.model)) },
    stdio: "ignore",
  })
  const headers = { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` }
  await until(() => fetch(`${url}/api/info`, { headers }).then((r) => r.ok, () => false), "the remote server")
}
const stopRemote = () => new Promise((r) => (remote.once("exit", r), remote.kill("SIGTERM")))
before(async () => {
  app = await startApp()
  url = `http://127.0.0.1:${await freePort()}`
  repo = makeRepo(path.join(app.home, "remote-repo"))
  await startRemote()
})
after(async () => {
  await stopRemote()
  await app.close()
})

test("a thread runs on another machine, survives a dropped connection and reports back", async () => {
  await assert.rejects(app.api("POST", "/api/machines", { name: "Box", url, password: "wrong" }), /502/)
  const { id: machine } = await app.api("POST", "/api/machines", { name: "Box", url, password })
  const local = makeRepo(path.join(app.home, "local-repo"))
  const { id } = await app.api("POST", "/api/projects", { name: "Two machines", directory: local })
  await assert.rejects(app.api("POST", `/api/projects/${id}/threads`, { title: "x", brief: "x", machine }), /folder/)

  const thread = await app.api("POST", `/api/projects/${id}/threads`, { title: "far", brief: "RUN echo remote > far.txt", machine, directory: repo })
  const find = async () => (await app.state()).threads.find((t) => t.id === thread.id)
  const waiting = await until(async () => {
    const t = await find()
    return t.status === "waiting" && t
  }, "the remote approval")
  assert.ok(waiting.directory.startsWith(path.join(app.home, "remote-home")), `it works on the other machine, not in ${JSON.stringify(waiting)}`)
  const request = (await app.state()).permissions.find((p) => p.threadID === thread.id)
  await app.api("POST", `/api/threads/${thread.id}/permissions/${request.id}`, { decision: "once" })
  await until(async () => (await find()).status === "review", "the remote report")
  assert.equal(fs.readFileSync(path.join(waiting.directory, "far.txt"), "utf8"), "remote\n")

  const online = async () => (await app.state()).machines.find((m) => m.id === machine).online
  await stopRemote()
  await until(async () => !(await online()), "the machine to show as offline")
  await startRemote()
  await until(online, "the machine to reconnect")
  await app.api("POST", `/api/threads/${thread.id}/messages`, { text: "still there?" })
  await until(async () => /THREAD DONE/.test((await find()).report), "a report after reconnecting")
})

test("secrets of other machines are never sent to the browser", async () => {
  assert.equal(JSON.stringify(await app.state()).includes(password), false)
})
