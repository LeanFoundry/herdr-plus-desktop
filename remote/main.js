// Remote: SFTP, port forwarding and a file editor for the Herdr app, in the
// spirit of Termius. One mod, three views picked by props.view:
//   files    two file panels side by side; drag to copy between hosts
//   tunnels  saved port forwards with on/off switches
//   editor   one file from any host, with save
// Open them from the command palette ("SFTP", "Port forwarding").

import { View } from "gpui-kit";
import { props as currentProps } from "herdr";
import { FilesPage } from "./files.js";
import { TunnelsPage } from "./tunnels.js";
import { EditorPage } from "./editor.js";

export default class Remote extends View {
  init(initial, cx) {
    const p = currentProps() ?? initial ?? {};
    const view = p.view ?? "files";
    this.page = view === "tunnels" ? new TunnelsPage(this, cx) : view === "editor" && p.host && p.path ? new EditorPage(this, p, cx) : new FilesPage(this, cx);
  }

  render(cx) {
    return this.page.render(cx);
  }

  async close(cx) {
    await this.page.close?.(cx);
  }
}
