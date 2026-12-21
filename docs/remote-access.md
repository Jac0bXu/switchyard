# Remote access

Switchyard listens on `127.0.0.1:4747`. To reach it from another device, put something in front that provides https. Voice input also needs https (or localhost).

## Cloudflare Tunnel

You need a domain on Cloudflare and [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) on the computer that runs Switchyard. Replace `yard.example.com` with your own name.

```bash
cloudflared tunnel login
```

```bash
cloudflared tunnel create switchyard
```

```bash
cloudflared tunnel route dns switchyard yard.example.com
```

**Before you start the tunnel, protect the address.** In the Cloudflare dashboard, open Zero Trust, then Access, and add a self-hosted application for `yard.example.com` with a policy that allows only your email. Switchyard has its own password, but Access keeps strangers from reaching the sign-in page at all.

```bash
cloudflared tunnel run --url http://127.0.0.1:4747 switchyard
```

If this computer already runs a tunnel, add a hostname to that one instead:

```yaml
ingress:
  - hostname: yard.example.com
    service: http://127.0.0.1:4747
  # ...your existing rules, ending with the catch-all
```

## SSH

With no tunnel at all, from the other computer:

```bash
ssh -N -L 4747:127.0.0.1:4747 you@your-server
```

Then open http://127.0.0.1:4747 there.

## OpenCode apps

The coordinator and threads are ordinary OpenCode sessions on a server at `127.0.0.1:4748`, so OpenCode's apps can connect to it. You do not need this for the browser: Switchyard already includes OpenCode's web interface. Messages and approvals made there show up in Switchyard.

1. Give port 4748 its own https address, for example a second hostname on the tunnel.
2. Set `SWITCHYARD_OPENCODE_URL` to that address and restart Switchyard.
3. In Switchyard, open Machines and choose "Connect an OpenCode app". Open the link on the device, or paste it as the server address in the app. It works once and expires in 5 minutes.

Things to know first:

- This exposes the OpenCode server itself, which can run commands on your computer. Only its password protects it.
- An app may not get past a Cloudflare Access sign-in page. OpenCode's docs do not say whether its apps can. Switchyard's own page works with Access and on phones, so prefer it if that is a problem.
- Many mobile apps for OpenCode are made by third parties. An app you connect gets full control of the server.

## Run as a service

On Linux, edit the paths in [`deploy/switchyard.service`](../deploy/switchyard.service), then:

```bash
mkdir -p ~/.config/systemd/user && cp deploy/switchyard.service ~/.config/systemd/user/
```

```bash
systemctl --user enable --now switchyard
```

```bash
loginctl enable-linger "$USER"
```

The last command keeps it running after you log out.
