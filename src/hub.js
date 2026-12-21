import { EventEmitter } from "node:events"
import path from "node:path"
import { Machine, MachineError } from "./machine.js"
import { newID } from "./store.js"
import { createRepository, findRepositories } from "./folders.js"
import { review } from "./review.js"
import {
  COORDINATOR_PERMISSIONS,
  projectContext,
  threadBrief,
  threadPermissions,
  threadReport,
} from "./prompts.js"

export class UserError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

const RUNNING = new Set(["working", "waiting"])
const OUTCOME = { succeeded: "review", failed: "failed", interrupted: "stopped" }
const now = () => Date.now()
// Threads from before this was recorded count as briefed once they were sent anything.
const wasBriefed = (thread) => thread.briefed ?? Boolean(thread.prompted)

const requireText = (value, label, max) => {
  if (typeof value !== "string" || !value.trim()) throw new UserError(`${label} is required`)
  if (value.length > max) throw new UserError(`${label} is too long (limit ${max} characters)`)
  return value.trim()
}

export const parseModel = (ref) => {
  if (!ref) return undefined
  const match = /^([^/#]+)\/([^#]+)(?:#(.+))?$/.exec(ref)
  if (!match) throw new UserError(`Model "${ref}" must look like provider/model, for example opencode-go/kimi-k3`)
  return { providerID: match[1], id: match[2], ...(match[3] ? { variant: match[3] } : {}) }
}

export const lastText = (messages) => {
  // Newest first. Only the text of the final assistant message is the report, and never one from an earlier turn.
  const asked = messages.findIndex((m) => m.type === "user")
  const last = messages.slice(0, asked < 0 ? undefined : asked).find((m) => m.type === "assistant" && m.content.some((c) => c.type === "text" && c.text.trim()))
  return last ? last.content.filter((c) => c.type === "text").map((c) => c.text).join("\n").trim() : ""
}

/**
 * Projects, threads and the coordinator. Emits "state" when anything listed by snapshot() changed. Conversations are
 * not part of it: the browser reads those from OpenCode itself (see proxy.js).
 */
export class Hub extends EventEmitter {
  constructor({ store, local, defaults, home, projectsDir, ports }) {
    super()
    this.setMaxListeners(0)
    this.store = store
    this.local = local
    this.defaults = defaults
    this.home = home
    this.projectsDir = projectsDir
    this.ports = ports
    this.reviews = new Map()
    this.machines = new Map([[local.id, local]])
    for (const m of store.data.machines) this.machines.set(m.id, new Machine(m))
    this.permissions = new Map()
    this.locks = new Map()
    this.started = now()
    this.stopping = false
  }

  get projects() {
    return this.store.data.projects
  }
  get threads() {
    return this.store.data.threads
  }

  start() {
    for (const machine of this.machines.values()) this.watch(machine)
    this.timer = setInterval(() => {
      for (const m of this.machines.values()) if (m.online) this.reconcile(m)
    }, 30_000)
    this.timer.unref()
  }

  stop() {
    this.stopping = true
    clearInterval(this.timer)
    for (const m of this.machines.values()) m.stop()
  }

  watch(machine) {
    machine.listen({
      onChange: () => this.emit("state"),
      onConnect: () => this.reconcile(machine),
      onEvent: (event) => this.onEvent(machine, event),
    })
  }

  changed() {
    this.store.save()
    this.emit("state")
  }

  /** Runs work on one key strictly in order, so events and requests never interleave on a thread. */
  serial(key, work) {
    const run = (this.locks.get(key) ?? Promise.resolve()).then(work)
    const tail = run.catch(() => {})
    this.locks.set(key, tail)
    tail.then(() => this.locks.get(key) === tail && this.locks.delete(key))
    return run
  }

  project(id) {
    const found = this.projects.find((p) => p.id === id)
    if (!found) throw new UserError("Project not found", 404)
    return found
  }

  thread(id, projectID) {
    const found = this.threads.find((t) => t.id === id && (!projectID || t.projectID === projectID))
    if (!found) throw new UserError(`Thread ${id} not found`, 404)
    return found
  }

  machine(id) {
    const found = this.machines.get(id)
    if (!found) throw new UserError(`Machine ${id} not found`, 404)
    return found
  }

  snapshot() {
    return {
      projects: this.projects,
      // Sent to every browser at every change, so texts nobody sees there are left out or shortened.
      threads: this.threads.map(({ brief, reported, pending, report, changes, ...t }) =>
        t.status === "resolved" ? t : { ...t, changes, report: report && shorten(report, 2000) },
      ),
      machines: [...this.machines.values()].map((m) => ({
        id: m.id,
        name: m.name,
        url: m.id === "local" ? null : m.url,
        online: m.online,
        error: m.error,
      })),
      permissions: [...this.permissions.values()],
      defaults: this.defaults,
    }
  }

  // --- machines ---

  async addMachine({ name, url, password, headers }) {
    let parsed
    try {
      parsed = new URL(requireText(url, "Address", 500))
    } catch (error) {
      throw error instanceof UserError ? error : new UserError("Address must be a full URL")
    }
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback))
      throw new UserError("Use an https:// address. Plain http is only allowed for localhost, for example an SSH tunnel.")
    if (headers && (typeof headers !== "object" || Object.values(headers).some((v) => typeof v !== "string")))
      throw new UserError("Headers must be an object of strings")
    const record = {
      id: newID("mac"),
      name: requireText(name, "Name", 80),
      url: parsed.origin + parsed.pathname.replace(/\/+$/, ""),
      password: requireText(password, "Password", 500),
      headers: headers ?? {},
    }
    const machine = new Machine(record)
    await machine.info()
    this.store.data.machines.push(record)
    this.machines.set(record.id, machine)
    this.watch(machine)
    this.changed()
    return { id: record.id }
  }

  removeMachine(id) {
    if (id === "local") throw new UserError("The local machine cannot be removed")
    const machine = this.machine(id)
    if (this.threads.some((t) => t.machineID === id && (RUNNING.has(t.status) || t.status === "queued")))
      throw new UserError("Stop this machine's running threads first")
    if (this.projects.some((p) => p.machineID === id)) throw new UserError("A project still uses this machine")
    machine.stop()
    this.machines.delete(id)
    this.store.data.machines = this.store.data.machines.filter((m) => m.id !== id)
    this.changed()
  }

  // --- projects ---

  settings(input, current) {
    const next = { ...current }
    if (input.name !== undefined) next.name = requireText(input.name, "Name", 120)
    if (input.instructions !== undefined) {
      if (typeof input.instructions !== "string" || input.instructions.length > 16_000)
        throw new UserError("Instructions are limited to 16,000 characters")
      next.instructions = input.instructions
    }
    for (const key of ["coordinatorModel", "threadModel"])
      if (input[key]) {
        parseModel(input[key])
        next[key] = input[key]
      }
    if (input.approval !== undefined) {
      if (!["ask", "auto"].includes(input.approval)) throw new UserError("Approval must be ask or auto")
      next.approval = input.approval
    }
    return next
  }

  async createProject(input) {
    const project = this.settings(
      { ...this.defaults, ...input },
      { id: newID("prj"), instructions: "", memory: [], budgetUsed: 0, created: now() },
    )
    project.machineID = input.machineID ?? "local"
    const machine = this.machine(project.machineID)
    if (input.directory) {
      const directory = requireText(input.directory, "Folder", 1000)
      if (!path.posix.isAbsolute(directory)) throw new UserError("Folder must be a full path on the chosen machine")
      // Confirms the folder exists there before anything is saved.
      project.directory = (await machine.location(directory)).directory
      await this.checkFolder(machine, project.directory)
    } else if (machine !== this.local) throw new UserError(`Choose a folder on "${machine.name}"`)
    await Promise.all([this.checkModel(this.local, project.coordinatorModel), this.checkModel(machine, project.threadModel)])
    project.sessionID = await this.createCoordinator(project)
    project.directory ??= await createRepository(this.projectsDir, project.name).catch((error) => {
      throw new UserError(`Could not create a folder for the project: ${(error.stderr || error.message).trim()}`)
    })
    await this.syncContext(project)
    this.projects.push(project)
    this.changed()
    return { id: project.id }
  }

  async createCoordinator(project) {
    const session = await this.local.createSession({
      title: `Coordinator: ${project.name}`,
      agent: "coordinator",
      model: parseModel(project.coordinatorModel),
      location: { directory: this.local.dir },
      permissions: COORDINATOR_PERMISSIONS,
      metadata: { switchyard: { project: project.id } },
    })
    return session.id
  }

  /** Says early that threads could not get their own copy of a repository. */
  async checkFolder(machine, directory) {
    await machine.ready(directory)
    if (!(await machine.isRepository(directory))) return
    const { output } = await machine.run(
      directory,
      'test -z "$(git rev-parse --show-prefix)" || echo "TOP $(git rev-parse --show-toplevel)"; git rev-parse -q --verify HEAD >/dev/null || echo NO-COMMITS',
    )
    const [, top] = /^TOP (.+)$/m.exec(output) ?? []
    if (top) throw new UserError(`This folder is inside a git repository. Choose the repository's own folder: ${top}`)
    if (/^NO-COMMITS$/m.test(output)) throw new UserError("This git repository has no commits yet, so threads cannot copy it. Make a first commit, then try again.")
  }

  /** Says early that a model cannot be used, which mostly means that nobody has signed in to OpenCode yet. */
  async checkModel(machine, ref) {
    const { providerID, id } = parseModel(ref) ?? {}
    if (!id) return
    // Shortly after a start OpenCode lists only some models, so one that is missing gets a few more chances.
    for (let i = 0; i < 12; i++) {
      if (i) await new Promise((r) => setTimeout(r, 500))
      // When the list cannot be read, the first message will show whether the model works.
      const models = await machine.models(machine.dir).catch(() => null)
      if (!models || models.some((m) => m.providerID === providerID && m.id === id)) return
    }
    throw new UserError(
      `The model ${ref} is not available on "${machine.name}". Choose another one, or sign in there: run npx opencode, then /connect.`,
    )
  }

  async updateProject(id, input) {
    const project = this.project(id)
    const next = this.settings(input, project)
    const modelChanged = next.coordinatorModel !== project.coordinatorModel
    const approvalChanged = next.approval !== project.approval
    if (modelChanged) await this.checkModel(this.local, next.coordinatorModel)
    if (next.threadModel !== project.threadModel) await this.checkModel(this.machine(project.machineID), next.threadModel)
    Object.assign(project, next)
    if (modelChanged && project.coordinatorModel)
      await this.local.call("POST", `/api/session/${project.sessionID}/model`, {
        body: { model: parseModel(project.coordinatorModel) },
      })
    if (approvalChanged)
      for (const t of this.threads.filter((t) => t.projectID === id && t.sessionID && RUNNING.has(t.status)))
        await this.machine(t.machineID).setPermissions(t.sessionID, threadPermissions(project.approval))
    await this.syncContext(project)
    this.changed()
    this.pump(project)
  }

  /** Forgets the project here. Folders, branches and OpenCode's own session history are left alone. */
  removeProject(id) {
    const project = this.project(id)
    if (this.threads.some((t) => t.projectID === id && RUNNING.has(t.status)))
      throw new UserError("Stop this project's running threads first")
    this.store.data.projects = this.projects.filter((p) => p !== project)
    this.store.data.threads = this.threads.filter((t) => t.projectID !== id)
    this.changed()
  }

  /** Folders to offer for a new project. New ones can be made only on this computer. */
  async folders(machineID) {
    const machine = this.machine(machineID)
    if (machine === this.local) return { create: this.projectsDir, folders: await findRepositories(this.home) }
    const known = await machine.call("GET", "/api/project")
    return { create: null, folders: known.filter((p) => p.vcs && p.canonical !== "/").map((p) => p.canonical).sort() }
  }

  syncContext(project) {
    return this.local.setInstructions(project.sessionID, "project", projectContext(project))
  }

  async say(projectID, text) {
    const project = this.project(projectID)
    const message = requireText(text, "Message", 100_000)
    // Each message from the user renews what the coordinator may do on its own.
    const sent = await this.local.prompt(project.sessionID, this.local.dir, { text: message })
    project.budgetUsed = 0
    project.budgetMark = sent?.data?.id
    delete project.budgetPending
    this.changed()
  }

  async forget(projectID, memoryID) {
    const project = this.project(projectID)
    project.memory = project.memory.filter((m) => m.id !== memoryID)
    await this.syncContext(project)
    this.changed()
  }

  // --- threads ---

  startThread(projectID, input) {
    const project = this.project(projectID)
    const machineID = input.machine || project.machineID
    const machine = this.machine(machineID)
    if (machineID !== project.machineID && !input.directory)
      throw new UserError(`Give the project's folder on "${machine.name}" too, because it can differ between machines`)
    if (input.directory && !path.posix.isAbsolute(input.directory)) throw new UserError("Folder must be an absolute path")
    const model = input.model || project.threadModel
    parseModel(model)
    const thread = {
      id: newID("thr"),
      projectID,
      machineID,
      title: requireText(input.title, "Title", 120),
      brief: requireText(input.brief, "Brief", 100_000),
      base: input.directory || project.directory,
      model,
      status: "queued",
      isolated: false,
      briefed: false,
      created: now(),
      updated: now(),
    }
    this.threads.push(thread)
    this.changed()
    this.pump(project)
    return thread
  }

  /** Starts queued threads. There is no limit unless SWITCHYARD_MAX_THREADS sets one. */
  pump(project) {
    const mine = this.threads.filter((t) => t.projectID === project.id)
    let free = (this.defaults.maxThreads || Infinity) - mine.filter((t) => RUNNING.has(t.status)).length
    for (const thread of mine) {
      if (free <= 0) return
      if (thread.status !== "queued") continue
      free--
      this.set(thread, { status: "working" })
      this.serial(thread.id, () => this.launch(project, thread)).catch((error) => this.fail(project, thread, error))
    }
  }

  async launch(project, thread) {
    if (thread.status !== "working") return
    const machine = this.machine(thread.machineID)
    if (!thread.sessionID) {
      let directory = thread.base
      await machine.ready(directory)
      // After a restart in the middle of this, the worktree is already there.
      if (thread.isolated) directory = thread.directory
      else if (await machine.isRepository(directory)) {
        const { project: repo } = await machine.location(directory)
        thread.from = (await machine.vcs(directory))?.branch?.current
        thread.branch = `switchyard/${thread.id.slice(4)}`
        directory = (
          await machine.createWorktree({
            projectID: repo.id,
            from: thread.base,
            name: thread.id.replace("_", "-"),
          })
        ).directory
        thread.isolated = true
      }
      thread.directory = directory
      this.changed()
      const session = await machine.createSession({
        title: thread.title,
        agent: "build",
        model: parseModel(thread.model),
        location: { directory },
        permissions: threadPermissions(project.approval),
        metadata: { switchyard: { project: project.id, thread: thread.id } },
      })
      if (thread.isolated) {
        // New worktrees have no branch. The name is generated here, so it is safe in a command.
        await machine.shell(session.id, `git switch -c ${thread.branch} || git switch ${thread.branch}`)
        await this.confirmBranch(machine, thread)
      }
      await machine.setInstructions(session.id, "project", projectContext(project, thread))
      thread.sessionID = session.id
      this.changed()
    } else {
      await this.checkWorktree(machine, thread)
      await this.refresh(thread)
    }
    // Stop may have been pressed while the worktree was being made.
    if (thread.status !== "working") return
    const text = [!wasBriefed(thread) && threadBrief(thread), thread.pending].filter(Boolean).join("\n\n")
    thread.briefed ??= wasBriefed(thread)
    thread.prompted = now()
    await machine.prompt(thread.sessionID, thread.directory, { text })
    thread.briefed = true
    delete thread.pending
    this.changed()
  }

  /** People remove worktrees to clean up, and OpenCode would then run the thread without a folder. */
  async checkWorktree(machine, thread) {
    // Asks the computer itself. OpenCode can remember a folder that is gone.
    if (!thread.isolated) return
    const { output } = await machine.run(thread.base, `test -d '${thread.directory.replaceAll("'", "'\\''")}' || echo GONE`)
    if (output === "GONE") throw new UserError(`Its folder ${thread.directory} was removed. Start a new thread, and name the branch ${thread.branch} in its task if the work should go on.`)
  }

  /** The project may have changed since the thread last ran. */
  async refresh(thread) {
    const project = this.project(thread.projectID)
    const machine = this.machine(thread.machineID)
    await machine.setPermissions(thread.sessionID, threadPermissions(project.approval))
    await machine.setInstructions(thread.sessionID, "project", projectContext(project, thread))
  }

  async confirmBranch(machine, thread) {
    for (let i = 0; i < 40; i++) {
      if ((await machine.vcs(thread.directory))?.branch?.current === thread.branch) return
      await new Promise((r) => setTimeout(r, 250))
    }
    throw new Error(`Could not create the branch ${thread.branch}`)
  }

  fail(project, thread, error) {
    // Shutting down breaks whatever was under way. It is picked up again after the restart.
    if (this.stopping) return
    console.error(`Thread ${thread.id}:`, error.message)
    this.set(thread, { status: "failed", report: `The thread could not run: ${error.message}`, undelivered: "failed" })
    this.serial(thread.id, () => this.report(thread))
    this.pump(project)
  }

  set(thread, patch) {
    Object.assign(thread, patch, { updated: now() })
    this.changed()
  }

  async messageThread(id, text) {
    const thread = this.thread(id)
    const project = this.project(thread.projectID)
    const message = requireText(text, "Message", 100_000)
    return this.serial(id, async () => {
      if (RUNNING.has(thread.status) && thread.sessionID) {
        thread.prompted = now()
        await this.refresh(thread)
        await this.machine(thread.machineID).prompt(thread.sessionID, thread.directory, { text: message })
        this.changed()
      } else if (!thread.sessionID) {
        // It has not started yet, so the message becomes part of the brief.
        thread.brief += `\n\n${message}`
        this.set(thread, { status: "queued" })
      } else {
        thread.pending = thread.pending ? `${thread.pending}\n\n${message}` : message
        this.set(thread, { status: "queued" })
      }
      this.pump(project)
      return thread
    })
  }

  async stopThread(id, by = "user") {
    const thread = this.thread(id)
    if (thread.status === "queued" || RUNNING.has(thread.status)) thread.stoppedBy = by
    if (thread.status === "queued") delete thread.pending
    if (thread.status === "queued" || RUNNING.has(thread.status)) this.set(thread, { status: "stopped" })
    this.clearPermissions(thread.sessionID)
    this.pump(this.project(thread.projectID))
    if (thread.sessionID) {
      const machine = this.machine(thread.machineID)
      await machine.interrupt(thread.sessionID).catch((error) => {
        if (error.status === 404) return
        thread.interrupt = true
        this.changed()
        throw new UserError(`"${machine.name}" cannot be reached, so the thread may still be running there. It will be stopped when the machine is back.`, 502)
      })
    }
    this.emit("state")
    return thread
  }

  resolveThread(id) {
    const thread = this.thread(id)
    if (RUNNING.has(thread.status) || thread.status === "queued")
      throw new UserError("This thread is still running. Stop it first.")
    this.set(thread, { status: "resolved" })
    return thread
  }

  async decide(threadID, requestID, decision) {
    if (!["once", "always", "reject"].includes(decision)) throw new UserError("Unknown decision")
    const thread = this.thread(threadID)
    const request = this.permissions.get(requestID)
    if (request?.threadID !== threadID) throw new UserError("That request is no longer open", 404)
    if (decision === "always" && !request.save.length) throw new UserError("This request can only be allowed once")
    // The user saw the whole command, so its other requests need no second answer.
    if (decision === "once" && request.key)
      this.reviews.set(request.key, { sessionID: thread.sessionID, verdict: { allow: true, byUser: true } })
    await this.machine(thread.machineID).replyPermission(thread.sessionID, requestID, { decision })
    this.answered(requestID)
  }

  answered(requestID) {
    const request = this.permissions.get(requestID)
    if (!request) return
    this.permissions.delete(requestID)
    const thread = this.threads.find((t) => t.id === request.threadID)
    const more = [...this.permissions.values()].some((p) => p.threadID === request.threadID)
    if (thread?.status === "waiting" && !more) this.set(thread, { status: "working" })
    else this.emit("state")
  }

  /**
   * Runs before a request from OpenCode's interface is passed on, and returns a new body if it must change. Messages
   * and answers sent there have to mean the same as ones sent through the hub.
   */
  async beforeForward({ machineID, path: route }, method, read) {
    if (method !== "POST") return
    const [, sessionID, action] = /^\/api\/session\/([\w-]+)\/(prompt|permission\/[\w-]+\/reply)$/.exec(route) ?? []
    if (!sessionID) return
    const machine = this.machine(machineID)
    const thread = this.threads.find((t) => t.sessionID === sessionID && t.machineID === machineID)
    if (action === "prompt") {
      const project = machine === this.local && this.projects.find((p) => p.sessionID === sessionID)
      if (project) {
        await machine.ready(machine.dir)
        project.budgetUsed = 0
        // Its id is not known yet. See heardFromUser().
        project.budgetPending = true
        this.changed()
      } else if (thread) {
        await machine.ready(thread.directory)
        await this.refresh(thread)
        thread.prompted = now()
        if (!RUNNING.has(thread.status)) this.set(thread, { status: "working" })
      }
      return
    }
    const body = await read()
    // A standing approval would go around the check from then on.
    if (body.decision === "always" && thread && this.project(thread.projectID).approval === "auto") body.decision = "once"
    return body
  }

  clearPermissions(sessionID) {
    for (const [id, p] of this.permissions) if (p.sessionID === sessionID) this.permissions.delete(id)
    for (const [key, r] of this.reviews) if (r.sessionID === sessionID) this.reviews.delete(key)
  }

  // --- events from machines ---

  onEvent(machine, event) {
    const { type, data } = event
    const sessionID = data?.sessionID
    if (!sessionID) return
    const thread = this.threads.find((t) => t.sessionID === sessionID && t.machineID === machine.id)
    const coordinator = machine === this.local && this.projects.find((p) => p.sessionID === sessionID)
    if (!thread && !coordinator) return

    if (type === "permission.asked") return thread && this.asked(thread, data)
    if (type === "permission.replied") return this.answered(data.requestID)
    if (type.startsWith("session.execution.")) {
      if (coordinator) {
        coordinator.busy = type.endsWith("started")
        if (type.endsWith("failed")) coordinator.error = data.error?.message ?? "The coordinator failed"
        else if (coordinator.busy) coordinator.error = null
        this.emit("state")
      } else if (type.endsWith("started")) {
        // Someone may continue the session from OpenCode's own interface.
        if (!RUNNING.has(thread.status) && thread.status !== "stopped") this.set(thread, { status: "working" })
      } else this.settle(thread, OUTCOME[type.split(".").pop()], data.error)
    }
  }

  /** The user answers in "ask" mode. In "auto" mode the check does, and passes on only what it stops. */
  asked(thread, request) {
    if (this.project(thread.projectID).approval !== "auto") return this.askUser(thread, request)
    if (this.reviews.has(request.id)) return
    this.reviews.set(request.id, { sessionID: thread.sessionID })
    this.answer(thread, request)
      .catch((error) => {
        // A request that was answered or stopped in the meantime is gone, and that is fine.
        if (error.status !== 404) this.askUser(thread, request, { reason: `The safety check did not work: ${error.message}` })
      })
      .finally(() => this.reviews.delete(request.id))
  }

  async answer(thread, request) {
    const machine = this.machine(thread.machineID)
    const messages = request.source ? await machine.messages(thread.sessionID, 50) : []
    const call = messages
      .flatMap((m) => (m.type === "assistant" ? m.content : []))
      .find((c) => c.type === "tool" && c.id === request.source?.id)
    const input = call?.state.input
    // One command can raise several requests, for a folder and for the command, and one verdict covers them all.
    const what = typeof input?.command === "string" ? "" : JSON.stringify([request.action, request.resources])
    const key = `${thread.sessionID}:${request.source?.id}:${what}`
    let verdict = this.reviews.get(key)?.verdict
    if (!verdict || !call || (request.resources.includes("*") && !verdict.byUser)) {
      const followUp = messages.find((m) => m.type === "user")?.text ?? ""
      verdict = await review({
        request,
        input,
        task: followUp.startsWith(thread.brief) ? thread.brief : `${thread.brief}\n\nLatest message: ${followUp}`,
        directory: thread.directory,
        ports: this.ports,
        decide: (evidence, questions) => this.local.decide(parseModel(this.defaults.reviewModel), evidence, questions),
      })
      if (call) this.reviews.set(key, { sessionID: thread.sessionID, verdict })
    }
    if (["stopped", "queued"].includes(thread.status)) return
    // The mode may have changed while the check was running.
    if (verdict.allow && this.project(thread.projectID).approval === "auto")
      return machine.replyPermission(thread.sessionID, request.id, { decision: "once" })
    this.askUser(thread, request, { reason: verdict.reason, command: input?.command, key: call && key })
  }

  askUser(thread, request, { reason, command, key } = {}) {
    // A request also proves that a thread runs, whatever was recorded before.
    if (["stopped", "queued"].includes(thread.status)) return
    this.permissions.set(request.id, {
      id: request.id,
      threadID: thread.id,
      sessionID: thread.sessionID,
      action: request.action,
      resources: request.resources,
      // "Always allow" is stored in OpenCode and would go around the check from then on.
      save: reason ? [] : (request.save ?? []),
      reason,
      command,
      key,
      message: request.message,
    })
    if (thread.status !== "waiting") this.set(thread, { status: "waiting" })
    else this.emit("state")
  }

  /** Records how a thread ended and tells the coordinator, once per finished turn. */
  settle(thread, status, error) {
    return this.serial(thread.id, async () => {
      if (!this.threads.includes(thread)) return
      const messages = await this.conversation(thread)
      if (!messages) return
      const mark = messages.find((m) => m.type === "idle") ?? messages.find((m) => m.type === "assistant")
      // Without a mark nothing has run yet, so there is no success to report.
      if (mark ? mark.id === thread.reported : status === "review") return
      if (mark) thread.reported = mark.id
      // The user has moved on since: resolved it, or sent a message that starts the next turn.
      const newer = mark?.type === "idle" && messages.slice(0, messages.indexOf(mark)).some((m) => m.type === "user")
      if (thread.status === "resolved" || thread.pending != null || newer) return this.changed()
      const detail = error?.message ?? mark?.error?.message
      await this.finish(thread, status, [lastText(messages), status === "failed" && detail && `Error: ${detail}`].filter(Boolean).join("\n\n"))
    }).catch((e) => console.error(`Could not settle thread ${thread.id}:`, e.message))
  }

  /** A thread's latest messages. Null, with the thread ended, if the conversation was deleted in OpenCode. */
  async conversation(thread) {
    try {
      return await this.machine(thread.machineID).messages(thread.sessionID, 50)
    } catch (error) {
      if (error.status !== 404) throw error
      if (RUNNING.has(thread.status)) await this.finish(thread, "failed", "The thread's conversation was deleted in OpenCode, so it cannot continue.")
      return null
    }
  }

  /** Runs on the thread's own queue. */
  async finish(thread, status, text) {
    this.clearPermissions(thread.sessionID)
    const project = this.project(thread.projectID)
    const stoppedByUser = thread.status === "stopped" && status === "stopped"
    const changes = thread.isolated ? await this.changes(thread) : null
    // Kept until the coordinator has it, because OpenCode may be down right now.
    this.set(thread, { status, report: text, changes, undelivered: stoppedByUser ? undefined : status })
    await this.report(thread)
    this.pump(project)
  }

  /** What git says a thread did, because its own report can leave that out. Null when it cannot be read. */
  async changes(thread) {
    const machine = this.machine(thread.machineID)
    try {
      const [committed, uncommitted] = await Promise.all([machine.diff(thread.directory, thread.from), machine.uncommitted(thread.directory)])
      return { committed: committed.map((f) => f.file), uncommitted: uncommitted.map((f) => f.file) }
    } catch (error) {
      console.error(`Could not read the changes of ${thread.id}:`, error.message)
      return null
    }
  }

  async report(thread) {
    const status = thread.undelivered
    const project = this.projects.find((p) => p.id === thread.projectID)
    if (!status || !project) return
    try {
      await this.local.notify(project.sessionID, this.local.dir, {
        text: threadReport({ ...thread, status }, thread.report ?? ""),
        description: `${thread.title}: ${{ review: "reported", failed: "failed", stopped: "stopped" }[status] ?? status}`,
        delivery: "queue",
        metadata: { switchyard: { report: thread.id, title: thread.title, status } },
      })
      delete thread.undelivered
      this.changed()
    } catch (error) {
      console.error(`Could not deliver the report of ${thread.id}, will try again:`, error.message)
    }
  }

  /** Catches up on whatever happened while a machine's event stream was down. */
  async reconcile(machine) {
    let active
    try {
      active = await machine.active()
    } catch (error) {
      // A connection can stay open long after the other side is gone.
      if (error.status === 502) machine.abort?.abort(new Error("no answer"))
      return console.error(`Could not catch up with ${machine.name}:`, error.message)
    }
    // One thread or project with a problem must not keep the others from being looked at.
    const each = async (items, work) => {
      for (const item of items)
        await work(item).catch((error) => console.error(`Could not catch up with ${item.id}:`, error.message))
    }
    if (machine === this.local) {
      await each(this.projects, async (project) => {
        project.busy = Boolean(active[project.sessionID])
        await this.local.session(project.sessionID).catch((error) => {
          if (error.status !== 404) throw error
          return this.renewCoordinator(project)
        })
      })
      await each(
        this.threads.filter((t) => t.undelivered),
        (thread) => this.serial(thread.id, () => this.report(thread)),
      )
    }
    await each(
      this.threads.filter((t) => t.machineID === machine.id),
      (thread) => this.catchUp(machine, thread, active),
    )
    for (const project of this.projects) this.pump(project)
    this.emit("state")
  }

  async catchUp(machine, thread, active) {
    if (thread.interrupt && thread.status === "stopped") {
      if (active[thread.sessionID]) await machine.interrupt(thread.sessionID)
      delete thread.interrupt
      return this.changed()
    }
    // Something is being done with it right now.
    if (!RUNNING.has(thread.status) || this.locks.has(thread.id)) return
    // The hub restarted before the thread got a session.
    if (!thread.sessionID) return this.set(thread, { status: "queued" })
    if (active[thread.sessionID]) {
      for (const request of await machine.permissions(thread.sessionID))
        if (!this.permissions.has(request.id)) this.asked(thread, request)
      return
    }
    // Give a prompt that was just sent time to start. One from before a restart had its chance.
    if (thread.prompted > this.started && now() - thread.prompted < 15_000) return
    return this.serial(thread.id, async () => {
      if (!RUNNING.has(thread.status)) return
      const messages = await this.conversation(thread)
      if (!messages) return
      const idle = messages.findIndex((m) => m.type === "idle")
      const user = messages.findIndex((m) => m.type === "user")
      if (user < 0 && !wasBriefed(thread)) return this.set(thread, { status: "queued" })
      if (idle < 0 || (user >= 0 && user < idle)) {
        const text = lastText(messages)
        return this.finish(thread, "stopped", `${text ? `${text}\n\n` : ""}(Interrupted before it finished, because OpenCode was restarted. Send it a message to continue.)`)
      }
      const outcome = OUTCOME[messages[idle].outcome] ?? "stopped"
      // Marked as working, but nothing new ran: OpenCode refused the message.
      if (messages[idle].id === thread.reported) return this.set(thread, { status: outcome })
      thread.reported = messages[idle].id
      const detail = outcome === "failed" && messages[idle].error?.message
      await this.finish(thread, outcome, [lastText(messages), detail && `Error: ${detail}`].filter(Boolean).join("\n\n"))
    })
  }

  /** The coordinator's conversation was deleted in OpenCode. The project goes on with a new one. */
  async renewCoordinator(project) {
    project.sessionID = await this.createCoordinator(project)
    await this.syncContext(project)
    this.changed()
  }

  /** True if the user wrote again outside this app, for example from an OpenCode app. Renews the budget. */
  async heardFromUser(project) {
    const messages = await this.local.messages(project.sessionID, 100)
    const last = messages.find((m) => m.type === "user" && !m.metadata?.switchyard)
    if (!last || last.id === project.budgetMark) return false
    project.budgetMark = last.id
    // This message renewed it already, when OpenCode's interface sent it.
    const counted = project.budgetPending
    delete project.budgetPending
    if (counted) return false
    project.budgetUsed = 0
    return true
  }

  // --- voice ---

  async transcribe(audio) {
    if (typeof audio !== "string" || !/^[A-Za-z0-9+/]+=*$/.test(audio)) throw new UserError("No audio was recorded")
    return { text: (await this.local.transcribe(parseModel(this.defaults.voiceModel), audio)).trim() }
  }

  // --- tools the coordinator can call ---

  async tool(sessionID, name, input) {
    const project = this.projects.find((p) => p.sessionID === sessionID)
    if (!project) throw new UserError("Only a project coordinator can use this tool", 403)
    const tool = TOOLS[name]
    if (!tool) throw new UserError(`Unknown tool ${name}`, 404)
    if (tool.costs) {
      if (project.budgetUsed >= this.defaults.budget && !(await this.heardFromUser(project)))
        throw new UserError(
          `You have started or messaged threads ${project.budgetUsed} times since the user last wrote. Summarize where things stand and ask the user whether to continue.`,
        )
      project.budgetUsed++
    }
    try {
      return await tool.run.call(this, project, input ?? {})
    } catch (error) {
      // Nothing was started.
      if (tool.costs) project.budgetUsed = Math.max(0, project.budgetUsed - 1)
      throw error
    }
  }
}

/** A thread as the coordinator sees it. */
function describe(hub, t) {
  const waiting = t.status === "waiting" && [...hub.permissions.values()].find((p) => p.threadID === t.id)
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    machine: t.machineID,
    model: t.model,
    branch: t.branch,
    ...(t.sessionID ? { own_copy: t.isolated } : {}),
    ...(waiting ? { waiting_for: `the user's approval in the app: ${(waiting.command ?? waiting.resources.join(", ")).slice(0, 300)}` } : {}),
    ...(t.status === "stopped" && t.stoppedBy ? { stopped_by: t.stoppedBy } : {}),
    ...(t.changes?.uncommitted.length ? { uncommitted_files: t.changes.uncommitted.slice(0, 20) } : {}),
  }
}

const shorten = (text, max) => (text.length > max ? `${text.slice(0, max)}...` : text)
const outputOf = (state) => (state.content ?? []).map((c) => c.text ?? "").join("\n") || state.output || state.error?.message || ""

const TOOLS = {
  list_threads: {
    run(project, { include_resolved }) {
      return this.threads
        .filter((t) => t.projectID === project.id && (include_resolved || t.status !== "resolved"))
        .map((t) => describe(this, t))
    },
  },
  start_thread: {
    costs: true,
    run(project, input) {
      return describe(this, this.startThread(project.id, input))
    },
  },
  message_thread: {
    costs: true,
    async run(project, { thread_id, message }) {
      this.thread(thread_id, project.id)
      return describe(this, await this.messageThread(thread_id, message))
    },
  },
  read_thread: {
    async run(project, { thread_id }) {
      const thread = this.thread(thread_id, project.id)
      if (!thread.sessionID) return { ...describe(this, thread), transcript: "" }
      const messages = await this.machine(thread.machineID).messages(thread.sessionID, 40)
      const lines = messages
        .reverse()
        .flatMap((m) =>
          m.type === "user"
            ? [`[to thread] ${m.text}`]
            : m.type === "assistant"
              ? m.content.flatMap((c) =>
                  c.type === "text"
                    ? [`[thread] ${c.text}`]
                    : c.type === "tool"
                      ? [`[tool ${c.name}: ${c.state.status}] ${shorten(JSON.stringify(c.state.input ?? {}), 300)}\n${shorten(String(outputOf(c.state)).trim(), 600)}`.trim()]
                      : [],
                )
              : [],
        )
      const transcript = lines.join("\n\n")
      const cut = transcript.length > 24_000
      return { ...describe(this, thread), ...(cut ? { note: "Only the end of the transcript is shown." } : {}), transcript: transcript.slice(-24_000) }
    },
  },
  stop_thread: {
    async run(project, { thread_id }) {
      this.thread(thread_id, project.id)
      return describe(this, await this.stopThread(thread_id, "coordinator"))
    },
  },
  resolve_thread: {
    run(project, { thread_id }) {
      this.thread(thread_id, project.id)
      return describe(this, this.resolveThread(thread_id))
    },
  },
  list_machines: {
    run(project) {
      return [...this.machines.values()].map((m) => ({
        id: m.id,
        name: m.name,
        online: m.online,
        default: m.id === project.machineID,
        ...(m.id === project.machineID ? { directory: project.directory } : {}),
      }))
    },
  },
  remember: {
    async run(project, { text }) {
      if (project.memory.length >= 100) throw new UserError("Memory is full. Ask the user to remove entries.")
      project.memory.push({ id: newID("mem"), text: requireText(text, "Text", 1000), created: now() })
      await this.syncContext(project)
      this.changed()
      return { saved: true }
    },
  },
}

export { MachineError }
