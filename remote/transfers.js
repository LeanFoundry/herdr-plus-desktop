// Copies between hosts. Each transfer runs as a herdr-core terminal
// (`hc run --bg`), so it keeps going when the window or the tab closes, and
// its screen carries sftp's own progress meter, which the mod reads.
//
//   this computer → server   sftp put        server → this computer  sftp get
//   server → server          get into a scratch folder here, then put
//   same host                cp / Copy-Item
//   herdr machine reached through a custom --via command (no ssh target):
//                            tar through `hc exec -i` (Linux/macOS here)

import { hc, appHome } from "herdr";
import * as fs from "fs/promises";
import { sshOptions, canSsh } from "./hosts.js";
import { copyHere, moveHere, removeScratch } from "./ops.js";
import { baseName, parent, join, sftpArg, shortId, windowsHere } from "./util.js";

const scratchDir = () => `${appHome()}/data/remote`;

async function batchFile(lines) {
  await fs.mkdir(scratchDir(), { recursive: true }).catch(() => {});
  const path = `${scratchDir()}/batch-${shortId()}.txt`;
  await fs.writeFile(path, ["progress", ...lines, ""].join("\n"));
  return path;
}

function sftpArgv(host, batch) {
  const { args, dest } = sshOptions(host, { portFlag: "-P" });
  return ["sftp", "-b", batch, ...args, dest];
}

/** Last progress line of sftp/scp on a terminal screen. */
export function parseProgress(screen) {
  let last = null;
  let done = 0;
  for (const line of (screen ?? "").split("\n")) {
    const m = /^(.*?)\s+(\d{1,3})%\s+(\S+)\s+(\S+\/s)\s+(\S+)/.exec(line.trimEnd());
    if (!m) continue;
    last = { file: m[1].trim(), pct: Number(m[2]), size: m[3], speed: m[4], eta: m[5] };
    if (m[2] === "100") done++;
  }
  return last ? { ...last, done } : null;
}

function lastError(screen) {
  const lines = (screen ?? "").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("sftp>") && !/%\s+\S+\s+\S+\/s/.test(l) && !/^(Entering|Retrieving|Uploading|Fetching|Progress meter)/.test(l));
  const tail = [...new Set(lines.slice(-3))];
  return tail.join(" · ") || null;
}

export class Transfers {
  constructor(onChange) {
    this.jobs = [];
    this.onChange = onChange;
    this.polling = false;
  }

  get running() {
    return this.jobs.filter((j) => j.state === "running" || j.state === "queued").length;
  }

  /**
   * Copies `paths` (absolute, on `src`) into folder `dir` on `dst`.
   * `move` (same host only) moves instead of copying.
   */
  add(src, paths, dst, dir, cx, { move = false } = {}) {
    if (!paths.length) return null;
    const names = paths.map(baseName);
    const job = {
      id: shortId(),
      src,
      dst,
      paths,
      dir,
      label: names.length === 1 ? names[0] : `${names.length} items`,
      direction: src.kind === "local" && dst.kind !== "local" ? "up" : src.kind !== "local" && dst.kind === "local" ? "down" : "copy",
      state: "queued",
      progress: null,
      error: null,
      addr: null,
      stages: [],
      startedAt: Date.now(),
      move,
    };
    this.jobs.unshift(job);
    this.start(job, cx);
    return job;
  }

  async plan(job) {
    const { src, dst, paths, dir } = job;
    if (src.id === dst.id) return { local: true };
    const viaMachine = (h) => h.kind === "machine" && !h.target;
    if (src.kind === "local" && canSsh(dst)) {
      return { stages: [{ host: dst, batch: await batchFile(paths.map((p) => `put -r ${sftpArg(p)} ${sftpArg(dir + "/")}`)) }] };
    }
    if (canSsh(src) && dst.kind === "local") {
      return { stages: [{ host: src, batch: await batchFile(paths.map((p) => `get -r ${sftpArg(p)} ${sftpArg(windowsHere() ? dir.replace(/\\/g, "/") + "/" : dir + "/")}`)) }] };
    }
    if (canSsh(src) && canSsh(dst)) {
      const tmp = `${scratchDir()}/xfer-${job.id}`;
      await fs.mkdir(tmp, { recursive: true });
      job.scratch = tmp;
      return {
        stages: [
          { host: src, batch: await batchFile(paths.map((p) => `get -r ${sftpArg(p)} ${sftpArg(tmp + "/")}`)) },
          { host: dst, batch: await batchFile(paths.map((p) => `put -r ${sftpArg(join(tmp, baseName(p)).replace(/\\/g, "/"))} ${sftpArg(dir + "/")}`)) },
        ],
      };
    }
    if (!windowsHere() && src.kind === "local" && viaMachine(dst)) {
      const from = parent(paths[0]);
      return { stages: [{ argv: ["sh", "-c", 'src=$1; m=$2; dst=$3; shift 3; tar -C "$src" -cf - -- "$@" | hc exec -i --on "$m" --timeout 600 -- tar -C "$dst" -xf -', "sh", from, dst.on, dir, ...paths.map(baseName)] }] };
    }
    if (!windowsHere() && viaMachine(src) && dst.kind === "local") {
      const from = parent(paths[0]);
      return { stages: [{ argv: ["sh", "-c", 'm=$1; src=$2; dst=$3; shift 3; hc exec --on "$m" --timeout 600 -- tar -C "$src" -cf - -- "$@" | tar -C "$dst" -xf -', "sh", src.on, from, dir, ...paths.map(baseName)] }] };
    }
    throw new Error(`Can't copy between ${src.label} and ${dst.label} directly yet. Copy to This computer first.`);
  }

  start(job, cx) {
    cx.spawn(async (cx) => {
      try {
        const plan = await this.plan(job);
        if (plan.local) {
          job.state = "running";
          this.onChange(cx);
          await (job.move ? moveHere : copyHere)(job.src, job.paths, job.dir);
          job.state = "done";
          this.finish(job, cx);
          return;
        }
        job.stages = plan.stages;
        job.stage = 0;
        await this.runStage(job, cx);
      } catch (e) {
        job.state = "failed";
        job.error = String(e?.message ?? e).replace(/^Error:\s*/, "");
        this.finish(job, cx);
      }
    });
  }

  async runStage(job, cx) {
    const stage = job.stages[job.stage];
    const argv = stage.argv ?? sftpArgv(stage.host, stage.batch);
    const r = await hc(["run", "--bg", "--json", "--no-parent", "--name", `rx-${job.id}-${job.stage}`, "--label", "herdr.remote=transfer", "--", ...argv]);
    if (r.code !== 0) throw new Error((r.stderr || r.stdout || "Couldn't start the transfer").trim());
    job.addr = JSON.parse(r.stdout).address;
    job.state = "running";
    this.onChange(cx);
    this.poll(cx);
  }

  poll(cx) {
    if (this.polling) return;
    this.polling = true;
    cx.spawn(async (cx) => {
      try {
        while (this.jobs.some((j) => j.state === "running" && j.addr)) {
          for (const job of this.jobs.filter((j) => j.state === "running" && j.addr)) await this.check(job, cx);
          this.onChange(cx);
          await cx.sleep(700);
        }
      } finally {
        this.polling = false;
      }
    });
  }

  async check(job, cx) {
    const addr = job.addr;
    const [info, screen] = await Promise.all([hc(["get", addr, "--json"]).catch(() => null), hc(["read", addr, "--lines", "12"]).catch(() => null)]);
    const text = screen?.code === 0 ? screen.stdout : "";
    const progress = parseProgress(text);
    if (progress) job.progress = progress;
    let state = null;
    try {
      state = info?.code === 0 ? JSON.parse(info.stdout) : null;
    } catch {
      state = null;
    }
    if (!state || state.state !== "finished") return;
    await hc(["rm", addr]).catch(() => {});
    job.addr = null;
    if (job.state === "canceled") return;
    if (state.exit_code === 0) {
      if (job.stage + 1 < job.stages.length) {
        job.stage++;
        job.progress = null;
        await this.runStage(job, cx).catch((e) => {
          job.state = "failed";
          job.error = String(e?.message ?? e);
        });
        if (job.state === "failed") this.finish(job, cx);
        return;
      }
      job.state = "done";
    } else {
      job.state = "failed";
      job.error = lastError(text) ?? `exited with ${state.exit_code}`;
    }
    this.finish(job, cx);
  }

  finish(job, cx) {
    job.finishedAt = Date.now();
    for (const stage of job.stages ?? []) if (stage.batch) fs.unlink(stage.batch).catch(() => {});
    if (job.scratch) removeScratch(job.scratch);
    this.onChange(cx, job);
  }

  cancel(job, cx) {
    if (job.state !== "running" && job.state !== "queued") return;
    job.state = "canceled";
    const addr = job.addr;
    job.addr = null;
    cx.spawn(async (cx) => {
      if (addr) {
        await hc(["kill", addr]).catch(() => {});
        await cx.sleep(300);
        await hc(["rm", addr]).catch(() => {});
      }
      this.finish(job, cx);
    });
  }

  retry(job, cx) {
    this.jobs = this.jobs.filter((j) => j !== job);
    this.add(job.src, job.paths, job.dst, job.dir, cx, { move: job.move });
  }

  clearFinished() {
    this.jobs = this.jobs.filter((j) => j.state === "running" || j.state === "queued");
  }
}
