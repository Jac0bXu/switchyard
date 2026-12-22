import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"

const EMPTY = { version: 1, projects: [], threads: [], machines: [] }

/** Small JSON store. Written atomically and readable only by the owner. */
export class Store {
  constructor(dir) {
    this.dir = dir
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.file = path.join(dir, "state.json")
    this.data = structuredClone(EMPTY)
    if (!fs.existsSync(this.file)) return
    try {
      Object.assign(this.data, JSON.parse(fs.readFileSync(this.file, "utf8")))
    } catch (error) {
      // Starting empty would hide the projects and then overwrite them.
      throw new Error(`${this.file} is damaged (${error.message}). The version from the last start is in ${this.file}.bak.`)
    }
    fs.copyFileSync(this.file, `${this.file}.bak`)
  }

  save() {
    const tmp = `${this.file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, this.file)
  }

  /** Returns a secret kept on disk, creating it the first time. */
  secret(name, bytes = 24) {
    const file = path.join(this.dir, name)
    if (fs.existsSync(file)) return { value: fs.readFileSync(file, "utf8").trim(), created: false }
    const value = crypto.randomBytes(bytes).toString("base64url")
    fs.writeFileSync(file, `${value}\n`, { mode: 0o600 })
    return { value, created: true }
  }
}

export const newID = (prefix) => `${prefix}_${crypto.randomBytes(6).toString("hex")}`
