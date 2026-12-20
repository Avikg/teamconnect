# RelayDesk

An open-source remote desktop app for Windows: share your screen, control another computer, move files, chat, and connect to unattended machines. It's built with Electron and WebRTC. Screen, input, chat and file data go directly between the two computers over an end-to-end encrypted connection (DTLS-SRTP). The small signaling server only matches IDs and passes connection setup messages.

## Features

| Area | What you get |
|---|---|
| **IDs & passwords** | A permanent 9-digit ID for each computer, plus a random 6-character password that changes every time the app starts (or when you click ⟳) |
| **Remote control** | Live screen with mouse (move, all buttons, scroll wheel) and full keyboard control. Scale to window or original size, plus full screen (F11) |
| **View only** | Connect in view-only mode, or switch it on during a session |
| **Multi-monitor** | Pick which remote display to view, and switch while connected |
| **Quality presets** | Automatic, Best quality, Balanced, or Fastest response (bitrate, frame rate and resolution are adjusted live) |
| **Special keys** | Ctrl+Shift+Esc, Alt+Tab, Win, Win+R/D/E, Alt+F4, Print Screen, Lock remote PC |
| **Remote sound** | The remote computer's audio is streamed (Windows loopback); turn it on with the Sound button |
| **File transfer** | Two-way transfers with progress and cancel. Browse the remote drives/folders, download selected files, upload into the folder you're viewing, or drag and drop onto the remote screen |
| **File transfer mode** | Connect for files only, without sharing the screen |
| **Chat** | Text chat on both sides, with notifications |
| **Clipboard sync** | Two-way text clipboard sync, switched on per session |
| **Session recording** | Record the remote screen (and sound) to a `.webm` video |
| **Remote system info** | Computer name, user, OS, CPU, memory, displays, up time |
| **Unattended access** | Set a permanent password, start with Windows, and stay in the tray when the window is closed |
| **Access control** | Optional "ask before accepting", block input during a session, per-feature switches (control, files, sound, clipboard), and a disconnect button for the host |
| **Contacts** | Address book with online/offline status, notes, and saved passwords (encrypted with your Windows account via DPAPI) |
| **History** | Log of incoming and outgoing sessions with duration and result |
| **Connection info** | Live fps, bitrate, round-trip time, resolution, and direct (P2P) vs relayed route |
| **Multiple sessions** | Open several outgoing sessions at once (one window each); several people can connect to one host |

### Security model
- The password never crosses the network. The host sends a one-time random challenge, and the viewer answers with `HMAC-SHA256(PBKDF2(password, salt), nonce)`.
- After 5 wrong attempts from one ID, that ID is locked out for 60 seconds. Across all IDs, at most 20 failures per minute are accepted.
- The server stamps the sender's ID on every relayed message, so peers can't impersonate each other.
- The permanent password is stored only as a PBKDF2 hash. Saved contact passwords are encrypted with Windows DPAPI.
- Media and data are encrypted end to end by WebRTC. The server never sees them.

## Quick start

Requires **Node.js 20+** on Windows 10/11.

```powershell
cd relaydesk
npm install
npm start
```

The app shows **Your ID** and a **Password**. It also starts a built-in signaling server on port 8787.

### Connecting two computers on the same network
1. On computer **A**, start RelayDesk. In **Settings → Network**, note the address it shows, e.g. `ws://192.168.1.20:8787`. Allow it through Windows Firewall if asked.
2. On computer **B**, open **Settings → Network**, set *Signaling server* to that address, turn off *Run the built-in server*, and save.
3. On B, enter A's ID and password, then click **Connect**.

### Across the internet (computers on different private networks)

This works the way TeamViewer does. Both computers sit behind their own routers on private IPs (192.168.x.x, 10.x.x.x, mobile data), with no port forwarding and no VPN. Each app makes an **outgoing** connection to one public RelayDesk server, which you host once:

```
 Home PC (192.168.1.5) ──outgoing──►  RelayDesk server  ◄──outgoing── Office PC (10.0.0.7)
            │                     (rendezvous + relay)                      │
            └────────── direct encrypted P2P link (NAT hole punching) ──────┘
                 …or through the relay when the networks don't allow it
```

1. **Rendezvous.** Both apps keep a connection open to the server. It knows who is online and passes the connection setup between them.
2. **Direct path (most cases).** Using STUN, each side learns its public address, and WebRTC punches through both NATs. Traffic then goes straight between the computers.
3. **Relay fallback (the rest).** Mobile carriers (CGNAT), symmetric NATs and strict office firewalls block direct paths. Then traffic flows through a TURN relay, still end-to-end encrypted, so the relay can't read it. The server gives each client short-lived relay credentials, so no relay password is built into the app.

The session window's status bar shows which path is in use: *direct (P2P)* or *via relay (TURN)*. If the network changes mid-session (Wi-Fi drops, laptop switches networks), the app renegotiates the path automatically and shows "Reconnecting…".

#### Your own Linux VPS: one command (recommended)
Any small Ubuntu or Debian VPS works (1 vCPU / 1 GB RAM is plenty), from any provider. SSH into it and run:

```bash
curl -fsSL https://raw.githubusercontent.com/Avikg/teamconnect/main/deploy/install.sh | sudo bash
```

The script:
- installs Docker
- detects the public IP
- generates a relay secret
- opens the ports if `ufw` is active
- starts the rendezvous server behind Caddy (automatic HTTPS certificate), plus a [coturn](https://github.com/coturn/coturn) relay

At the end it prints the address to use in RelayDesk, e.g. `wss://203-0-113-10.sslip.io`.

- **No domain needed.** By default the server is named `<ip-with-dashes>.sslip.io`, a free name that always points at that IP. To use your own DNS name, point it at the VPS and run `... | sudo DOMAIN=relay.example.com bash`.
- **Provider firewall.** Many providers (AWS, Oracle, GCP, Azure, Hetzner Cloud firewalls…) have a firewall in their web console. Allow these inbound ports there: **80/tcp, 443/tcp, 3478/tcp+udp, 49160–49200/udp**.
- **Oracle Cloud Always Free** works well, and the script also opens the `iptables` rules that Oracle's Ubuntu images ship with. You still have to add the ingress rules in the console: *Networking → Virtual cloud networks → your VCN → Security Lists → Default Security List → Add Ingress Rules*.
- **Updating.** Run the same command again. It pulls the latest code and keeps the relay secret.
- **Logs.** `cd /opt/relaydesk/deploy && sudo docker compose logs --tail 50`.

To set it up by hand instead: `cd deploy && cp .env.example .env`, fill it in, then `docker compose up -d`.

#### Just the Node server (no Docker)
```bash
cd server && npm install && node server.js
```
Relay options are set with environment variables (details at the top of [server/ice.js](server/ice.js)):

| Relay | Environment variables |
|---|---|
| coturn (shared secret) | `TURN_SECRET`, `TURN_URLS=turn:host:3478?transport=udp,turn:host:3478?transport=tcp` |
| Any TURN, fixed user | `TURN_URLS`, `TURN_USERNAME`, `TURN_PASSWORD` |
| Built-in (small setups) | `npm i node-turn`, then `TURN_BUILTIN=1`, `TURN_EXTERNAL_IP=<public IP>` |
| None | STUN only: direct connections only |

`http(s)://your-server/` returns `{"online": n, "relay": "<mode>"}` for monitoring.

#### Ship installers that work out of the box
Set your server address in `package.json` before building:

```json
"relaydesk": { "defaultServer": "wss://relay.example.com" }
```

`npm run dist` then produces an installer where every new install connects to your server with nothing to configure, like TeamViewer. Settings show a *Use default* button if someone changes the address. Existing installs keep the address they already have saved.

#### Privacy option
**Settings → Network → Always route sessions through the relay** never reveals the computer's IP address to partners. It costs some speed and uses relay bandwidth.

## Trying it on one computer

You can run two instances side by side with separate profiles:

```powershell
npm start                                   # instance 1 (runs the server)
$env:RELAYDESK_PROFILE="b"; $env:RELAYDESK_NO_EMBEDDED="1"; npx electron .
```

Connecting to yourself works for screen, chat and files. When you control your own screen, the mouse will fight with you.

Environment variables used for testing: `RELAYDESK_PROFILE`, `RELAYDESK_ID`, `RELAYDESK_TEMP_PASSWORD`, `RELAYDESK_SERVER`, `RELAYDESK_NO_EMBEDDED`, `RELAYDESK_FORCE_RELAY=1`, `RELAYDESK_DEFAULT_SERVER`, `RELAYDESK_AUTOCONNECT=<id>:<password>:<mode>`, `RELAYDESK_TEST_SNAPSHOT=<png>`.

## Project layout

```
server/server.js        rendezvous/signaling server (standalone or embedded)
server/ice.js           hands out STUN + short-lived TURN relay credentials
deploy/install.sh       one-command VPS setup
deploy/                 docker-compose stack for a VPS (server + coturn + Caddy HTTPS)
Dockerfile              server image
app/main.js             Electron main: config, auth, signaling client, capture, input, files, tray
app/input-agent.ps1     Windows input injector (user32 SetCursorPos / mouse_event / keybd_event)
app/preload.js          locked-down IPC bridge
app/icon.js             generates the app icon at runtime
app/renderer/index.html main window (home, contacts, history, settings)
app/renderer/host.js    host side: auth check, screen sharing, applying partner actions
app/renderer/session.*  viewer window: remote screen, toolbar, chat, file manager
app/renderer/common.js  shared UI helpers and the data-channel file transfer protocol
scripts/make-icon.js    writes build/icon.ico and build/icon.png
build/installer.nsh     extra uninstall steps for the NSIS installer
```

## Known limits
- **Ctrl+Alt+Del** can't be sent. Windows reserves it, and only a signed system service can inject it. The *Keys* menu offers Task Manager and Lock instead.
- **Elevated windows** (UAC prompts, apps run as administrator) ignore input from a normal-privilege process. Run RelayDesk as administrator on the host if you need to control them. The secure desktop (the UAC dim screen) can't be captured.
- **Pre-login / lock screen** control needs a Windows service running as SYSTEM, which isn't included. Unattended access works while a user is signed in.
- Remote input currently works on Windows hosts only. Viewing, chat and files work wherever Electron runs.
- File transfer handles files, not whole folders (select several files instead).
- Not included: VoIP/video calls, meetings and whiteboard, Wake-on-LAN, a central device-management console, and a browser-only viewer.

## Troubleshooting
- **`npm install` finishes but `npm start` says Electron failed to install:** Electron's postinstall step downloads its binary from GitHub, and some networks block Node's own HTTPS client. Download `electron-v<version>-win32-x64.zip` from the [Electron releases](https://github.com/electron/electron/releases) page, check it against that release's `SHASUMS256.txt`, extract it to `node_modules/electron/dist`, and put `electron.exe` in `node_modules/electron/path.txt`.
- **Status says "Server unreachable":** check the server address in Settings → Network, and that the firewall allows the port.
- **Logs:** `%APPDATA%\RelayDesk\relaydesk.log`.

## Windows installer

```powershell
npm run dist
```

This produces `dist\RelayDesk-Setup-1.0.0.exe`, an NSIS installer (about 116 MB). It:
- installs per user into `%LOCALAPPDATA%\Programs\RelayDesk` with no admin rights needed, or for all users if you choose that and approve elevation; you can change the folder
- creates Start Menu and desktop shortcuts and an entry in *Settings → Apps*, and can launch RelayDesk when it finishes
- supports silent install and uninstall with `/S`
- on uninstall, stops the tray app and removes the start-with-Windows entry. Your settings, contacts and history in `%APPDATA%\RelayDesk` are kept

`npm run dist` first regenerates `build\icon.ico` from `app\icon.js` (`scripts\make-icon.js`). To change the version, edit `"version"` in `package.json`.

**Code signing:** the installer is unsigned, so Windows SmartScreen will show "Windows protected your PC" (click *More info → Run anyway*). To sign it, set `CSC_LINK` (path to a .pfx) and `CSC_KEY_PASSWORD` before `npm run dist`. electron-builder then signs the app, uninstaller and installer.

**First run:** the built-in server listens on port 8787, so Windows Firewall asks once whether to allow RelayDesk on your network. Allow it on private networks if other computers will use this one as their server.
