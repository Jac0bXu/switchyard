import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"

const run = promisify(execFile)
const SKIP = new Set(["node_modules", "snap", "Library", "vendor", "venv"])

/** Git repositories up to three levels below a folder, sorted by path. Hidden folders and links are not followed. */
export async function findRepositories(root, { depth = 3, limit = 200 } = {}) {
  const found = []
  let level = [root]
  for (let i = 0; i <= depth && level.length && found.length < limit; i++) {
    const next = []
    for (const dir of level.slice(0, 2000)) {
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
      // A repository's own subfolders are not separate projects.
      if (dir !== root && entries.some((e) => e.name === ".git" && e.isDirectory())) found.push(dir)
      else
        for (const e of entries)
          if (e.isDirectory() && !e.name.startsWith(".") && !SKIP.has(e.name)) next.push(path.join(dir, e.name))
    }
    level = next
  }
  return found.slice(0, limit).sort((a, b) => a.localeCompare(b))
}

export const slug = (name) =>
  name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 60)
    .replace(/^-+|-+$/g, "") || "project"

/** Makes a new git repository named after the project. An existing folder is never reused. */
export async function createRepository(root, name) {
  await fs.mkdir(root, { recursive: true })
  const base = path.join(root, slug(name))
  let dir = base
  for (let n = 2; ; n++) {
    try {
      await fs.mkdir(dir)
      break
    } catch (error) {
      if (error.code !== "EEXIST" || n > 500) throw error
      dir = `${base}-${n}`
    }
  }
  const git = (...args) => run("git", args, { cwd: dir })
  await git("init", "-q", "-b", "main")
  // Agents cannot commit without a name and address. Only fill them in where the user has none.
  for (const [key, value] of [["user.name", "Switchyard"], ["user.email", "switchyard@localhost"]])
    await git("config", "--get", key).catch(() => git("config", key, value))
  await fs.writeFile(path.join(dir, "README.md"), `# ${name}\n`)
  await git("add", "README.md")
  // A worktree needs a first commit to start from.
  await git("-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", "Start project")
  return dir
}
