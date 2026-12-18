#!/bin/sh
# Install herdr-plus-desktop into the Herdr desktop app (Linux and macOS).
#
#   sh install.sh            install or update
#   sh install.sh --remove   take it out again
#
# Mods go to $HERDR_APP_HOME/mods, else $XDG_CONFIG_HOME/herdr-app/mods,
# else ~/.config/herdr-app/mods: the same place the app reads them from.
# The app reloads mods live, so there is nothing to restart. Saved tunnels
# and folders live in the app's data/ folder and survive updates.

set -eu

here=$(cd "$(dirname "$0")" && pwd)
app_home=${HERDR_APP_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/herdr-app}
mods="$app_home/mods"
names="remote"

if [ "${1:-}" = "--remove" ]; then
  for name in $names; do
    if [ -d "$mods/$name" ]; then
      rm -rf "${mods:?}/$name"
      echo "removed $mods/$name"
    fi
  done
  echo "Tunnels you switched on keep running until you stop them: hc ls, then hc kill <id>."
  exit 0
fi

for tool in ssh sftp; do
  command -v "$tool" >/dev/null 2>&1 || echo "note: '$tool' is not on PATH; SFTP and port forwarding need OpenSSH."
done

mkdir -p "$mods"
for name in $names; do
  # Copy to a temporary folder first, so the app never loads half a mod.
  tmp="$mods/.$name.installing"
  rm -rf "$tmp"
  cp -R "$here/$name" "$tmp"
  rm -rf "${mods:?}/$name"
  mv "$tmp" "$mods/$name"
  echo "installed $mods/$name"
done

if command -v herdr-app >/dev/null 2>&1; then
  herdr-app check "$mods/remote" >/dev/null 2>&1 && echo "check passed" || echo "note: 'herdr-app check $mods/remote' reported a problem; run it to see what."
else
  echo "note: herdr-app is not on PATH. Install the desktop app: curl -fsSL https://releases.herdr.dev/app/install.sh | sh"
fi

cat <<'EOF'

In Herdr, open the command palette (Ctrl+Shift+P, Cmd+Shift+P on macOS) and type:
  SFTP              two file panels: drag between them to copy
  Port forwarding   tunnels with on/off switches
On the SFTP page, "Add shortcuts" binds Ctrl+Shift+S and Ctrl+Shift+G (Cmd on macOS).
EOF
