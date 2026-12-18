// The places the mod can open: this computer, the machines added to
// herdr-core (`hc machine ls`), and the hosts in ~/.ssh/config that aren't
// added yet. A host is plain data so it can travel in props and storage:
//   { id, kind: "local" | "machine" | "ssh", label, sub, on, target }
// `on` is the herdr-core machine name (commands run there through the core);
// `target` is what ssh/sftp reach it with, or null when the machine is only
// reachable through a custom `--via` command.

import { hc, home, readTextFile, exec } from "herdr";
import { windowsHere } from "./util.js";

export const LOCAL = { id: "local", kind: "local", label: "This computer", sub: "local files", on: null, target: null };

async function includeFiles(value) {
  const paths = (value.match(/"[^"]*"|\S+/g) ?? [])
    .map((p) => p.replace(/^"|"$/g, ""))
    .map((p) => (p.startsWith("~/") ? `${home()}/${p.slice(2)}` : p.startsWith("/") || /^[a-z]:[\\/]/i.test(p) ? p : `${home()}/.ssh/${p}`));
  const files = [];
  for (const p of paths) {
    if (!/[*?[]/.test(p)) {
      files.push(p);
      continue;
    }
    if (windowsHere()) continue;
    const r = await exec("sh", ["-c", 'IFS=; for p in "$@"; do for f in $p; do [ -f "$f" ] && printf "%s\\n" "$f"; done; done', "sh", p]).catch(() => null);
    files.push(...(r?.stdout ?? "").split("\n").filter(Boolean));
  }
  return files;
}

async function parseConfig(text, hosts = [], depth = 0) {
  let cur = null;
  for (const raw of (text ?? "").split("\n")) {
    const m = raw.trim().match(/^([^\s#=]+)\s*=?\s*(.*)$/);
    if (!m) continue;
    const [key, value] = [m[1].toLowerCase(), m[2].trim()];
    if (key === "host" || key === "match") {
      const names = key === "host" ? value.split(/\s+/).filter((h) => h && !/[*?!]/.test(h) && !hosts.some((x) => x.alias === h)) : [];
      cur = names.length ? { alias: names[0], hostname: null, user: null } : null;
      if (cur) hosts.push(cur);
    } else if (key === "include" && depth < 16) {
      for (const f of await includeFiles(value)) await parseConfig(await readTextFile(f).catch(() => null), hosts, depth + 1);
    } else if (cur && key === "hostname") cur.hostname = value;
    else if (cur && key === "user") cur.user = value;
  }
  return hosts;
}

/** Every host, this computer first. Never rejects. */
export async function loadHosts() {
  const list = [LOCAL];
  let machines = [];
  try {
    const r = await hc(["machine", "ls", "--json"]);
    machines = r.code === 0 ? (JSON.parse(r.stdout).machines ?? []) : [];
  } catch {
    machines = [];
  }
  for (const m of machines) {
    list.push({
      id: `m:${m.name}`,
      kind: "machine",
      label: m.name,
      sub: m.via ? "herdr machine" : m.target,
      on: m.name,
      target: m.via ? null : m.target,
      state: m.state ?? null,
      temporary: !!m.temporary,
    });
  }
  let configHosts = [];
  try {
    configHosts = await parseConfig(await readTextFile(`${home()}/.ssh/config`).catch(() => null));
  } catch {
    configHosts = [];
  }
  for (const h of configHosts) {
    if (machines.some((m) => m.target === h.alias || m.name === h.alias)) continue;
    list.push({
      id: `s:${h.alias}`,
      kind: "ssh",
      label: h.alias,
      sub: [h.user, h.hostname].filter(Boolean).join("@") || "ssh config",
      on: null,
      target: h.alias,
    });
  }
  return list;
}

/** ssh's destination and port for a target: `vps`, `me@1.2.3.4`, `me@1.2.3.4:2222`. */
export function sshDest(target) {
  const m = /^(.*):(\d+)$/.exec(target ?? "");
  return m && !m[1].includes(":") ? { dest: m[1], port: m[2] } : { dest: target, port: null };
}

/** Options every non-interactive ssh/sftp call shares. Reuses one connection on Unix. */
export function sshOptions(host, { portFlag = "-p" } = {}) {
  const { dest, port } = sshDest(host.target);
  const args = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"];
  // One shared connection per host makes browsing fast. ssh refuses socket
  // paths of 108 bytes or more (%C is 40), so skip it for very deep homes.
  if (!windowsHere() && `${home()}/.ssh/hr-`.length + 40 < 100) args.push("-o", "ControlMaster=auto", "-o", "ControlPath=~/.ssh/hr-%C", "-o", "ControlPersist=120");
  if (port) args.push(portFlag, port);
  return { args, dest };
}

export const hostKey = (h) => h?.id ?? "local";
export const canSsh = (h) => h && h.kind !== "local" && !!h.target;
