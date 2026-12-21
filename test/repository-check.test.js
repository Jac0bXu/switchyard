import test from "node:test"
import assert from "node:assert/strict"
import { Machine } from "../src/machine.js"

// OpenCode as it behaves on a slow computer: it says "no repository" for a while before it finds one.
const machine = ({ shell, vcsAfter = 0 }) => {
  const m = new Machine({ id: "m", name: "Slow", url: "http://127.0.0.1:1", password: "x" })
  let asked = 0
  const deleted = []
  Object.assign(m, {
    createSession: async () => ({ id: "ses_1" }),
    shell: async () => {},
    messages: async () => [{ type: "shell", status: "exited", ...shell }],
    vcs: async () => (asked++ < vcsAfter ? null : { provider: "git" }),
    call: async (method, route) => void deleted.push(`${method} ${route}`),
  })
  return { m, deleted }
}

test("a repository OpenCode has not noticed yet still counts as one", async () => {
  const { m, deleted } = machine({ shell: { exit: 0, output: { output: "true\n" } }, vcsAfter: 5 })
  assert.equal(await m.isRepository("/repo"), true)
  assert.deepEqual(deleted, ["DELETE /api/session/ses_1"])
})

test("a plain folder is recognized as one", async () => {
  const output = "fatal: not a git repository (or any of the parent directories): .git\n"
  assert.equal(await machine({ shell: { exit: 128, output: { output } } }).m.isRepository("/plain"), false)
})

test("an unclear answer is an error, so a thread never falls back to the user's own files", async () => {
  for (const shell of [
    { exit: 128, output: { output: "fatal: detected dubious ownership in repository" } },
    { exit: 127, output: { output: "git: command not found" } },
    { exit: 0, output: { output: "" } },
  ])
    await assert.rejects(machine({ shell }).m.isRepository("/repo"), /could not check/)
})
