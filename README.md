# Hostdeck

A local-first SSH server manager for Linux, Windows, macOS and Android.

Save your servers once, then pick one, type a command and hit **Run**. Keep the connection open for longer sessions, open a full terminal, browse, search, upload and edit files over SFTP, or open web tools that only the server can reach. On Android, use your servers and your own computer from your phone. Everything stays on your devices: no account, no cloud sync, no telemetry.

![Hostdeck running commands on a server](site/assets/run.webp)

**[Download](https://github.com/ramiatoui/hostdeck/releases/latest)** · **[Website](https://ramiatoui.com/hostdeck/)** · **[Documentation](https://ramiatoui.com/hostdeck/docs/)**

## Features

- **Run** commands and see live output, errors, exit code and duration. Per-server history, snippets, a working folder, and a confirmation before destructive commands.
- **Server health** in the header while connected: disk, memory, load and uptime, refreshed every 30 seconds.
- **Terminal**: full interactive shells (xterm.js) for vim, htop and long sessions, several per server as tabs.
- **Browser**: open web pages through the server's SSH connection, so `localhost:8080` is the server's localhost. Admin tools kept off the internet (phpMyAdmin, pgAdmin, dashboards) open directly; listening ports are suggested.
- **Docker**: containers grouped by Compose project with health, CPU, memory and ports. Refresh or auto-refresh; logs with follow, time range, search and clear; pull and update images (Compose services are recreated only when the image changed); start/stop/restart; and a shell inside any container as a terminal tab. Uses `sudo -n docker` when your user is not in the docker group.
- **App folder** per server: Files, Run and new terminals start there, and the Docker tab marks the app's Compose project.
- **Saved browser logins**: offers to save what you sign in with, then fills it from the key button next to the address bar. Encrypted, per server and site. Focus mode and full screen give the page the whole window.
- **App lock**: optional PIN, auto-lock after idle time or when the computer sleeps, Ctrl+Shift+L to lock now.
- **Android app**: your servers on your phone with Run, Terminal (with a key bar for Esc, Tab, Ctrl and arrows), Files and Docker. Copy servers from the computer, keys included, in one step. See [mobile/](mobile/).
- **Import** hosts from `~/.ssh/config` and Vagrant machines (exact port, user and key from `vagrant ssh-config`).
- **Phone access**: pair the Android app with a QR code and use this computer from the phone: commands, terminal and files. Works on the same network, or from anywhere through one of your own servers (a restricted reverse tunnel, nothing installed there). Off by default; each phone is approved on the computer.
- **Files**: SFTP browser with drag-and-drop upload, folder download, rename, permissions, delete, search in the folder or all subfolders, and an editor with syntax highlighting that won't overwrite changes made on the server without asking.
- **Every common login**: password (saved encrypted or asked each time), private key file or pasted key with passphrase, SSH agent / Pageant, keyboard-interactive 2FA, jump hosts, and legacy algorithms for old devices.
- **Host key verification**: trust on first use, with a clear warning if a key changes.
- **Import** hosts from `~/.ssh/config`, and export your server list (without secrets) to another computer.

See the [roadmap](ROADMAP.md) for what's coming next.

## Where your data lives

One JSON file in your user folder (`~/.config/Hostdeck` on Linux, `~/Library/Application Support/Hostdeck` on macOS, `%APPDATA%\Hostdeck` on Windows). Passwords, pasted keys and passphrases are encrypted with the OS keychain (macOS Keychain, Windows DPAPI, Linux secret service). Key files are referenced by path, never copied.

## Development

Requires Node.js 20+.

```sh
npm install
npm start          # build the UI and launch the app
npm test           # tests run against an in-process SSH server
npm run dist:linux # or dist:win / dist:mac; output in release/
```

Project layout:

| Path | Contents |
| --- | --- |
| `src/main/ssh.js` | SSH engine: connections, auth, jump hosts, host keys, exec, shells, SFTP |
| `src/main/agent/` | Phone access: SSH server for paired phones, SFTP on local disk, relay tunnel |
| `src/main/store.js` | Local store and secret encryption |
| `src/main/main.js` | Electron main process and IPC |
| `src/preload.js` | The narrow bridge exposed to the UI |
| `src/renderer/` | UI (plain DOM, xterm.js, CodeMirror) |
| `test/` | Tests and the test SSH server |
| `mobile/` | Android app (Flutter); see [mobile/README.md](mobile/README.md) |
| `scripts/phone-harness.js` | Runs the phone agent headless for the Android app's live tests |
| `site/` | Static website and documentation |

## Releases

Open **Actions → Release → Run workflow** (it tags `v` + the version in `package.json`), or push a version tag such as `v0.1.0`. GitHub Actions then builds AppImage and .deb (x64, arm64), a Windows installer and portable .exe, and a universal macOS .dmg and .zip, plus the Android APKs (arm64 and arm), then publishes them with checksums as a GitHub release. Desktop builds are not code-signed yet; the APKs are signed with the key in the repository secrets ([how to set it up](mobile/README.md#release-signing)).

## Website

`site/` is a plain static site (no build step) with the landing page and the docs. All links inside it are relative, so it can be served from any sub-path.

## License

MIT © Rami Atoui
