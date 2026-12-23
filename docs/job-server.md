# Job server

`fab-mill serve` makes one computer the "print server" for a mill. Other computers send it a job, watch it and stop it.
It drives the simulator only for now.

```sh
fab-mill service install --name "Workshop mill"   # background service; prints the connection link
fab-mill serve                                    # or in the foreground
fab-mill link                                     # show the link again (--reset revokes the old one)
```

Paste the link into fabDesk under **Settings → Add-ons → Remote mill**.

## Finding it on the network

Off by default. With `--discoverable` the server announces itself on the local network (mDNS / DNS-SD, the standard behind
Bonjour and AirPrint) as `_fabmill._tcp`: its name, id, version and port, never the token.

```sh
fab-mill service install --name "Workshop mill" --discoverable
```

In fabDesk, turn on **Find mills on this network**, pick the server and read the 6-digit code it shows. Then approve that
code on the mill's computer:

```sh
fab-mill pair            # which computers are asking
fab-mill pair 482913     # let that one in (--deny to refuse)
```

Requests expire after 10 minutes. Discovery does not cross routers, guest Wi-Fi isolation or Tailscale; use the link there.
Approve a code only if you can see it in your own fabDesk.

## With OpenClaw

[`SKILL.md`](../SKILL.md) tells OpenClaw how to install, start and look after the server:

```sh
openclaw skills install git:fabPlane/fabmill
```

Then ask it to "set up the fab_mill job server". It replies with the link.

## What happens to a job

| Event | Result |
|---|---|
| Upload | Gerbers go through CAM. Every job is simulated from start to finish first; one that fails never starts. |
| fabDesk closes or its network drops | Nothing. The whole job is already on the server, and it carries on. |
| The upload's reply is lost | fabDesk sends it again with the same `clientJobId`; the server keeps one job. |
| The server or its link to the machine stops mid-job | The job is `interrupted`. It is never resumed or restarted automatically. |
| The server starts again | Jobs that were waiting are `held` until someone releases them. |

With `--hold`, every job waits for `fab-mill release <id>` on the server's own computer, and only that computer can resume a
paused job. This is the mode a real mill will need: someone has to load a blank board and check the work area first.

## Who can do what

The link carries a random 256-bit token. With it a client can add jobs, read status, pause and cancel; without `--hold` it
can also release and resume. It cannot jog, home, send single commands, choose the machine or read files on the server.
G-code files that contain controller commands (`$…` other than `$H`, or real-time characters) are refused.

`release` and `resume` under `--hold` need a second token that stays in `~/.fab-mill/server/server.json` (mode 0600).
Anything that can run commands as that user, including an agent, can use it.

Traffic is plain HTTP, so someone on the same network could read the token. Use it on a network you trust, or bind it to a
Tailscale address with `--host`. Do not expose it to the internet.

## HTTP API

All routes need `Authorization: Bearer <token>`, except `/v1/health` and `/v1/pair`. Requests from web pages are refused.

| Route | |
|---|---|
| `POST /v1/pair?client=<name>`, `GET /v1/pair/:id` | ask to connect and collect the answer; no token, only with `--discoverable` |
| `GET /v1/pairings`, `POST /v1/pairings/:code/{approve,deny}` | operator token only |
| `GET /v1/server` | name, version, machine state and position, active job |
| `GET /v1/jobs`, `GET /v1/jobs/:id` | jobs, newest first |
| `POST /v1/jobs` | multipart `files` (a `.gcode`, a `.zip`, or Gerber + drill files), optional `name`, `clientJobId` |
| `POST /v1/jobs/:id/{pause,resume,cancel,release}` | returns the job |

Schemas are in [`packages/server/src/protocol.ts`](../packages/server/src/protocol.ts).
