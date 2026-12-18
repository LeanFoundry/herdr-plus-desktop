// Optional keyboard shortcuts for the two pages, added to the person's
// keys.json only when they click "Add shortcuts". A key they already use is
// never replaced.

import * as fs from "fs/promises";
import { appHome, window } from "herdr";

const PAGES = {
  files: { letter: "s", args: { mod: "remote", name: "SFTP", props: { view: "files" } } },
  tunnels: { letter: "g", args: { mod: "remote", name: "Tunnels", props: { view: "tunnels" } } },
};

const keysFile = () => `${appHome()}/keys.json`;
const modifier = () => (window()?.platform === "macos" ? "cmd" : "ctrl");

/** The key for a page, e.g. "ctrl-shift-s". */
export const shortcutFor = (page) => `${modifier()}-shift-${PAGES[page].letter}`;

/** How a key reads on screen: "Ctrl+Shift+S" or "⌘⇧S". */
export function shortcutLabel(page) {
  const letter = PAGES[page].letter.toUpperCase();
  return modifier() === "cmd" ? `⌘⇧${letter}` : `Ctrl+Shift+${letter}`;
}

const ours = (action, page) => action?.command === "tab.new" && action?.args?.mod === "remote" && action?.args?.props?.view === page;

async function readKeys() {
  try {
    return JSON.parse(await fs.readFile(keysFile(), "utf8"));
  } catch {
    return null;
  }
}

/**
 * "added" when both keys open our pages, "free" when they can be added,
 * "none" when keys.json is missing or unreadable (nothing to merge into).
 */
export async function shortcutState() {
  const keys = await readKeys();
  if (!keys?.global) return "none";
  const pages = Object.keys(PAGES);
  if (pages.every((p) => ours(keys.global[shortcutFor(p)], p))) return "added";
  return "free";
}

/** Adds the keys that are still free; returns the ones skipped as taken. */
export async function addShortcuts() {
  const keys = await readKeys();
  if (!keys?.global) throw new Error("keys.json is missing; open Herdr once, then try again");
  const taken = [];
  for (const [page, p] of Object.entries(PAGES)) {
    const key = shortcutFor(page);
    const current = keys.global[key];
    if (current === undefined) keys.global[key] = { command: "tab.new", args: p.args };
    else if (!ours(current, page)) taken.push(key);
  }
  await fs.writeFile(keysFile(), JSON.stringify(keys, null, 2) + "\n");
  return taken;
}
