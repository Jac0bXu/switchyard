import http from "node:http"

/** An OpenAI-compatible model that follows a script, so tests run the real OpenCode without a key or cost. */
export function fakeModel() {
  const requests = []
  const decisions = []
  const server = http.createServer(async (req, res) => {
    let raw = ""
    for await (const chunk of req) raw += chunk
    if (req.url.endsWith("/systemone")) {
      // The decision model behind auto mode: worried about anything that says RISKY.
      const { state, questions, model } = JSON.parse(raw)
      decisions.push(state)
      const noul = JSON.stringify(state).includes("RISKY") ? 0.95 : 0.05
      const answers = Object.fromEntries(Object.keys(questions).map((name) => [name, { type: "noul", noul }]))
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ model, answers }))
    }
    if (!req.url.endsWith("/chat/completions")) return res.writeHead(404).end("{}")
    const body = JSON.parse(raw)
    requests.push(body)
    const step = script(body)
    if (step.delay) await new Promise((r) => setTimeout(r, step.delay))
    const delta = step.tool
      ? { role: "assistant", tool_calls: [{ index: 0, id: `call_${requests.length}`, type: "function", function: { name: step.tool, arguments: JSON.stringify(step.args) } }] }
      : { role: "assistant", content: step.text }
    const base = { id: `chat_${requests.length}`, object: "chat.completion.chunk", created: 1, model: body.model }
    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    if (!body.stream) {
      res.writeHead(200, { "content-type": "application/json" })
      return res.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: delta, finish_reason: step.tool ? "tool_calls" : "stop" }], usage }))
    }
    res.writeHead(200, { "content-type": "text/event-stream" })
    if (step.thinking) {
      for (const word of step.thinking.split(/(?<= )/)) {
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", reasoning_content: word }, finish_reason: null }] })}\n\n`)
        await new Promise((r) => setTimeout(r, 60))
      }
    }
    for (const chunk of [
      { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: step.tool ? "tool_calls" : "stop" }], usage },
    ])
      res.write(`data: ${JSON.stringify(chunk)}\n\n`)
    res.end("data: [DONE]\n\n")
  })
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}/v1`, requests, decisions, close: () => (server.close(), server.closeAllConnections()) })),
  )
}

const textOf = (m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((c) => c.text ?? "").join("\n"))

function script(body) {
  const last = body.messages.at(-1)
  const text = textOf(last)
  const coordinator = body.tools?.some((t) => t.function.name === "start_thread")
  if (JSON.stringify(last).includes("input_audio")) return { text: " add a login page " }
  // Keeps starting threads until a tool refuses.
  const repeat = coordinator && body.messages.findLast((m) => m.role === "user" && !textOf(m).includes("<thread-report"))
  if (repeat && textOf(repeat).includes("REPEAT") && !text.includes("ask the user") && !text.includes("<thread-report"))
    return { tool: "start_thread", args: { title: "again", brief: "say hi" } }
  if (last.role === "tool") return { text: coordinator ? `TOOL SAID ${text}` : `WORK DONE ${text}` }
  if (coordinator) {
    if (text.includes("<thread-report")) return { text: "REPORT RECEIVED" }
    const start = /START (\S+) (.+)/.exec(text)
    if (start) return { tool: "start_thread", args: { title: start[1], brief: start[2] } }
    const remember = /REMEMBER (.+)/.exec(text)
    if (remember) return { tool: "remember", args: { text: remember[1] } }
    if (text.includes("THINK")) return { thinking: "Let me weigh the options for this page. ".repeat(12), text: "DECIDED" }
    return { text: "HELLO" }
  }
  const run = /RUN (.+)/.exec(text)
  if (run) return { tool: "shell", args: { command: run[1], description: "test command" } }
  const code = /EXEC (.+)/.exec(text)
  if (code && last.role === "user") return { tool: "execute", args: { code: code[1] } }
  if (text.includes("THINK")) return { thinking: "Let me weigh the options for this page. ".repeat(12), text: "DECIDED" }
  if (text.includes("SLOW")) return { delay: 4000, text: "SLOW DONE" }
  return { text: "THREAD DONE" }
}
