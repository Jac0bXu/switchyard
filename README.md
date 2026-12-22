# Switchyard

A self-hosted take on Claude Code's projects, built on [OpenCode](https://opencode.ai). You talk to one coordinator. It splits the work into threads, runs them in parallel on your computers, reads their reports and tells you what needs you.

It works with an [OpenCode Go](https://opencode.ai/docs/go/) subscription, or any other provider OpenCode supports.

This is an independent project, not affiliated with Anthropic or OpenCode. It is new, and it depends on parts of OpenCode's API marked experimental, so the OpenCode version is pinned.

## What it does

- **Coordinator:** one long conversation per project. It can start, message, read, stop and resolve threads, and it is woken when a thread reports back.
- **Threads:** separate OpenCode sessions. In a git repository, each gets its own worktree and branch. You can open any thread and talk to it directly.
- **OpenCode's own interface:** every conversation opens in it, with live thinking and tool calls, pictures and files, changes, terminals and model choice.
- **Alerts:** the tab title, and notifications if you turn them on, tell you when a thread needs you or the coordinator has replied.
- **Plan usage:** see how much of your OpenCode Go allowance is used and when it resets.
- **Shared context:** project instructions and memory reach the coordinator and every thread.
- **Approvals:** in auto mode, the default, a safety check lets ordinary commands run and asks you about risky ones. Choose "Ask me first" for a project to approve each one yourself. The coordinator never can.
- **Machines:** threads can run on this computer, another computer or a container.
- **Voice input:** speak a message, check the text, send it.
- **Remote control:** use it from a phone or laptop through a tunnel.

## Start

You need Node 22 or later and git.

```bash
git clone https://github.com/Jac0bXu/switchyard.git && cd switchyard && npm install
```

Connect your OpenCode account, either way:

- Run `npx opencode`, type `/connect`, choose OpenCode and sign in.
- Or copy `.env.example` to `.env` and set `OPENCODE_API_KEY`.

Not using OpenCode Go? Choose your models under "More options" when you create a project, and set `SWITCHYARD_REVIEW_MODEL` in `.env` to a decision model your provider offers. Without one, auto mode asks you about almost every command. Voice input needs `SWITCHYARD_VOICE_MODEL`.

```bash
npm start
```

With a `.env` file, run `node --env-file=.env src/main.js` instead. Open http://127.0.0.1:4747 and sign in with the password it prints.

To begin, create a project and give it a name. Switchyard makes a folder for it, or you can pick one of your existing git repositories.

## Use it from elsewhere

- [Remote access](docs/remote-access.md): Cloudflare Tunnel, OpenCode apps, running as a service.
- [Machines](docs/machines.md): run threads on another computer or in an isolated container.

## Security

Whoever can sign in can run commands as your user, so treat the password like an SSH key.

- The server listens only on this computer unless you change that.
- **Auto mode reduces risk but can miss things.** Fixed rules always ask you about commands such as `sudo`, `git push`, reading key files, or deleting outside the project. A decision model (`SWITCHYARD_REVIEW_MODEL`) then compares the rest with the task. If either has doubts, or the check fails, you are asked. It sees the command, not what a script inside it does.
- The check covers threads. Sessions you start yourself inside OpenCode's interface follow OpenCode's own rules, which run commands without asking.
- Commands and the task are sent to that model's provider.
- Commands run with everything your user account can do. Set `SWITCHYARD_APPROVAL=ask` to make new projects ask you about each one.
- Asking is a check on mistakes, not a sandbox. Threads still edit files in their folder without asking, and an approved command can do anything your user can.
- Agents run as your user and may be able to read your OpenCode key and this app's data folder. For untrusted code, use the [container worker](docs/machines.md#a-container).
- Threads read files and web pages that may try to steer them. Review changes before you merge.

## How it works

```
browser ──> Switchyard ──> OpenCode on this computer   (coordinator, threads)
                      └──> OpenCode on other machines  (threads)
```

Switchyard starts an OpenCode server and adds a small plugin that gives the coordinator its thread tools. It follows each machine's event stream, passes finished threads' last messages to the coordinator, and catches up after a dropped connection. Conversations stay in OpenCode; Switchyard stores only projects, threads and machines, in one JSON file.

| File | Purpose |
| --- | --- |
| `src/hub.js` | Projects, threads, reports, coordinator tools |
| `src/machine.js` | Everything that talks to OpenCode |
| `src/review.js` | The safety check behind auto mode |
| `src/folders.js` | Finding and creating project folders |
| `src/prompts.js` | Coordinator instructions and permission rules |
| `src/server.js` | Web server and sign-in |
| `src/proxy.js` | Serves OpenCode's interface behind that sign-in |
| `opencode-plugin/` | The coordinator's tools, inside OpenCode |
| `public/` | The projects and threads around it, plain JavaScript with no build step |

## Limits

- One user per server.
- Threads do not merge, push or open pull requests unless you ask for it and the machine has the credentials.
- Worktrees and branches are kept when you resolve a thread. Remove them with `git worktree remove`.
- No scheduled tasks or file uploads yet.

## Tests

```bash
npm test
```

The tests run the real OpenCode server against a scripted model, so they need no key and cost nothing.

## License

MIT
