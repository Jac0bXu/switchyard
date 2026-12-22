# Machines

A machine is any computer running `opencode serve` that Switchyard can reach. Switchyard connects to it; the machine never needs to reach Switchyard. Each machine needs git, the project's folder and its own OpenCode sign-in or key.

Use the same OpenCode version as Switchyard (see `package.json`):

```bash
npm install -g @opencode/cli@2.6.6
```

## Another computer

On that computer, choose a long password and run:

```bash
OPENCODE_PASSWORD='choose-a-long-password' OPENCODE_API_KEY='your-key' opencode serve --port 4096
```

It listens only on itself. Connect to it in one of two ways:

- **SSH:** on the Switchyard computer, keep this running, then add the machine with the address `http://127.0.0.1:5096`.

  ```bash
  ssh -N -L 5096:127.0.0.1:4096 you@other-computer
  ```

- **https:** put a tunnel in front of port 4096 and add its https address. Behind Cloudflare Access, create a service token, allow it with a Service Auth policy, and enter its ID and secret in the "Add machine" form.

Plain `http://` addresses are refused except for localhost, because the password would travel unencrypted.

To use it, choose the machine when you create a project, or tell the coordinator which machine to use and where the project is on it.

## A container

[`worker/`](../worker) builds a container with OpenCode, git, Node and Python. It runs without root and sees none of your files, which makes it the right place for code you do not trust.

```bash
WORKER_PASSWORD='choose-a-long-password' OPENCODE_API_KEY='your-key' docker compose -f worker/compose.yml up -d --build
```

Clone your project into it:

```bash
docker compose -f worker/compose.yml exec worker git clone https://github.com/you/app.git /work/app
```

`docker compose` asks for the two variables again on each command, so put them in a `worker/.env` file. Then add a machine with the address `http://127.0.0.1:4096`, and create a project on it with the folder `/work/app`.

The container still has internet access, and agents in it can read the OpenCode key you gave it. The same files work on a rented server: run them there and connect over SSH.
