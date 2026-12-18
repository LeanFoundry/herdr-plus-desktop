// SFTP: two file panels side by side, like Termius. Pick a host on each side,
// then drag files from one panel to the other (or drop them in from your file
// manager) to copy them. Double-click a folder to open it and a file to edit
// it. Right-click for everything else.

import { div } from "gpui-kit";
import { v_flex, h_flex, Input, InputState, ScrollHandle } from "gpui-base";
import { theme, run, settings, pickFiles, home, spaces, openOverlay } from "herdr";
import { LOCAL, loadHosts, hostKey, sshOptions } from "./hosts.js";
import * as ops from "./ops.js";
import { Transfers } from "./transfers.js";
import { ensureTunnels } from "./tunnels.js";
import { shortcutState, addShortcuts, shortcutLabel } from "./keys.js";
import { icon, iconButton, button, modal, menu, hostIcon, hostDot, inputBox } from "./ui.js";
import { join, parent, crumbs, formatSize, formatTime, baseName, isWinPath, q } from "./util.js";

const STORE = "remote.files.v1";

/** The root, then "…", then the last three folders. */
function shortCrumbs(all) {
  return all.length <= 5 ? all : [all[0], { gap: true }, ...all.slice(-3)];
}

/**
 * Sort key: lower case, with every run of digits padded so plain string
 * order puts file2 before file10. Made once per entry, not per comparison:
 * big folders sort thousands of times per listing.
 */
function sortKey(entry) {
  if (entry.k === undefined) entry.k = entry.name.toLowerCase().replace(/\d+/g, (d) => d.replace(/^0+(?=\d)/, "").padStart(20, "0"));
  return entry.k;
}

/**
 * Folders first, then by name, size or date. Each entry gets one key string
 * and the engine's own string sort orders them: no script runs per
 * comparison, which keeps folders of thousands of files fast.
 */
function sortEntries(list, key, asc) {
  const pad = (n) => String(Math.max(0, Math.floor(Number(n) || 0))).padStart(16, "0");
  const dirs = [];
  const files = [];
  list.forEach((e, i) => {
    const k = key === "size" ? `${pad(e.size)}\u0001${sortKey(e)}` : key === "mtime" ? `${pad(e.mtime)}\u0001${sortKey(e)}` : sortKey(e);
    (e.dir ? dirs : files).push(`${k}\u0000${i}`);
  });
  dirs.sort();
  files.sort();
  if (!asc) {
    dirs.reverse();
    files.reverse();
  }
  const back = (s) => list[Number(s.slice(s.lastIndexOf("\u0000") + 1))];
  return dirs.map(back).concat(files.map(back));
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const ROW_HEIGHT = 30;
// Rows built beyond the visible ones on each side. Only these are real
// elements; the rest of a long folder is two spacers, so a folder of
// thousands of files costs about the same per frame as a small one.
const ROW_BUFFER = 40;

function newPanel(idx) {
  return {
    idx,
    host: null,
    path: "",
    entries: [],
    limited: false,
    loading: false,
    error: null,
    sel: new Set(),
    anchor: null,
    sort: { key: "name", asc: true },
    hidden: false,
    filter: "",
    back: [],
    picking: idx === 1,
    editingPath: false,
    gen: 0,
    scroll: ScrollHandle.new(),
    win: { start: 0, end: 0 },
    toTop: false,
    visibleMemo: null,
  };
}

export class FilesPage {
  constructor(view, cx) {
    this.view = view;
    this.hosts = [LOCAL];
    this.panels = [newPanel(0), newPanel(1)];
    this.active = 0;
    this.menu = null;
    this.dialog = null;
    this.press = null;
    this.drag = null;
    this.hover = { panel: null, row: null };
    this.origin = { x: 0, y: 0 };
    this.size = { width: 0, height: 0 };
    this.showTransfers = true;
    this.notice = null;
    this.focus = cx.focus_handle();
    this.transfers = new Transfers((cx, job) => this.transferChanged(cx, job));
    this.pathInputs = [0, 1].map((i) => this.makeInput("Type a path and press Enter", (v, cx) => this.openPath(this.panels[i], v, cx)));
    this.filterInputs = [0, 1].map((i) => {
      const s = InputState.new({ placeholder: "Filter" });
      s.on("change", (_e, cx) => {
        this.panels[i].filter = s.value();
        cx.notify();
      });
      return s;
    });
    this.searchInputs = [0, 1].map(() => {
      const s = InputState.new({ placeholder: "Search hosts" });
      s.on("change", (_e, cx) => cx.notify());
      return s;
    });
    this.dialogInput = InputState.new({ placeholder: "" });
    this.dialogInput.on("submit", (_e, cx) => this.dialog?.ok(cx));
    this.restore(cx);
    cx.spawn(async (cx) => {
      await ensureTunnels();
      this.shortcuts = await shortcutState();
      cx.notify();
    });
    cx.timer.every(60000, (cx) => cx.spawn(async () => ensureTunnels()));
  }

  makeInput(placeholder, onSubmit) {
    const s = InputState.new({ placeholder });
    s.on("submit", (_e, cx) => onSubmit(s.value().trim(), cx));
    s.on("blur", (_e, cx) => {
      for (const p of this.panels) if (this.pathInputs?.[p.idx] === s) p.editingPath = false;
      cx.notify();
    });
    return s;
  }

  // ---- state ---------------------------------------------------------------

  restore(cx) {
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(STORE) ?? "null");
    } catch {
      saved = null;
    }
    cx.spawn(async (cx) => {
      this.hosts = await loadHosts();
      const wanted = saved?.panels ?? [{ host: "local", path: "" }, null];
      for (const [i, w] of wanted.entries()) {
        const host = w && this.hosts.find((h) => h.id === w.host);
        const panel = this.panels[i];
        if (host) {
          panel.hidden = !!w.hidden;
          panel.picking = false;
          this.open(panel, host, w.path ?? "", cx);
        } else if (i === 0) {
          panel.picking = false;
          this.open(panel, LOCAL, "", cx);
        }
      }
      cx.notify();
    });
  }

  save() {
    localStorage.setItem(STORE, JSON.stringify({ panels: this.panels.map((p) => (p.host ? { host: p.host.id, path: p.path, hidden: p.hidden } : null)) }));
  }

  other(panel) {
    return this.panels[1 - panel.idx];
  }

  open(panel, host, path, cx, { pushBack = true } = {}) {
    if (pushBack && panel.host && (panel.host.id !== host.id || panel.path !== path)) panel.back.push({ host: panel.host, path: panel.path });
    if (panel.host?.id !== host.id) panel.back = panel.back.slice(-30);
    panel.host = host;
    panel.picking = false;
    panel.editingPath = false;
    this.load(panel, path, cx);
  }

  load(panel, path, cx, { keepSelection = false } = {}) {
    const gen = ++panel.gen;
    const host = panel.host;
    panel.loading = true;
    panel.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await ops.list(host, path);
        if (panel.gen !== gen) return;
        const moved = panel.path !== r.path;
        panel.path = r.path;
        panel.entries = r.entries;
        panel.limited = r.limited;
        if (moved) panel.toTop = true;
        this.visible(panel); // sort now, not while drawing
        if (!keepSelection) {
          panel.sel = new Set();
          panel.anchor = null;
        } else {
          const names = new Set(r.entries.map((e) => e.name));
          panel.sel = new Set([...panel.sel].filter((n) => names.has(n)));
        }
        this.save();
      } catch (e) {
        if (panel.gen !== gen) return;
        panel.error = String(e?.message ?? e).replace(/^Error:\s*/, "");
        if (!panel.path) panel.path = path;
      } finally {
        if (panel.gen === gen) panel.loading = false;
        cx.notify();
      }
    });
  }

  refresh(panel, cx) {
    if (panel.host) this.load(panel, panel.path, cx, { keepSelection: true });
  }

  openPath(panel, value, cx) {
    panel.editingPath = false;
    if (!value || !panel.host) return cx.notify();
    const path = value === "~" ? "" : value.startsWith("~/") && panel.host.kind === "local" ? join(home(), value.slice(2)) : value;
    this.open(panel, panel.host, path, cx);
  }

  goBack(panel, cx) {
    const prev = panel.back.pop();
    if (prev) this.open(panel, prev.host, prev.path, cx, { pushBack: false });
  }

  goUp(panel, cx) {
    if (panel.host && parent(panel.path) !== panel.path) this.open(panel, panel.host, parent(panel.path), cx);
  }

  /** First and last row on screen, from the scroll area's position. */
  shownRows(panel) {
    let top = 0;
    let height = 800;
    try {
      top = panel.scroll.offset().y;
      height = panel.scroll.viewport_size().height || height;
    } catch {
      // Not laid out yet: treat it as at the top.
    }
    const first = Math.floor(Math.max(0, top - 4) / ROW_HEIGHT);
    return { first, last: first + Math.ceil(height / ROW_HEIGHT) };
  }

  /** Which rows to build: the ones on screen and ROW_BUFFER more each side. */
  rowWindow(panel, count) {
    if (panel.toTop) return { start: 0, end: Math.min(count, ROW_BUFFER * 3) };
    const { first, last } = this.shownRows(panel);
    const start = Math.max(0, Math.min(first, count) - ROW_BUFFER);
    return { start, end: Math.min(count, last + ROW_BUFFER) };
  }

  /** Re-render once scrolling gets near the edge of the rows built. */
  followScroll(cx) {
    const margin = ROW_BUFFER / 2;
    for (const panel of this.panels) {
      if (!panel.host || panel.picking) continue;
      const count = this.visible(panel).length;
      const { first, last } = this.shownRows(panel);
      if ((panel.win.start > 0 && first < panel.win.start + margin) || (panel.win.end < count && last > panel.win.end - margin)) {
        cx.notify();
        return;
      }
    }
  }

  /** The rows to show, filtered and sorted; cached until any input changes. */
  visible(panel) {
    const f = panel.filter.trim().toLowerCase();
    const { key, asc } = panel.sort;
    const memo = panel.visibleMemo;
    if (memo && memo.entries === panel.entries && memo.f === f && memo.key === key && memo.asc === asc && memo.hidden === panel.hidden) return memo.list;
    const list = sortEntries(
      panel.entries.filter((e) => (panel.hidden || !e.name.startsWith(".")) && (!f || e.name.toLowerCase().includes(f))),
      key,
      asc,
    );
    panel.visibleMemo = { entries: panel.entries, f, key, asc, hidden: panel.hidden, list };
    return list;
  }

  selectedPaths(panel) {
    return [...panel.sel].map((n) => join(panel.path, n));
  }

  // ---- actions -------------------------------------------------------------

  activate(panel, entry, cx) {
    if (entry.dir) return this.open(panel, panel.host, join(panel.path, entry.name), cx);
    this.edit(panel.host, join(panel.path, entry.name));
  }

  edit(host, path) {
    run("tab.new", { mod: "remote", name: baseName(path), props: { view: "editor", host, path } });
  }

  /**
   * Copy (or move) paths into dir on dst, first asking before anything there
   * with the same name is replaced.
   */
  send(src, paths, dst, dir, cx, { move = false } = {}) {
    cx.spawn(async (cx) => {
      const shown = this.panels.find((p) => p.host?.id === dst.id && p.path === dir && !p.loading);
      let existing = shown?.entries.map((e) => e.name);
      if (!existing) existing = await ops.list(dst, dir).then((r) => r.entries.map((e) => e.name), () => []);
      const clash = paths.map(baseName).filter((n) => existing.includes(n));
      const go = (cx) => {
        if (src.id === dst.id && !move) {
          const panel = this.panels.find((p) => p.host?.id === dst.id) ?? this.panels[0];
          this.act(panel, cx, "Copy", () => ops.copyHere(dst, paths, dir));
        } else {
          this.transfers.add(src, paths, dst, dir, cx, { move });
          this.showTransfers = true;
        }
        cx.notify();
      };
      if (!clash.length) return go(cx);
      const names = clash.length === 1 ? clash[0] : `${clash.length} items`;
      this.ask(
        {
          title: `Replace ${names}?`,
          detail: `${clash.length === 1 ? "It already exists" : `These already exist: ${clash.slice(0, 4).join(", ")}${clash.length > 4 ? "…" : ""}`} in ${baseName(dir) || dir} on ${dst.label}. Folders are merged, files with the same name are overwritten.`,
          okLabel: "Replace",
          danger: true,
          ok: (cx) => {
            this.closeDialog(cx);
            go(cx);
          },
        },
        cx,
      );
    });
  }

  copyAcross(panel, cx, paths = this.selectedPaths(panel), targetDir = null) {
    const other = this.other(panel);
    if (!other.host || !paths.length) {
      this.say("Pick a host on the other side first", true, cx);
      return;
    }
    this.send(panel.host, paths, other.host, targetDir ?? other.path, cx);
  }

  transferChanged(cx, job) {
    if (job && job.state === "done") {
      for (const p of this.panels) {
        if (p.host?.id === job.dst.id && (p.path === job.dir || job.dir.startsWith(p.path))) this.refresh(p, cx);
        if (job.move && p.host?.id === job.src.id) this.refresh(p, cx);
      }
    }
    cx.notify();
  }

  addKeys(cx) {
    cx.spawn(async (cx) => {
      try {
        const taken = await addShortcuts();
        this.shortcuts = await shortcutState();
        this.say(
          taken.length
            ? `${taken.join(" and ")} already ${taken.length === 1 ? "does" : "do"} something else, so ${taken.length === 1 ? "it was" : "they were"} left alone`
            : `${shortcutLabel("files")} opens SFTP, ${shortcutLabel("tunnels")} port forwarding`,
          taken.length > 0,
          cx,
        );
      } catch (e) {
        this.say(String(e?.message ?? e), true, cx);
      }
    });
  }

  say(text, error, cx) {
    this.notice = { text, error, at: Date.now() };
    cx.notify();
    cx.timer.after(4000, (cx) => {
      if (this.notice && Date.now() - this.notice.at >= 3900) this.notice = null;
      cx.notify();
    });
  }

  ask(dialog, cx) {
    this.menu = null;
    this.dialog = dialog;
    if (dialog.input !== undefined) {
      this.dialogInput.set_value(dialog.input);
      this.dialogInput.focus();
    }
    cx.notify();
  }

  closeDialog(cx) {
    this.dialog = null;
    this.dialogInput.blur();
    this.focus.focus();
    cx.notify();
  }

  act(panel, cx, label, work) {
    cx.spawn(async (cx) => {
      try {
        await work();
        this.refresh(panel, cx);
        const o = this.other(panel);
        if (o.host?.id === panel.host?.id && o.path === panel.path) this.refresh(o, cx);
      } catch (e) {
        this.say(`${label}: ${String(e?.message ?? e).replace(/^Error:\s*/, "")}`, true, cx);
      }
    });
  }

  newFolder(panel, cx) {
    this.ask({
      title: "New folder",
      input: "",
      okLabel: "Create",
      ok: (cx) => {
        const name = this.dialogInput.value().trim();
        if (!name) return;
        this.closeDialog(cx);
        this.act(panel, cx, "New folder", () => ops.mkdir(panel.host, join(panel.path, name)));
      },
    }, cx);
  }

  newFile(panel, cx) {
    this.ask({
      title: "New file",
      input: "",
      okLabel: "Create",
      ok: (cx) => {
        const name = this.dialogInput.value().trim();
        if (!name) return;
        this.closeDialog(cx);
        const path = join(panel.path, name);
        cx.spawn(async (cx) => {
          try {
            await ops.touch(panel.host, path);
            this.refresh(panel, cx);
            this.edit(panel.host, path);
          } catch (e) {
            this.say(`New file: ${String(e?.message ?? e)}`, true, cx);
          }
        });
      },
    }, cx);
  }

  rename(panel, entry, cx) {
    this.ask({
      title: `Rename ${entry.name}`,
      input: entry.name,
      okLabel: "Rename",
      ok: (cx) => {
        const name = this.dialogInput.value().trim();
        if (!name || name === entry.name) return this.closeDialog(cx);
        this.closeDialog(cx);
        this.act(panel, cx, "Rename", () => ops.rename(panel.host, join(panel.path, entry.name), join(panel.path, name)));
      },
    }, cx);
  }

  remove(panel, cx) {
    const names = [...panel.sel];
    if (!names.length) return;
    this.ask({
      title: names.length === 1 ? `Delete ${names[0]}?` : `Delete ${names.length} items?`,
      detail: `${names.length === 1 ? "It is" : "They are"} removed from ${panel.host.label} for good${panel.entries.some((e) => e.dir && panel.sel.has(e.name)) ? ", folders with everything inside" : ""}.`,
      okLabel: "Delete",
      danger: true,
      ok: (cx) => {
        this.closeDialog(cx);
        this.act(panel, cx, "Delete", () => ops.remove(panel.host, names.map((n) => join(panel.path, n))));
      },
    }, cx);
  }

  openTerminal(panel, dir) {
    const host = panel.host;
    if (host.kind === "local") return run("tab.new", { folder: dir, name: baseName(dir) });
    if (host.kind === "machine") {
      const space = spaces().find((s) => s.machine === host.on);
      return space ? run("tab.new", { space: space.id, folder: dir, name: baseName(dir) }) : run("space.new", { machine: host.on, folder: dir });
    }
    const { args, dest } = sshOptions(host);
    const opts = args.filter((a, i) => !(a === "BatchMode=yes" || args[i + 1] === "BatchMode=yes"));
    return run("tab.new", { name: host.label, argv: ["ssh", "-t", ...opts, dest, `cd ${q(dir)} && exec "\${SHELL:-sh}" -l`] });
  }

  uploadPicked(panel, cx) {
    cx.spawn(async (cx) => {
      const files = await pickFiles({ prompt: "Upload", multiple: true }).catch(() => null);
      if (!files?.length) return;
      this.send(LOCAL, files, panel.host, panel.path, cx);
    });
  }

  dropped(panel, paths, cx) {
    if (!panel.host || !paths?.length) return;
    const dir = this.hover.row?.panel === panel.idx && this.hover.row.dir ? join(panel.path, this.hover.row.name) : panel.path;
    this.send(LOCAL, paths, panel.host, dir, cx);
  }

  // ---- selection, drag ------------------------------------------------------

  rowDown(panel, entry, list, e, cx) {
    this.active = panel.idx;
    this.menu = null;
    this.focus.focus();
    const m = e.modifiers ?? {};
    if (e.click_count >= 2) {
      this.press = null;
      return this.activate(panel, entry, cx);
    }
    if (m.shift && panel.anchor !== null) {
      const names = list.map((x) => x.name);
      const [a, b] = [names.indexOf(panel.anchor), names.indexOf(entry.name)].sort((x, y) => x - y);
      if (a >= 0 && b >= 0) panel.sel = new Set(names.slice(a, b + 1));
    } else if (m.control || m.platform) {
      if (panel.sel.has(entry.name)) panel.sel.delete(entry.name);
      else panel.sel.add(entry.name);
      panel.anchor = entry.name;
    } else if (!panel.sel.has(entry.name)) {
      panel.sel = new Set([entry.name]);
      panel.anchor = entry.name;
    }
    this.press = { panel: panel.idx, entry, x: e.position.x, y: e.position.y, plain: !m.shift && !m.control && !m.platform };
    cx.notify();
  }

  rowUp(panel, entry, cx) {
    // A plain click on an already-selected row (that didn't turn into a drag)
    // selects just that row.
    if (this.press && !this.drag && this.press.plain && this.press.entry.name === entry.name && panel.sel.size > 1) {
      panel.sel = new Set([entry.name]);
      panel.anchor = entry.name;
      cx.notify();
    }
  }

  windowMove(e, cx) {
    // Dragging a scrollbar sends no wheel events; catch up on mouse moves.
    if (e.pressed_button === "left" && !this.drag) this.followScroll(cx);
    if (!this.press && !this.drag) return;
    if (e.pressed_button !== "left") {
      this.press = null;
      if (this.drag) {
        this.drag = null;
        cx.notify();
      }
      return;
    }
    if (this.press && !this.drag) {
      if (Math.abs(e.position.x - this.press.x) + Math.abs(e.position.y - this.press.y) < 6) return;
      const panel = this.panels[this.press.panel];
      this.drag = { from: panel.idx, names: [...panel.sel], x: e.position.x, y: e.position.y };
    }
    this.drag.x = e.position.x;
    this.drag.y = e.position.y;
    cx.notify();
  }

  windowUp(_e, cx) {
    const drag = this.drag;
    this.press = null;
    this.drag = null;
    if (!drag) return;
    const target = this.hover.panel;
    const from = this.panels[drag.from];
    if (target === null || !from.host) return cx.notify();
    const to = this.panels[target];
    const row = this.hover.row?.panel === target && this.hover.row.dir && !(target === drag.from && drag.names.includes(this.hover.row.name)) ? this.hover.row : null;
    const paths = drag.names.map((n) => join(from.path, n));
    if (!to.host) return this.say("Pick a host on that side first", true, cx);
    if (target === drag.from) {
      if (row) this.send(from.host, paths, to.host, join(to.path, row.name), cx, { move: true });
      return cx.notify();
    }
    const dir = row ? join(to.path, row.name) : to.path;
    this.send(from.host, paths, to.host, dir, cx);
  }

  setHover(kind, value, hovered, cx) {
    if (kind === "panel") {
      if (hovered) this.hover.panel = value;
      else if (this.hover.panel === value) this.hover.panel = null;
    } else if (hovered) this.hover.row = value;
    else if (this.hover.row && value && this.hover.row.panel === value.panel && this.hover.row.name === value.name) this.hover.row = null;
    if (this.drag) cx.notify();
  }

  // ---- menus -----------------------------------------------------------------

  local(pos) {
    const zoom = settings()?.zoom || 1;
    return { x: (pos.x - this.origin.x) / zoom, y: (pos.y - this.origin.y) / zoom };
  }

  rowMenu(panel, entry, e, cx) {
    this.active = panel.idx;
    if (entry && !panel.sel.has(entry.name)) {
      panel.sel = new Set([entry.name]);
      panel.anchor = entry.name;
    }
    const other = this.other(panel);
    const toLabel = other.host ? (other.host.kind === "local" ? "Download to This computer" : `Copy to ${other.host.label}`) : null;
    const items = [];
    if (entry) {
      items.push(entry.dir ? { label: "Open", icon: "folder", run: (_e, cx) => this.activate(panel, entry, cx) } : { label: "Edit", icon: "pencil", run: (_e, cx) => this.activate(panel, entry, cx) });
      if (toLabel) items.push({ label: panel.sel.size > 1 ? `${toLabel} (${panel.sel.size})` : toLabel, icon: other.host.kind === "local" ? "download" : "upload", run: (_e, cx) => this.copyAcross(panel, cx) });
      if (entry.dir) items.push({ label: "Open terminal here", icon: "terminal", run: () => this.openTerminal(panel, join(panel.path, entry.name)) });
      items.push({ separator: true });
      items.push({ label: "Rename", icon: "pencil", hint: "F2", run: (_e, cx) => this.rename(panel, entry, cx) });
      items.push({ label: "Copy path", icon: "copy", run: (_e, cx) => cx.write_to_clipboard(join(panel.path, entry.name)) });
      items.push({ label: panel.sel.size > 1 ? `Delete ${panel.sel.size} items` : "Delete", icon: "trash", hint: "Del", danger: true, run: (_e, cx) => this.remove(panel, cx) });
      items.push({ separator: true });
    }
    items.push({ label: "New folder", icon: "folder-plus", run: (_e, cx) => this.newFolder(panel, cx) });
    items.push({ label: "New file", icon: "file-plus", run: (_e, cx) => this.newFile(panel, cx) });
    if (panel.host.kind !== "local") items.push({ label: "Upload from this computer…", icon: "upload", run: (_e, cx) => this.uploadPicked(panel, cx) });
    if (!entry) items.push({ label: "Open terminal here", icon: "terminal", run: () => this.openTerminal(panel, panel.path) });
    items.push({ label: panel.hidden ? "Hide hidden files" : "Show hidden files", icon: panel.hidden ? "eye-off" : "eye", run: (_e, cx) => this.toggleHidden(panel, cx) });
    items.push({ label: "Refresh", icon: "refresh", hint: "F5", run: (_e, cx) => this.refresh(panel, cx) });
    const at = this.local(e.position);
    const height = items.reduce((h, i) => h + (i.separator ? 9 : 29), 12);
    this.menu = {
      x: Math.max(4, Math.min(at.x, this.size.width - 226)),
      y: Math.max(4, Math.min(at.y, this.size.height - height - 4)),
      items,
    };
    cx.stop_propagation();
    cx.notify();
  }

  toggleHidden(panel, cx) {
    panel.hidden = !panel.hidden;
    this.save();
    cx.notify();
  }

  // ---- keys -------------------------------------------------------------------

  key(e, cx) {
    const k = e.keystroke;
    if (this.dialog) {
      if (k === "escape") this.closeDialog(cx);
      else if (k === "enter" && this.dialog.input === undefined) this.dialog.ok(cx);
      else return;
      return cx.stop_propagation();
    }
    if (k === "escape") {
      if (this.menu) this.menu = null;
      else this.panels[this.active].sel = new Set();
      cx.notify();
      return cx.stop_propagation();
    }
    const panel = this.panels[this.active];
    if (!panel.host || panel.picking) return;
    const list = this.visible(panel);
    const current = list.findIndex((x) => x.name === panel.anchor);
    const pick = (i) => {
      const entry = list[Math.max(0, Math.min(list.length - 1, i))];
      if (!entry) return;
      panel.sel = new Set([entry.name]);
      panel.anchor = entry.name;
      const index = list.indexOf(entry);
      // Children of the list are: top spacer, the built rows, bottom spacer.
      if (index >= panel.win.start && index < panel.win.end) panel.scroll.scroll_to_item(index - panel.win.start + 1);
      cx.notify();
    };
    if (k === "down") pick(current + 1);
    else if (k === "up") pick(current < 0 ? 0 : current - 1);
    else if (k === "enter") {
      const entry = list.find((x) => x.name === panel.anchor && panel.sel.has(x.name));
      if (entry) this.activate(panel, entry, cx);
    } else if (k === "backspace" || k === "alt-up") this.goUp(panel, cx);
    else if (k === "alt-left") this.goBack(panel, cx);
    else if (k === "delete" || k === "cmd-backspace") this.remove(panel, cx);
    else if (k === "f2") {
      const entry = list.find((x) => x.name === panel.anchor);
      if (entry) this.rename(panel, entry, cx);
    } else if (k === "f5" || k === "ctrl-r" || k === "cmd-r") this.refresh(panel, cx);
    else if (k === "ctrl-a" || k === "cmd-a") {
      panel.sel = new Set(list.map((x) => x.name));
      cx.notify();
    } else if (k === "tab") {
      this.active = 1 - this.active;
      cx.notify();
    } else if (k === "ctrl-enter" || k === "cmd-enter" || k === "f6") this.copyAcross(panel, cx);
    else return;
    cx.stop_propagation();
  }

  // ---- render -------------------------------------------------------------------

  render(cx) {
    const t = theme();
    return v_flex()
      .id("remote-files")
      .relative()
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(13)
      .track_focus(this.focus)
      .on_key_down((e, cx) => this.key(e, cx))
      .on_size_change((size, cx) => {
        this.size = size;
        cx.notify();
      })
      .on_mouse_move((e) => {
        if (e.local_position) this.origin = { x: e.position.x - e.local_position.x, y: e.position.y - e.local_position.y };
      })
      .on_window_mouse_move((e, cx) => this.windowMove(e, cx))
      .on_window_mouse_up("left", (e, cx) => this.windowUp(e, cx))
      .child(this.header(t, cx))
      .child(
        h_flex()
          .flex_1()
          .min_h(0)
          .items_stretch()
          .gap(10)
          .px(10)
          .pb(10)
          .child(this.panel(t, this.panels[0], cx))
          .child(this.panel(t, this.panels[1], cx)),
      )
      .when(this.transfers.jobs.length > 0, (el) => el.child(this.transferBar(t, cx)))
      .when(!!this.notice, (el) =>
        el.child(
          h_flex()
            .absolute()
            .bottom(this.transfers.jobs.length ? 170 : 16)
            .left(16)
            .right(16)
            .justify_center()
            .child(
              div()
                .px(14)
                .py(8)
                .rounded(9)
                .bg(this.notice.error ? t.blocked : t.raised)
                .text_color(this.notice.error ? t.solid_foreground : t.foreground)
                .text_size(12.5)
                .shadow_lg()
                .child(this.notice.text),
            ),
        ),
      )
      .when(!!this.menu, (el) => el.child(menu(t, "remote-menu", this.menu.x, this.menu.y, this.menu.items, (cx) => {
        this.menu = null;
        cx.notify();
      })))
      .when(!!this.dialog, (el) => el.child(this.dialogView(t, cx)))
      .when(!!this.drag, (el) => el.child(this.ghost(t)));
  }

  header(t) {
    return h_flex()
      .h(48)
      .flex_none()
      .px(16)
      .gap(10)
      .items_center()
      .child(icon("swap", 18, t.accent))
      .child(div().text_size(15).font_semibold().child("SFTP"))
      .child(div().text_size(12).text_color(t.dim).child("Drag files between the two sides to copy them · drop files here from your computer to upload"))
      .child(div().flex_1())
      .when(this.shortcuts === "free", (el) =>
        el.child(button(t, "add-keys", "Add shortcuts", (_e, cx) => this.addKeys(cx), { kind: "ghost", iconName: "plus", small: true })),
      )
      .when(this.shortcuts === "added", (el) => el.child(div().text_size(11.5).text_color(t.dim).child(`${shortcutLabel("files")} · ${shortcutLabel("tunnels")}`)))
      .child(button(t, "to-tunnels", "Port forwarding", () => run("tab.new", { mod: "remote", name: "Tunnels", props: { view: "tunnels" } }), { kind: "ghost", iconName: "link", small: true }));
  }

  panel(t, panel, cx) {
    const isTarget = this.drag && this.hover.panel === panel.idx && this.drag.from !== panel.idx;
    const focused = this.active === panel.idx;
    return v_flex()
      .id(`panel-${panel.idx}`)
      .flex_1()
      .min_w(0)
      .min_h(0)
      .rounded(12)
      .border_1()
      .border_color(isTarget ? t.accent : focused ? t.input : t.border)
      .bg(isTarget ? t.accent + "14" : t.surface)
      .overflow_hidden()
      .on_hover((h, cx) => this.setHover("panel", panel.idx, h, cx))
      .on_mouse_down("left", () => {
        this.active = panel.idx;
      })
      .on_drop((e, cx) => this.dropped(panel, e.paths, cx))
      .child(this.toolbar(t, panel, cx))
      .child(panel.picking || !panel.host ? this.picker(t, panel, cx) : this.listing(t, panel, cx));
  }

  toolbar(t, panel) {
    const host = panel.host;
    const chip = h_flex()
      .id(`host-${panel.idx}`)
      .h(30)
      .px(10)
      .gap(8)
      .min_w(0)
      .items_center()
      .rounded(8)
      .bg(t.raised)
      .border_1()
      .border_color(t.border)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        panel.picking = !panel.picking || !panel.host;
        cx.notify();
      })
      .child(icon(host ? hostIcon(host) : "search", 15, host ? t.accent : t.muted))
      .child(div().min_w(0).truncate().font_medium().child(host ? host.label : "Select host"))
      .when(!!hostDot(t, host), (el) => el.child(hostDot(t, host)))
      .child(icon("chevron-down", 13, t.dim));
    const bar = h_flex().h(46).flex_none().px(8).gap(4).items_center().border_b(1).border_color(t.border).child(chip).child(div().flex_1());
    if (!host || panel.picking) return bar;
    return bar
      .child(iconButton(t, `back-${panel.idx}`, "arrow-left", (_e, cx) => this.goBack(panel, cx), { disabled: !panel.back.length }))
      .child(iconButton(t, `up-${panel.idx}`, "arrow-up", (_e, cx) => this.goUp(panel, cx), { disabled: parent(panel.path) === panel.path }))
      .child(iconButton(t, `home-${panel.idx}`, "home", (_e, cx) => this.open(panel, host, "", cx)))
      .child(iconButton(t, `refresh-${panel.idx}`, "refresh", (_e, cx) => this.refresh(panel, cx)))
      .child(iconButton(t, `mkdir-${panel.idx}`, "folder-plus", (_e, cx) => this.newFolder(panel, cx)))
      .child(iconButton(t, `hidden-${panel.idx}`, panel.hidden ? "eye" : "eye-off", (_e, cx) => this.toggleHidden(panel, cx), { active: panel.hidden }));
  }

  pathBar(t, panel) {
    const input = this.pathInputs[panel.idx];
    const left = panel.editingPath
      ? div().flex_1().min_w(0).child(inputBox(t, input, { h: 28 }))
      : h_flex()
          .id(`crumbs-${panel.idx}`)
          .flex_1()
          .min_w(0)
          .h(28)
          .px(6)
          .items_center()
          .rounded(7)
          .overflow_hidden()
          .cursor_text()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            panel.editingPath = true;
            input.set_value(panel.path);
            input.focus();
            cx.notify();
          })
          .children(
            shortCrumbs(crumbs(panel.path)).flatMap((c, i, all) => {
              if (c.gap) return [div().flex_none().px(3).text_color(t.dim).child("…")];
              const last = i === all.length - 1;
              const seg = div()
                .id(`crumb-${panel.idx}-${i}`)
                .flex_none()
                .px(3)
                .rounded(4)
                .text_size(12.5)
                .text_color(last ? t.foreground : t.muted)
                .when(last, (el) => el.font_medium())
                .cursor_pointer()
                .hover((s) => s.text_color(t.foreground).bg(t.raised))
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  this.open(panel, panel.host, c.path, cx);
                })
                .child(c.label);
              return i === 0 || all[i - 1].gap || (all[0].label === "/" && i === 1) ? [seg] : [div().flex_none().text_color(t.dim).text_size(12).child(isWinPath(c.path) ? "\\" : "/"), seg];
            }),
          );
    return h_flex()
      .h(38)
      .flex_none()
      .px(8)
      .gap(6)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .child(left)
      .child(div().w(150).flex_none().child(inputBox(t, this.filterInputs[panel.idx], { h: 28 })));
  }

  listing(t, panel, cx) {
    const list = this.visible(panel);
    const win = this.rowWindow(panel, list.length);
    panel.win = win;
    if (panel.toTop) {
      panel.toTop = false;
      panel.scroll.scroll_to_item(0);
    }
    const head = (label, key, width) => {
      const on = panel.sort.key === key;
      return h_flex()
        .id(`sort-${panel.idx}-${key}`)
        .when(width === null, (el) => el.flex_1().min_w(0))
        .when(width !== null, (el) => el.w(width).flex_none().justify_end())
        .gap(4)
        .items_center()
        .cursor_pointer()
        .text_color(on ? t.foreground : t.dim)
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => {
          panel.sort = { key, asc: on ? !panel.sort.asc : true };
          cx.notify();
        })
        .child(label)
        .when(on, (el) => el.child(panel.sort.asc ? "↑" : "↓"));
    };
    const selCount = panel.sel.size;
    const other = this.other(panel);
    return v_flex()
      .flex_1()
      .min_h(0)
      .child(this.pathBar(t, panel))
      .child(
        h_flex()
          .h(28)
          .flex_none()
          .px(14)
          .gap(10)
          .items_center()
          .text_size(11.5)
          .border_b(1)
          .border_color(t.border)
          .child(head("Name", "name", null))
          .child(head("Size", "size", 76))
          .child(head("Modified", "mtime", 104)),
      )
      .child(
        v_flex()
          .id(`list-${panel.idx}`)
          .flex_1()
          .min_h(0)
          .p(4)
          .overflow_y_scrollbar()
          .track_scroll(panel.scroll)
          .on_scroll_wheel((_e, cx) => this.followScroll(cx))
          .on_mouse_down("right", (e, cx) => this.rowMenu(panel, null, e, cx))
          .on_mouse_down("left", (_e, cx) => {
            if (!this.press) {
              panel.sel = new Set();
              cx.notify();
            }
          })
          .child(div().flex_none().h(win.start * ROW_HEIGHT))
          .children(list.slice(win.start, win.end).map((entry, j) => this.row(t, panel, entry, win.start + j, list)))
          .child(div().flex_none().h((list.length - win.end) * ROW_HEIGHT))
          .when(panel.loading && !panel.entries.length, (el) => el.child(this.emptyText(t, "Loading…")))
          .when(!!panel.error, (el) => el.child(this.errorCard(t, panel)))
          .when(!panel.loading && !panel.error && !list.length, (el) => el.child(this.emptyText(t, panel.filter ? "Nothing matches the filter" : "This folder is empty. Drop files here to upload them.")))
          .when(panel.limited, (el) => el.child(this.emptyText(t, `Showing the first ${panel.entries.length} entries. Use the filter or open a subfolder.`))),
      )
      .child(
        h_flex()
          .h(36)
          .flex_none()
          .px(12)
          .gap(8)
          .items_center()
          .border_t(1)
          .border_color(t.border)
          .text_size(12)
          .text_color(t.dim)
          .child(panel.loading ? div().child("Loading…") : div().child(selCount ? `${selCount} selected` : plural(list.length, "item")))
          .child(div().flex_1())
          .when(selCount > 0 && !!other.host, (el) =>
            el.child(
              button(t, `send-${panel.idx}`, other.host.kind === "local" ? `Download (${selCount})` : panel.host.kind === "local" ? `Upload (${selCount})` : `Copy to ${other.host.label} (${selCount})`, (_e, cx) => this.copyAcross(panel, cx), {
                kind: "primary",
                iconName: panel.idx === 0 ? "arrow-right" : "arrow-left",
                small: true,
              }),
            ),
          ),
      );
  }

  row(t, panel, entry, i, list) {
    const selected = panel.sel.has(entry.name);
    const dropInto = this.drag && entry.dir && this.hover.panel === panel.idx && this.hover.row?.panel === panel.idx && this.hover.row.name === entry.name && !(this.drag.from === panel.idx && this.drag.names.includes(entry.name));
    const hoverValue = { panel: panel.idx, name: entry.name, dir: entry.dir };
    return h_flex()
      .id(`row-${panel.idx}-${i}`)
      .h(ROW_HEIGHT)
      .flex_none()
      .px(10)
      .gap(10)
      .items_center()
      .rounded(7)
      .when(selected, (el) => el.bg(t.selected))
      .when(dropInto, (el) => el.bg(t.accent + "33").border_1().border_color(t.accent))
      .when(!selected && !dropInto, (el) => el.hover((s) => s.bg(t.hover)))
      .cursor_pointer()
      .on_hover((h, cx) => this.setHover("row", hoverValue, h, cx))
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        this.rowDown(panel, entry, list, e, cx);
      })
      .on_mouse_up("left", (_e, cx) => this.rowUp(panel, entry, cx))
      .on_mouse_down("right", (e, cx) => {
        cx.stop_propagation();
        this.rowMenu(panel, entry, e, cx);
      })
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .gap(9)
          .items_center()
          .child(icon(entry.dir ? "folder" : "file", 15, entry.dir ? t.accent : t.muted))
          .child(div().min_w(0).truncate().text_color(entry.name.startsWith(".") ? t.muted : t.foreground).child(entry.name)),
      )
      .child(div().w(76).flex_none().text_right().text_size(12).text_color(t.dim).child(entry.dir ? "" : formatSize(entry.size)))
      .child(div().w(104).flex_none().text_right().text_size(12).text_color(t.dim).truncate().child(formatTime(entry.mtime)));
  }

  emptyText(t, text) {
    return div().p(14).text_size(12.5).text_color(t.dim).child(text);
  }

  errorCard(t, panel) {
    return v_flex()
      .m(8)
      .p(12)
      .gap(8)
      .rounded(9)
      .bg(t.blocked + "14")
      .border_1()
      .border_color(t.blocked + "40")
      .child(div().text_size(12.5).font_medium().child(`Can't open ${panel.path || "this folder"} on ${panel.host.label}`))
      .child(div().text_size(12).text_color(t.muted).child(panel.error))
      .when(panel.host.kind === "ssh", (el) => el.child(div().text_size(12).text_color(t.dim).child(`This host is used with your ssh keys. If it asks for a password, add it once as a machine (Add machine) so Herdr can log in, or run "ssh ${panel.host.target}" in a terminal first.`)))
      .child(
        h_flex()
          .gap(8)
          .child(button(t, `retry-${panel.idx}`, "Try again", (_e, cx) => this.refresh(panel, cx), { small: true }))
          .child(button(t, `home-err-${panel.idx}`, "Go home", (_e, cx) => this.open(panel, panel.host, "", cx), { small: true, kind: "ghost" })),
      );
  }

  picker(t, panel, cx) {
    const search = this.searchInputs[panel.idx];
    const f = search.value().trim().toLowerCase();
    const match = (h) => !f || h.label.toLowerCase().includes(f) || (h.sub ?? "").toLowerCase().includes(f);
    const groups = [
      ["This computer", this.hosts.filter((h) => h.kind === "local" && match(h))],
      ["Herdr machines", this.hosts.filter((h) => h.kind === "machine" && !h.temporary && match(h))],
      ["From ~/.ssh/config", this.hosts.filter((h) => h.kind === "ssh" && match(h))],
    ].filter(([, hosts]) => hosts.length);
    const card = (h) =>
      h_flex()
        .id(`pick-${panel.idx}-${h.id}`)
        .h(52)
        .px(12)
        .gap(12)
        .items_center()
        .rounded(10)
        .bg(panel.host?.id === h.id ? t.selected : t.raised)
        .border_1()
        .border_color(t.border)
        .cursor_pointer()
        .hover((s) => s.border_color(t.accent))
        .on_click((_e, cx) => {
          search.set_value("");
          this.open(panel, h, panel.host?.id === h.id ? panel.path : "", cx);
        })
        .child(
          h_flex()
            .size(32)
            .flex_none()
            .items_center()
            .justify_center()
            .rounded(8)
            .bg(t.accent + "22")
            .child(icon(hostIcon(h), 17, t.accent)),
        )
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .child(div().truncate().font_medium().child(h.label))
            .child(div().truncate().text_size(11.5).text_color(t.dim).child(h.sub ?? "")),
        )
        .when(!!hostDot(t, h), (el) => el.child(hostDot(t, h)));
    return v_flex()
      .flex_1()
      .min_h(0)
      .child(
        h_flex()
          .p(10)
          .gap(8)
          .items_center()
          .child(div().flex_1().child(inputBox(t, search, { h: 32, size: 13 })))
          .child(iconButton(t, `reload-hosts-${panel.idx}`, "refresh", (_e, cx) => {
            cx.spawn(async (cx) => {
              this.hosts = await loadHosts();
              cx.notify();
            });
          }))
          .when(!!panel.host, (el) => el.child(iconButton(t, `close-pick-${panel.idx}`, "x", (_e, cx) => {
            panel.picking = false;
            cx.notify();
          }))),
      )
      .child(
        v_flex()
          .id(`picker-${panel.idx}`)
          .flex_1()
          .min_h(0)
          .px(10)
          .pb(10)
          .gap(6)
          .overflow_y_scrollbar()
          .children(groups.flatMap(([title, hosts]) => [div().pt(8).pb(2).px(2).text_size(11.5).font_medium().text_color(t.dim).child(title), ...hosts.map(card)]))
          .when(!groups.length, (el) => el.child(this.emptyText(t, "No host matches")))
          .child(
            h_flex()
              .pt(10)
              .gap(8)
              .child(button(t, `add-machine-${panel.idx}`, "Add a machine", () => openOverlay({ mod: "machine-add", kind: "dialog", width: 560 }), { iconName: "plus", small: true }))
              .child(div().flex_1().text_size(11.5).text_color(t.dim).child("Hosts from ~/.ssh/config work with your keys; machines added to Herdr also keep agents running.")),
          ),
      );
  }

  transferBar(t, cx) {
    const jobs = this.transfers.jobs;
    const running = this.transfers.running;
    const header = h_flex()
      .id("xfer-head")
      .h(36)
      .flex_none()
      .px(14)
      .gap(10)
      .items_center()
      .cursor_pointer()
      .on_click((_e, cx) => {
        this.showTransfers = !this.showTransfers;
        cx.notify();
      })
      .child(icon(this.showTransfers ? "chevron-down" : "chevron-right", 13, t.dim))
      .child(div().font_medium().text_size(12.5).child("Transfers"))
      .child(div().text_size(12).text_color(t.dim).child(running ? `${running} running` : "all done"))
      .child(div().flex_1())
      .when(jobs.length > running, (el) => el.child(button(t, "xfer-clear", "Clear finished", (_e, cx) => {
        cx.stop_propagation();
        this.transfers.clearFinished();
        cx.notify();
      }, { kind: "ghost", small: true })));
    return v_flex()
      .flex_none()
      .mx(10)
      .mb(10)
      .rounded(12)
      .border_1()
      .border_color(t.border)
      .bg(t.surface)
      .child(header)
      .when(this.showTransfers, (el) =>
        el.child(
          v_flex()
            .id("xfer-list")
            .max_h(132)
            .px(8)
            .pb(8)
            .gap(4)
            .overflow_y_scrollbar()
            .children(jobs.slice(0, 40).map((job) => this.jobRow(t, job))),
        ),
      );
  }

  jobRow(t, job) {
    const p = job.progress;
    const pct = job.state === "done" ? 100 : p?.pct ?? 0;
    const color = job.state === "failed" ? t.blocked : job.state === "done" ? t.done : job.state === "canceled" ? t.dim : t.working;
    const route = `${job.src.label} → ${job.dst.label}`;
    const status =
      job.state === "running" ? (p ? `${p.file} · ${p.pct}% · ${p.speed}${job.stages?.length > 1 ? ` · step ${job.stage + 1}/2` : ""}` : "starting…")
      : job.state === "queued" ? "waiting"
      : job.state === "done" ? `done in ${Math.max(1, Math.round((job.finishedAt - job.startedAt) / 1000))}s`
      : job.state === "canceled" ? "canceled"
      : job.error ?? "failed";
    return h_flex()
      .id(`job-${job.id}`)
      .h(40)
      .flex_none()
      .px(8)
      .gap(10)
      .items_center()
      .rounded(8)
      .hover((s) => s.bg(t.hover))
      .child(icon(job.direction === "up" ? "upload" : job.direction === "down" ? "download" : "copy", 15, color))
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(3)
          .child(
            h_flex()
              .gap(8)
              .child(div().min_w(0).truncate().font_medium().text_size(12.5).child(job.label))
              .child(div().flex_none().text_size(11.5).text_color(t.dim).child(route)),
          )
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .child(div().w(120).h(4).flex_none().rounded(4).bg(t.input).child(div().h_full().w(Math.max(2, (120 * pct) / 100)).rounded(4).bg(color)))
              .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(job.state === "failed" ? t.blocked : t.dim).child(status)),
          ),
      )
      .when(job.state === "running" || job.state === "queued", (el) => el.child(iconButton(t, `cancel-${job.id}`, "x", (_e, cx) => this.transfers.cancel(job, cx), { size: 24 })))
      .when(job.state === "failed" || job.state === "canceled", (el) => el.child(iconButton(t, `retry-${job.id}`, "refresh", (_e, cx) => this.transfers.retry(job, cx), { size: 24 })));
  }

  dialogView(t, cx) {
    const d = this.dialog;
    const card = v_flex()
      .gap(12)
      .child(div().text_size(15).font_semibold().child(d.title))
      .when(!!d.detail, (el) => el.child(div().text_size(12.5).text_color(t.muted).child(d.detail)))
      .when(d.input !== undefined, (el) => el.child(inputBox(t, this.dialogInput, { h: 34, size: 13 })))
      .child(
        h_flex()
          .justify_end()
          .gap(8)
          .child(button(t, "dlg-cancel", "Cancel", (_e, cx) => this.closeDialog(cx)))
          .child(button(t, "dlg-ok", d.okLabel ?? "OK", (_e, cx) => d.ok(cx), { kind: d.danger ? "danger" : "primary" })),
      );
    return modal(t, "remote-dialog", card, (cx) => this.closeDialog(cx));
  }

  ghost(t) {
    const at = this.local({ x: this.drag.x, y: this.drag.y });
    const n = this.drag.names.length;
    const target = this.hover.panel !== null ? this.panels[this.hover.panel] : null;
    const verb = !target || !target.host ? "" : target.idx === this.drag.from ? (this.hover.row?.dir ? ` → move into ${this.hover.row.name}` : "") : ` → ${target.host.label}`;
    return h_flex()
      .absolute()
      .left(at.x + 14)
      .top(at.y + 10)
      .px(10)
      .py(6)
      .gap(8)
      .items_center()
      .rounded(8)
      .bg(t.solid)
      .text_color(t.solid_foreground)
      .text_size(12)
      .shadow_lg()
      .child(icon(n === 1 ? "file" : "copy", 13, t.solid_foreground))
      .child(`${n === 1 ? this.drag.names[0] : `${n} items`}${verb}`);
  }

  async close() {}
}

