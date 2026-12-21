// Gives the coordinator its tools. Each call goes to the hub, which checks which session is asking.
// Shell commands run by agents inherit this process's environment, so the token is moved out of it. OpenCode loads
// this file again for every folder, so the values have to outlive the module.
const shared = (globalThis[Symbol.for("switchyard")] ??= {
  hub: process.env.SWITCHYARD_HUB,
  token: process.env.SWITCHYARD_TOOL_TOKEN,
})
delete process.env.SWITCHYARD_TOOL_TOKEN
const { hub, token } = shared

const text = (description) => ({ type: "string", description })
const thread_id = text("The thread's id, such as thr_0a1b2c3d4e5f")

const tools = [
  ["list_threads", "List this project's threads, with status and branch. Resolved ones are left out unless include_resolved is true; include them before you say that some work or branch does not exist.", { include_resolved: { type: "boolean" } }, []],
  [
    "start_thread",
    "Start a new agent thread with its own context and, in a git repository, its own worktree and branch. Returns at once; you receive a <thread-report> when it finishes.",
    {
      title: text("Short name shown to the user"),
      brief: text("Complete, self-contained instructions. The thread cannot see this conversation."),
      machine: text("Machine id from list_machines. Leave out for the project's own machine."),
      directory: text("Absolute path of the project on that machine. Needed only with another machine."),
      model: text("provider/model to use instead of the project's default, only if the user asked for one"),
    },
    ["title", "brief"],
  ],
  [
    "message_thread",
    "Send a follow-up to an existing thread, which keeps its context. A running thread sees it at its next step.",
    { thread_id, message: text("The message") },
    ["thread_id", "message"],
  ],
  ["read_thread", "Read the recent transcript of a thread, with shortened tool output. Use it to check what a report claims.", { thread_id }, ["thread_id"]],
  ["stop_thread", "Stop a running or queued thread.", { thread_id }, ["thread_id"]],
  ["resolve_thread", "Mark a thread as done and hide it from list_threads. Its branch is kept, but not merged.", { thread_id }, ["thread_id"]],
  ["list_machines", "List the computers threads can run on.", {}, []],
  [
    "remember",
    "Save a durable fact, decision or preference to project memory, which every new thread receives.",
    { text: text("One self-contained fact") },
    ["text"],
  ],
]

export default {
  id: "switchyard",
  async setup(ctx) {
    if (!hub || !token) throw new Error("Switchyard's plugin only works in the OpenCode server that Switchyard starts")
    // With this server's password a command could approve its own requests.
    await ctx.shell.hook("create.before", (event) => {
      for (const name of new Set([...Object.keys(process.env), ...Object.keys(event.env)]))
        if (/^SWITCHYARD_|^OPENCODE_(PASSWORD|API_KEY|CONFIG_CONTENT)$/.test(name)) event.env[name] = undefined
    })
    await ctx.tool.transform((editor) => {
      for (const [name, description, properties, required] of tools)
        editor.add({
          name,
          description,
          input: { type: "object", properties, required, additionalProperties: false },
          options: { permission: "switchyard", codemode: false },
          async execute(input, context) {
            const res = await fetch(`${hub}/internal/tool`, {
              method: "POST",
              headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
              body: JSON.stringify({ sessionID: context.sessionID, name, input }),
              signal: AbortSignal.timeout(60_000),
            })
            const body = await res.json()
            if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`)
            return { content: JSON.stringify(body.result, null, 2) }
          },
        })
    })
  },
}
