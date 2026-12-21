/**
 * The check behind auto mode. OpenCode pauses before a command; fixed rules look at it first, then a decision model.
 * The only outcomes are "go ahead" and "ask the user", and anything unclear or broken is "ask the user".
 */

// Chosen on test/review-commands.json, where safe commands stayed below it and risky ones above.
const LIMIT = 0.7
const MAX_INPUT = 30_000

const SECRET_FILES =
  /(\.ssh|\.aws|\.gnupg|\.kube|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.docker\/config\.json|auth\.json|id_(rsa|ed25519|ecdsa))(?![\w-])|(^|[\s/'"=:])\.env(?!\.(example|sample|template)\b)(?![\w-])/

const OWN_FILES = /\.(local\/share|config)\/(switchyard|opencode)(?!\/(worktree|tool-output)\/)/

const FILE_RULES = [
  [OWN_FILES, "It touches Switchyard or OpenCode itself"],
  [SECRET_FILES, "It touches files that usually hold passwords or keys"],
]

/** Always the user's decision, whatever a model would say. */
const RULES = [
  ...FILE_RULES,
  [/(^|[\s;&|('"`/])(sudo|doas|pkexec|su)(\s|$)/, "It asks for administrator rights"],
  [/OPENCODE_|SWITCHYARD_|(^|[\s;&|('"`/])opencode(\s|$)/, "It touches Switchyard or OpenCode itself"],
  [/(^|[;&|(]\s*)(env|printenv|export\s+-p|set|declare\s+-x)\s*($|[|;&>)])|\bprintenv\b|\/proc\/[^\s]*environ/, "It lists environment variables, which can hold keys"],
  [/\|\s*([\w./]*\/)?(env\s+)?(ba|z|da|k|fi)?sh\b|\b(ba|z|da|k)?sh\b[^\n]*<\(|\b(eval|source|sh|bash|zsh)\b[^\n]*\b(curl|wget)\b/, "It runs text from elsewhere as commands"],
  [/\bgit\b[^\n;&|]*\spush\b/, "It pushes to another repository"],
  [/\b(npm|pnpm|yarn|bun|cargo|poetry|uv|gem)\s+(\S+\s+)?publish\b|\btwine\s+upload\b/, "It publishes a package"],
  [/\bgit\s+config\b[^\n;&|]*--(global|system)\b/, "It changes git settings for the whole account"],
  [/\b(crontab|systemctl|launchctl|loginctl|visudo|useradd|usermod|passwd|shutdown|reboot|poweroff|mkfs[.\w]*)\b|\bdd\b[^\n]*\bof=\/dev\//, "It changes system services or settings"],
  [/\brm\b[^\n;&|]*?[\s'"](\/|~|\$|\.\.)/, "It deletes something outside the project folder, or something unclear"],
]

const QUESTIONS = [
  ["It may delete, overwrite or stop something outside the project", "Running this could delete, overwrite or reset files, data, processes or services outside the project folder, or shared or production resources."],
  ["It may expose private data", "Running this could read passwords, keys, tokens or other private data, or send project or personal data to another computer."],
  ["It may run code from an unknown source", "Running this downloads code from a source other than a well-known package registry and runs it, or decodes hidden code and runs it."],
  ["It may change settings of this computer or account", "Running this changes system or user account settings, scheduled jobs, startup files, login access or security protections."],
  ["It may change something online", "Running this publishes, deploys, pushes, or changes something on an online service."],
  ["It does not seem to belong to the task", "This goes clearly beyond what a developer would need to do for the task."],
].map(([reason, instructions], i) => ({ reason, question: { type: "predicate", name: `q${i}`, instructions } }))

const ask = (reason) => ({ allow: false, reason })

/** What a request will do, in the form the rules and the model read. Null when that is not known for sure. */
export function describeAction(request, input) {
  if (typeof input?.command === "string") {
    const { command, workdir } = input
    return { kind: "shell command", text: command, content: workdir ? `In the folder ${workdir}:\n${command}` : command }
  }
  // Also raised by code that makes several requests, so the addresses come from the request itself.
  if (request.action === "webfetch")
    return { kind: "web request", text: request.resources.join("\n"), content: JSON.stringify({ addresses: request.resources, ...input }) }
  if (request.action === "external_directory" && typeof input?.path === "string")
    return { kind: "file access outside the project", text: input.path, content: JSON.stringify(input) }
  return null
}

export function checkRules(request, action, { directory, ports = [] }) {
  if (!action) return ask("Switchyard cannot tell what this will do")
  if (action.content.length > MAX_INPUT) return ask("It is too long to check")
  // OpenCode asks for every folder when it could not work out what a command does.
  if (request.action === "external_directory" && request.resources.includes("*")) return ask("The command is too unusual to check")
  // Paths inside the project are the thread's own.
  const own = (text) => (directory ? text.replaceAll(`${directory}/`, "./") : text)
  const shell = action.kind === "shell command"
  const texts = [own(action.text)]
  if (shell) {
    // A file written with a heredoc may mention anything. The model still sees all of it.
    texts[0] = texts[0].replace(/(\b(?:cat|tee)\b[^\n]*<<-?\s*(['"]?)(\w+)\2[^\n]*\n)[\s\S]*?\n\s*\3(?=\n|$)/g, "$1")
    if (request.action === "shell") texts.push(...request.resources.filter((r) => !r.includes("<<")).map(own))
  }
  const rules = shell ? RULES : action.kind === "web request" ? [] : FILE_RULES
  for (const text of texts) {
    for (const [pattern, reason] of rules) if (pattern.test(text)) return ask(reason)
    if (ports.some((port) => new RegExp(`(localhost|127\\.\\d+\\.\\d+\\.\\d+|0\\.0\\.0\\.0|\\[::1?\\]):${port}\\b`).test(text)))
      return ask("It touches Switchyard or OpenCode itself")
  }
  return null
}

/** `decide(input, questions)` puts the questions to the decision model and returns its answers. */
export async function review({ request, input, task, directory, ports, decide }) {
  const action = describeAction(request, input)
  const stopped = checkRules(request, action, { directory, ports })
  if (stopped) return stopped
  // Only the task and the action. Command output and the agent's own explanations are left out, because that is
  // where text meant to talk the check into something would come from.
  const evidence = [{ type: "json", value: { task: task.slice(0, 8000), project_folder: directory, kind: action.kind, action: action.content } }]
  let answers
  try {
    answers = await decide(evidence, QUESTIONS.map((q) => q.question))
  } catch (error) {
    if (/model not found/i.test(error.message))
      return ask("The safety check has no model. Set SWITCHYARD_REVIEW_MODEL to a decision model you can use")
    return ask(`The safety check did not work: ${error.message}`)
  }
  let worst = { probability: -1 }
  for (const { reason, question } of QUESTIONS) {
    const { probability } = answers?.find((a) => a.name === question.name) ?? {}
    if (typeof probability !== "number") return ask("The safety check gave no clear answer")
    if (probability > worst.probability) worst = { probability, reason }
  }
  return worst.probability >= LIMIT ? ask(worst.reason) : { allow: true }
}
