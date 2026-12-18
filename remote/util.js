// Small helpers shared by every view of the remote mod: paths, quoting,
// formatting. Nothing here talks to the machine.

import { home, window } from "herdr";

export const ICON = (name) => `mods/remote/icons/${name}.svg`;

/** True when this computer is Windows (and not using WSL paths). */
export function windowsHere() {
  const platform = window()?.platform;
  if (platform) return platform === "windows";
  return /^[a-z]:[\\/]/i.test(home() ?? "");
}

export const isWinPath = (p) => /^[a-z]:([\\/]|$)/i.test(p ?? "") || (p ?? "").startsWith("\\\\");

/** POSIX single quoting, safe for any byte except NUL. */
export const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";

/** A path inside a folder, keeping the folder's separator style. */
export function join(dir, name) {
  if (isWinPath(dir)) return dir.replace(/[\\/]+$/, "") + "\\" + name;
  if (!dir || dir === "/") return "/" + name;
  return dir.replace(/\/+$/, "") + "/" + name;
}

export function parent(p) {
  if (!p) return p;
  if (isWinPath(p)) {
    const trimmed = p.replace(/[\\/]+$/, "");
    if (/^[a-z]:$/i.test(trimmed)) return trimmed + "\\";
    const cut = trimmed.lastIndexOf("\\") >= 0 ? trimmed.lastIndexOf("\\") : trimmed.lastIndexOf("/");
    const up = cut >= 0 ? trimmed.slice(0, cut) : trimmed;
    return /^[a-z]:$/i.test(up) ? up + "\\" : up;
  }
  if (p === "/") return "/";
  const trimmed = p.replace(/\/+$/, "");
  const cut = trimmed.lastIndexOf("/");
  return cut <= 0 ? "/" : trimmed.slice(0, cut);
}

export function baseName(p) {
  const parts = String(p ?? "").replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

/** Breadcrumbs: [{ label, path }] from the root down. */
export function crumbs(p) {
  if (!p) return [];
  if (isWinPath(p)) {
    const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
    const out = [];
    let acc = "";
    for (const [i, part] of parts.entries()) {
      acc = i === 0 ? part + "\\" : join(acc, part);
      out.push({ label: i === 0 ? part : part, path: acc });
    }
    return out;
  }
  const out = [{ label: "/", path: "/" }];
  let acc = "";
  for (const part of p.split("/").filter(Boolean)) {
    acc += "/" + part;
    out.push({ label: part, path: acc });
  }
  return out;
}

export function formatSize(n) {
  if (n == null || Number.isNaN(n)) return "";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

const pad = (n) => String(n).padStart(2, "0");
export function formatTime(seconds) {
  if (!seconds) return "";
  const d = new Date(seconds * 1000);
  const now = new Date();
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.toDateString() === now.toDateString()) return `Today ${time}`;
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return d.getFullYear() === now.getFullYear() ? `${date.slice(5)} ${time}` : date;
}

export const shortId = () => (Date.now().toString(36) + Math.random().toString(36).slice(2, 6)).slice(-8);

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function base64(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const [a, b, c] = [bytes[i], bytes[i + 1], bytes[i + 2]];
    const n = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (b === undefined ? "=" : B64[(n >> 6) & 63]) + (c === undefined ? "=" : B64[n & 63]);
  }
  return out;
}

/** PowerShell's -EncodedCommand wants base64 of UTF-16LE. */
export function psEncode(script) {
  const bytes = [];
  for (let i = 0; i < script.length; i++) {
    const code = script.charCodeAt(i);
    bytes.push(code & 255, code >> 8);
  }
  return base64(bytes);
}

/** A PowerShell single-quoted literal. */
export const psq = (s) => "'" + String(s).replace(/['‘’‚‛]/g, "$&$&") + "'";

/** One sftp batch-file argument: double quotes, with \ and " escaped. */
export const sftpArg = (s) => '"' + String(s).replace(/\\/g, "/").replace(/"/g, '\\"') + '"';

/** Text editor language from a file name, as the app's Files panel names them. */
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", cjs: "js", toml: "yaml", yml: "yaml", jsonc: "json", svelte: "html", vue: "html", htm: "html", py: "python", rs: "rust", sh: "bash", zsh: "bash", md: "markdown" };
export function languageOf(name) {
  const ext = String(name).includes(".") ? String(name).split(".").pop().toLowerCase() : "txt";
  return LANG[ext] ?? ext;
}
