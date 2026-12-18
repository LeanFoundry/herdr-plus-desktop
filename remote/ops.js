// File operations on a host. Unix hosts (this computer on Linux/macOS, any
// server) get a POSIX `sh` script with its arguments passed separately, so
// names are never re-parsed by a shell. This computer on Windows gets
// PowerShell. Machines added to herdr-core run through the core
// (`exec … { on }`); plain ~/.ssh/config hosts through `ssh`.

import { exec, hc, readTextFile, writeTextFile, appHome } from "herdr";
import * as fs from "fs/promises";
import { q, psq, psEncode, windowsHere, sftpArg, shortId } from "./util.js";
import { sshOptions } from "./hosts.js";

const winLocal = (host) => host.kind === "local" && windowsHere();

/** Runs a POSIX sh script on a Unix host with "$1"… as `args`. */
export async function sh(host, script, args = [], timeout = 30000) {
  if (host.kind === "ssh") {
    const { args: opts, dest } = sshOptions(host);
    const line = "sh -c " + q(script) + " sh " + args.map(q).join(" ");
    return exec("ssh", [...opts, dest, line], { timeout: timeout + 5000 });
  }
  try {
    return await exec("sh", ["-c", script, "sh", ...args], { on: host.on ?? null, timeout });
  } catch (e) {
    if (String(e).includes("program not found")) throw new Error(`${host.label} has no sh (a Windows machine?). Only Linux and macOS servers are supported here for now.`);
    throw e;
  }
}

/** Runs PowerShell on this (Windows) computer. */
export function ps(script, timeout = 30000) {
  const full = "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); " + script;
  return exec("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", psEncode(full)], { timeout });
}

const failed = (r, fallback) => new Error((r.stderr || r.stdout || fallback).trim().split("\n").slice(-3).join(" "));

// "$1" is the folder ("" = home). Output: the real path, NUL, then one
// "type TAB size TAB mtime TAB name" record per entry, each ending in NUL.
// GNU find has -printf; macOS/BSD use stat -f; anything else gets names only.
const LIST = `d=$1; [ -n "$d" ] || d=$HOME
cd -- "$d" 2>/dev/null || { printf 'cannot open %s\\n' "$d" >&2; exit 3; }
printf '%s\\0' "$(pwd -P)"
if find . -maxdepth 0 -printf '' >/dev/null 2>&1; then
  find . -mindepth 1 -maxdepth 1 -printf '%Y\\t%s\\t%T@\\t%P\\0' 2>/dev/null
  exit 0
fi
stat_ok=0; stat -L -f '%z' . >/dev/null 2>&1 && stat_ok=1
for p in * .[!.]* ..?*; do
  [ -e "$p" ] || [ -L "$p" ] || continue
  if [ -d "$p" ]; then k=d; else k=f; fi
  if [ "$stat_ok" = 1 ]; then m=$(stat -L -f '%z%t%m' -- "$p" 2>/dev/null) || m=$(printf '0\\t0'); else m=$(printf '0\\t0'); fi
  printf '%s\\t%s\\t%s\\0' "$k" "$m" "$p"
done
exit 0`;

const LIMIT = 5000;

/** { path, entries: [{ name, dir, size, mtime }], limited } */
export async function list(host, dir) {
  if (winLocal(host)) {
    const r = await ps(`$p = ${psq(dir || "")}; if (-not $p) { $p = $HOME }
$r = (Resolve-Path -LiteralPath $p).ProviderPath
$items = @(Get-ChildItem -LiteralPath $r -Force | Select-Object -First ${LIMIT + 1} | ForEach-Object { [pscustomobject]@{ n=$_.Name; d=[bool]$_.PSIsContainer; s=$(if ($_.PSIsContainer) { 0 } else { $_.Length }); m=([DateTimeOffset]$_.LastWriteTimeUtc).ToUnixTimeSeconds() } })
[pscustomobject]@{ path=$r; items=$items } | ConvertTo-Json -Compress -Depth 3`);
    if (r.code !== 0) throw failed(r, "Cannot open this folder");
    const data = JSON.parse(r.stdout);
    const items = Array.isArray(data.items) ? data.items : data.items ? [data.items] : [];
    return {
      path: data.path,
      entries: items.slice(0, LIMIT).map((i) => ({ name: i.n, dir: !!i.d, size: i.d ? null : Number(i.s) || 0, mtime: Number(i.m) || 0 })),
      limited: items.length > LIMIT,
    };
  }
  const r = await sh(host, LIST, [dir || ""]);
  if (r.code !== 0) throw failed(r, "Cannot open this folder");
  const fields = r.stdout.split("\0");
  const path = fields.shift() || dir;
  const entries = [];
  for (const rec of fields) {
    if (!rec) continue;
    const parts = rec.split("\t");
    if (parts.length < 4) continue;
    const name = parts.slice(3).join("\t");
    if (!name || name === "." || name === "..") continue;
    const type = parts[0];
    const dirEntry = type === "d";
    entries.push({ name, dir: dirEntry, size: dirEntry ? null : Number(parts[1]) || 0, mtime: Math.floor(Number(parts[2]) || 0), broken: type === "N" });
    if (entries.length > LIMIT) break;
  }
  return { path, entries: entries.slice(0, LIMIT), limited: entries.length > LIMIT };
}

async function run(host, posix, args, windows) {
  const r = winLocal(host) ? await ps(windows) : await sh(host, posix, args, 120000);
  if (r.code !== 0) throw failed(r, "It didn't work");
  return r;
}

export const mkdir = (host, path) =>
  run(host, 'mkdir -p -- "$1"', [path], `New-Item -ItemType Directory -Force -Path ${psq(path)} | Out-Null`);

export const touch = (host, path) =>
  run(host, '[ -e "$1" ] && { echo "$1 already exists" >&2; exit 17; }; : > "$1"', [path],
    `if (Test-Path -LiteralPath ${psq(path)}) { throw 'already exists' }; New-Item -ItemType File -Path ${psq(path)} | Out-Null`);

export const rename = (host, from, to) =>
  run(host, '[ -e "$2" ] && { echo "$2 already exists" >&2; exit 17; }; mv -- "$1" "$2"', [from, to],
    `if (Test-Path -LiteralPath ${psq(to)}) { throw 'already exists' }; Move-Item -LiteralPath ${psq(from)} -Destination ${psq(to)}`);

export const remove = (host, paths) =>
  run(host, 'rm -rf -- "$@"', paths, paths.map((p) => `Remove-Item -LiteralPath ${psq(p)} -Recurse -Force`).join("; "));

/** Copies paths into a folder on the same host. */
export const copyHere = (host, paths, dir) =>
  run(host, 'd=$1; shift; cp -Rp -- "$@" "$d"/', [dir, ...paths],
    paths.map((p) => `Copy-Item -LiteralPath ${psq(p)} -Destination ${psq(dir)} -Recurse -Force`).join("; "));

/** Moves paths into a folder on the same host. */
export const moveHere = (host, paths, dir) =>
  run(host, 'd=$1; shift; mv -- "$@" "$d"/', [dir, ...paths],
    paths.map((p) => `Move-Item -LiteralPath ${psq(p)} -Destination ${psq(dir)} -Force`).join("; "));

const MAX_TEXT = 1024 * 1024;

/** Text of a file, or throws a readable reason (missing, binary, too big). */
export async function readFile(host, path) {
  let text;
  if (host.kind === "ssh") {
    const r = await sh(host, 'head -c 1048577 -- "$1"', [path]);
    if (r.code !== 0) throw failed(r, "Cannot read this file");
    text = r.stdout;
    if (text.length > MAX_TEXT) throw new Error("This file is over 1 MB: download it instead");
  } else {
    try {
      text = await readTextFile(path, { on: host.on ?? null });
    } catch (e) {
      throw new Error(/large|limit|1 MiB/i.test(String(e)) ? "This file is over 1 MB: download it instead" : `Cannot read this file: ${String(e).replace(/^Error:\s*/, "")}`);
    }
  }
  if (text === null || text === undefined) throw new Error("This file is no longer there");
  if (text.includes("\0")) throw new Error("This looks like a binary file: download it instead");
  return text;
}

async function scratchFile(text) {
  const dir = `${appHome()}/data/remote`;
  await fs.mkdir(dir, { recursive: true }).catch(() => {});
  const path = `${dir}/edit-${shortId()}.tmp`;
  await fs.writeFile(path, text);
  return path;
}

/**
 * Saves text. `original` is what was loaded: a file changed since then is
 * refused (the caller can retry with original = null to overwrite).
 */
export async function writeFile(host, path, text, original) {
  if (host.kind === "local") {
    try {
      await writeTextFile(path, text, original);
    } catch (e) {
      if (/stale|changed|match/i.test(String(e))) throw new Error("CHANGED");
      throw e;
    }
    return;
  }
  if (original !== null) {
    const now = await readFile(host, path).catch(() => null);
    if (now !== null && now !== original) throw new Error("CHANGED");
  }
  const tmp = await scratchFile(text);
  try {
    let r;
    if (host.kind === "machine") {
      r = windowsHere()
        ? await exec("cmd", ["/d", "/c", `hc file write --on "${host.on}" "${path.replace(/"/g, "")}" < "${tmp.replace(/\//g, "\\")}"`], { timeout: 120000 })
        : await exec("sh", ["-c", 'hc file write --on "$1" "$2" < "$3"', "sh", host.on, path, tmp], { timeout: 120000 });
    } else {
      const batch = await scratchFile(`put ${sftpArg(tmp)} ${sftpArg(path)}\n`);
      const { args, dest } = sshOptions(host, { portFlag: "-P" });
      r = await exec("sftp", ["-b", batch, ...args, dest], { timeout: 120000 });
      await fs.unlink(batch).catch(() => {});
    }
    if (r.code !== 0) throw failed(r, "Cannot save this file");
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
}

// Listening TCP ports on a host, with the program when the OS tells us.
const PORTS = `if command -v ss >/dev/null 2>&1; then ss -ltnpH 2>/dev/null || ss -ltnH 2>/dev/null
elif command -v lsof >/dev/null 2>&1; then lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null
elif command -v netstat >/dev/null 2>&1; then netstat -an 2>/dev/null | grep -i listen
fi`;

/** [{ port, address, program }] sorted by port. */
export async function listeningPorts(host) {
  let text = "";
  if (winLocal(host)) {
    const r = await ps("Get-NetTCPConnection -State Listen | ForEach-Object { \"$($_.LocalAddress):$($_.LocalPort) $((Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName)\" }");
    text = r.stdout;
  } else {
    const r = await sh(host, PORTS, []);
    text = r.stdout;
  }
  const found = new Map();
  for (const line of text.split("\n")) {
    if (!line.trim() || /^COMMAND\s/.test(line)) continue;
    const cols = line.trim().split(/\s+/);
    let addr = null;
    let program = null;
    if (/^LISTEN$/i.test(cols[0])) {
      addr = cols[3]; // ss: State Recv-Q Send-Q Local Peer [users]
      program = /users:\(\("([^"]+)"/.exec(line)?.[1] ?? null;
    } else if (/^\d+$/.test(cols[1] ?? "") && /\(LISTEN\)/.test(line)) {
      addr = cols[cols.length - 2]; // lsof: COMMAND PID … NAME (LISTEN)
      program = cols[0];
    } else if (/^tcp/i.test(cols[0])) {
      addr = cols[3]; // netstat
    } else {
      [addr, program] = [cols[0], cols[1] ?? null]; // PowerShell line
    }
    const m = /[:.](\d+)$/.exec(addr ?? "");
    if (!m) continue;
    const port = Number(m[1]);
    const address = addr.slice(0, addr.length - m[0].length).replace(/^\[|\]$/g, "") || "*";
    if (!found.has(port) || (program && !found.get(port).program)) found.set(port, { port, address, program });
  }
  return [...found.values()].sort((a, b) => a.port - b.port);
}

/** Removes a temporary folder this mod made under the app's data folder. */
export async function removeScratch(path) {
  if (!path || !path.includes("/data/remote/")) return;
  if (windowsHere()) await ps(`Remove-Item -LiteralPath ${psq(path)} -Recurse -Force -ErrorAction SilentlyContinue`).catch(() => {});
  else await exec("rm", ["-rf", "--", path]).catch(() => {});
}

export { hc };
