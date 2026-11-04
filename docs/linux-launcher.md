# A Linux panel button for Agentwaggle

This guide adds an Agentwaggle button to your desktop panel or app menu. Clicking it:

- starts the server, unless one is already running on its port,
- opens `http://localhost:3001` in your browser.

Right-clicking it gives you a **Stop Agentwaggle** option.

It needs two files: a small shell script, and a `.desktop` entry that the panel and app menu use.

Tested on MATE. The script and `.desktop` file follow the freedesktop.org spec, so they should also work on GNOME, KDE Plasma, XFCE and Cinnamon. Only the steps for pinning the button differ, and those are untested.

## 1. Find your paths

You'll need three absolute paths:

```bash
cd /path/to/agentwaggle/server && pwd   # APP_DIR
which node                              # NODE
dirname "$(which claude)"               # the folder claude lives in
```

Use absolute paths, because a panel launcher doesn't run your shell's startup files. If you installed Node with **nvm**, `node` and often `claude` won't be on `PATH` when the panel runs the script, even though they work in your terminal. If you later switch Node versions with nvm, update `NODE` in the script.

## 2. The launcher script

Save this as `~/.local/bin/agentwaggle-start`, and replace the `APP_DIR` and `NODE` values with your own paths:

```bash
#!/usr/bin/env bash
# Start Agentwaggle (if not already running) and open it in the browser.
APP_DIR="/path/to/agentwaggle/server"
NODE="/path/to/node"
PORT="${PORT:-3001}"
URL="http://localhost:$PORT"
LOG="$HOME/.cache/agentwaggle.log"
PIDFILE="$HOME/.cache/agentwaggle.pid"

if [ "$1" = "--stop" ]; then
  [ -f "$PIDFILE" ] && kill "$(cat "$PIDFILE")" 2>/dev/null
  rm -f "$PIDFILE"
  exit 0
fi

# A panel launcher doesn't load nvm, so put node and claude on PATH ourselves
export PATH="$(dirname "$NODE"):$HOME/.local/bin:$PATH"

up() { (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; }

if ! up; then
  cd "$APP_DIR" || exit 1
  nohup "$NODE" index.js >>"$LOG" 2>&1 &
  echo $! >"$PIDFILE"
  for _ in $(seq 1 50); do up && break; sleep 0.2; done
fi
xdg-open "$URL" >/dev/null 2>&1 &
```

If `claude` isn't in `~/.local/bin`, change `$HOME/.local/bin` in the `PATH` line to the folder you found in step 1.

Make it executable:

```bash
chmod +x ~/.local/bin/agentwaggle-start
```

How the script behaves:

- **Server already up:** if anything is already listening on the port, the script just opens the browser. Clicking twice never starts a second server.
- **Logs:** server output goes to `~/.cache/agentwaggle.log`. Look there if the page doesn't load.
- **Stopping:** `--stop` stops only the server this script started, using the PID it saved, so other `node index.js` processes are left alone. Stopping sends SIGTERM, and the server responds by shutting down its agents' CLI processes too.

## 3. The desktop entry

Save this as `~/.local/share/applications/agentwaggle.desktop`, and replace `/home/you` and `/path/to/agentwaggle` with your own paths. `Exec` and `Icon` need full paths, because `~` isn't expanded in this file.

```ini
[Desktop Entry]
Type=Application
Name=Agentwaggle
Comment=Start the Agentwaggle server and open it
Exec=/home/you/.local/bin/agentwaggle-start
Icon=/path/to/agentwaggle/server/public/assets/logo.png
Terminal=false
Categories=Development;
Actions=Stop;

[Desktop Action Stop]
Name=Stop Agentwaggle
Exec=/home/you/.local/bin/agentwaggle-start --stop
```

Then run:

```bash
chmod +x ~/.local/share/applications/agentwaggle.desktop
desktop-file-validate ~/.local/share/applications/agentwaggle.desktop   # no output = valid
```

Agentwaggle should now show up in your app menu under Development/Programming.

## 4. Put it on your panel

- **MATE:** open the main menu, right-click **Agentwaggle** and choose **Add this launcher to panel**. Or right-click the panel → **Add to Panel…** → **Application Launcher** → **Agentwaggle**. To place it somewhere else, right-click the icon → **Move**.
- **GNOME:** open Activities, search for Agentwaggle, right-click it and choose **Pin to Dash**.
- **KDE Plasma:** find it in the application launcher, right-click it and choose **Pin to Task Manager** or **Add to Panel (Widget)**.
- **XFCE:** right-click the panel → **Panel** → **Add New Items…** → **Launcher**. Then open the launcher's properties and add **Agentwaggle**.
- **Cinnamon:** right-click it in the menu and choose **Add to panel**.

If the **Stop Agentwaggle** option doesn't appear in the right-click menu right away, reload the panel. On MATE, that's `mate-panel --replace &`.

## Stopping

- **From the button:** right-click it → **Stop Agentwaggle**.
- **From a terminal:** run `agentwaggle-start --stop`.

Stop only works on a server the button started. If you started one yourself with `node index.js`, stop it with Ctrl+C, the way you normally would.

## Troubleshooting

- **The browser opens but can't connect:** check `~/.cache/agentwaggle.log`. The usual cause is a wrong `NODE` path, or `npm install` not having been run in `server/`.
- **The server starts but agents fail with "claude: not found":** the folder containing `claude` isn't on the script's `PATH`. Add it to the `export PATH=` line.
- **You want a different port:** change the `PORT` default in the script, since a panel launcher doesn't pass environment variables.
