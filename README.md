# herdr-plus-desktop

SFTP, a file editor and port forwarding for the official
[Herdr desktop app](https://herdr.dev) (the window app, not the terminal
`herdr`). It works the way Termius does: two file panels you drag between,
and port forwards you switch on and off.

One mod, `remote`, gives you three pages:

| Page | What it does |
| --- | --- |
| **SFTP** | Two panels side by side, each on any machine: this computer, a Herdr machine, or a host from `~/.ssh/config`. Drag files or folders from one side to the other to copy them, with progress, cancel and retry. Drop files from your desktop onto a panel to upload. Right-click for open, rename, delete, new folder or file, copy path, and "open terminal here". |
| **Editor** | Double-click a text file on any machine to open it in a tab with syntax colours. Save with Ctrl+S (Cmd+S). If an agent changed the file after you opened it, it asks before overwriting. |
| **Port forwarding** | Saved tunnels with an on/off switch: Local (`localhost:8080` here → a port on the server), Remote, and SOCKS. "Find ports on a server" lists what is listening there; one click forwards it and **Open** shows it in your browser. Tunnels reconnect by themselves and keep running when the window is closed. |

Nothing is installed on the servers. It uses your own OpenSSH: keys,
`ssh-agent`, `~/.ssh/config` and known hosts.

## Install

1. Install the Herdr desktop app, if you have not:

   ```bash
   curl -fsSL https://releases.herdr.dev/app/install.sh | sh
   ```

2. Clone this repository and install the mod:

   ```bash
   git clone ssh://git@gitlab.playcourt.id:31022/ai-platform/dev-tools/herdr-plus-desktop.git
   cd herdr-plus-desktop
   sh install.sh                                         # Linux and macOS
   ```

   ```powershell
   powershell -ExecutionPolicy Bypass -File install.ps1   # Windows
   ```

   The app picks it up straight away; there is nothing to restart. Run the
   same command again after `git pull` to update. Add `--remove`
   (`-Remove` on Windows) to take it out.

3. In Herdr, open the command palette (**Ctrl+Shift+P**, **Cmd+Shift+P** on
   macOS) and type **SFTP** or **Port forwarding**.

   On the SFTP page, **Add shortcuts** binds **Ctrl+Shift+S** (SFTP) and
   **Ctrl+Shift+G** (port forwarding); Cmd instead of Ctrl on macOS. It
   never replaces a key you already use. Herdr no longer updates the default
   shortcuts in a keys file you have changed, so skip this if you want them
   to keep updating.

## Using it

- **Pick a machine**: click the machine button at the top left of a panel.
  Hosts from `~/.ssh/config` are listed too. **Add a machine** opens Herdr's
  own dialog.
- **Copy**: select files (click, Ctrl/Cmd-click, Shift-click) and drag them
  to the other panel, or onto a folder in it. The **Upload** / **Download**
  button at the bottom does the same. Dragging onto a folder in the same
  panel moves the files there. If something with the same name is already
  there, it asks first.
- **Keys** in a panel: arrows, Enter (open), Backspace (up), F2 (rename),
  Delete, F5 (refresh), Ctrl+A, Tab (other panel), Ctrl+Enter or F6 (copy to
  the other panel), Escape.
- **Transfers** show at the bottom with speed and progress. Copies between
  two servers go through this computer.

## Requirements

- `ssh` and `sftp` on PATH (OpenSSH). On Windows: Settings → Optional
  features → OpenSSH Client.
- Logging in without a password prompt (a key or `ssh-agent`), because
  copies and tunnels run in the background. A server that only takes a
  password gives an error instead.
- Herdr machines connected "via" another machine have no direct ssh address;
  they can be browsed and edited, and copies use a tar stream instead of
  SFTP.

## Files

`remote/` is the mod (it installs as `mods/remote` in the app's home): `main.js` picks the page; `files.js`, `tunnels.js`
and `editor.js` are the pages; `transfers.js` runs `sftp` in the
background through `hc`; `ops.js` runs file commands on each kind of host;
`hosts.js` reads machines and `~/.ssh/config`. Icons are from
[Lucide](https://lucide.dev) (ISC, see `remote/LICENSE-Lucide.txt`).

## License

Apache-2.0, see `LICENSE`. Not made or supported by the Herdr team. The
terminal version of these features is
[herdr-plus](https://gitlab.playcourt.id/ai-platform/dev-tools/herdr-plus).
