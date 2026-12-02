#!/usr/bin/env bash
#
# Backs Agentwaggle up to a removable drive (or any folder), and restores it
# after an OS reinstall.
#
#   scripts/drive-backup.sh backup  /media/$USER/DRIVE [--encrypt] [--keep N] [--no-projects] [--exclude PATTERN]... [--port N]
#   /media/$USER/DRIVE/agentwaggle-<date>/drive-backup.sh restore /media/$USER/DRIVE/agentwaggle-<date>
#
# A backup is one folder on the drive holding:
#   export.tar.gz         the app's own backup (Settings → Backup → Export):
#                         every chat, message, agent, setting and Claude session
#   data.sqlite3.gz       a raw snapshot of the database, the fallback if an
#                         import ever fails
#   env                   server/.env (the MCP token), if there is one
#   projects.tar.gz       the agents' working directories, without
#                         node_modules, virtualenvs, caches, every folder git
#                         ignores (dist/, out/...: listed in left-out.txt) or
#                         anything matching --exclude
#   claude-config.tar.gz  your Claude Code user settings, CLAUDE.md, commands,
#                         skills and MCP registrations (never your login)
#   drive-backup.sh       this script, so a restore can run from the drive
# Every file is split into 3.9 GB parts (FAT32 can't hold more in one file)
# and checksummed. With --encrypt each one is also encrypted with a passphrase
# (gpg, AES-256); set AGENTWAGGLE_PASSPHRASE to skip the prompt.
#
# A restore never overwrites a file that's already there, and every step is
# safe to rerun, so after fixing whatever stopped it (Node missing, say), just
# run it again. It assumes the same username and paths as the backed-up
# machine, as the app's import does.

set -euo pipefail

PORT="${PORT:-3001}"
PART_SIZE="${AGENTWAGGLE_PART_SIZE:-3900M}"  # smaller only for testing
SCRIPT_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
# Regenerable, and most of a project's size: 8.5 GB down to 1.9 GB here.
EXCLUDES=(node_modules .venv venv __pycache__ .cache .next .turbo .parcel-cache 'agentwaggle-backup-*.tar.gz')
CLAUDE_CONFIG_ITEMS=(.claude/settings.json .claude/CLAUDE.md .claude/commands .claude/skills .claude/agents .claude/keybindings.json .claude.json)
# Where projects and Claude config are extracted. Only ever changed for testing.
RESTORE_ROOT="${AGENTWAGGLE_RESTORE_ROOT:-/}"

say()  { printf '\033[1m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[33mwarning:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

usage() {
  sed -n '3,8p' "$SCRIPT_PATH" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

# ─── Shared helpers ─────────────────────────────────────────────────────────

# Finds Node 22.13+, loading nvm if that's how it's installed.
node_ok() {
  command -v node >/dev/null 2>&1 \
    && node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 13) ? 0 : 1)'
}

ensure_node() {
  node_ok && return 0
  [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ] || return 1
  set +u
  # shellcheck disable=SC1091
  . "${NVM_DIR:-$HOME/.nvm}/nvm.sh" >/dev/null 2>&1
  node_ok || nvm use --lts >/dev/null 2>&1 || true
  set -u
  node_ok
}

ENCRYPTED=0
PASSPHRASE=""
SFX=""

ask_passphrase() {
  local confirm="$1"
  command -v gpg >/dev/null 2>&1 || die "gpg isn't installed (sudo apt install gnupg)."
  if [ -n "${AGENTWAGGLE_PASSPHRASE:-}" ]; then PASSPHRASE="$AGENTWAGGLE_PASSPHRASE"; return; fi
  read -rsp "Backup passphrase: " PASSPHRASE; echo
  [ -n "$PASSPHRASE" ] || die "The passphrase can't be empty."
  if [ "$confirm" = 1 ]; then
    local again
    read -rsp "Same passphrase again: " again; echo
    [ "$PASSPHRASE" = "$again" ] || die "The passphrases don't match."
  fi
}

# stdin → stdout, encrypted when the backup is.
seal() {
  if [ "$ENCRYPTED" = 1 ]; then
    gpg --batch --yes --quiet --pinentry-mode loopback --passphrase-fd 3 --symmetric --cipher-algo AES256 -o - 3<<<"$PASSPHRASE"
  else
    cat
  fi
}

unseal() {
  if [ "$ENCRYPTED" = 1 ]; then
    gpg --batch --yes --quiet --pinentry-mode loopback --passphrase-fd 3 --decrypt -o - 3<<<"$PASSPHRASE"
  else
    cat
  fi
}

# stdin → <dir>/<name>.part-000, -001, ...
store() { split -b "$PART_SIZE" -d -a 3 - "$1/$2$SFX.part-"; }
has()   { compgen -G "$1/$2$SFX.part-*" >/dev/null; }
load()  { cat "$1/$2$SFX".part-*; }

# GNU tar exits 1 when a file changed while it was read (a log being
# written): that's fine for a backup, anything else isn't.
tar_create() {
  local rc=0
  tar --warning=no-file-changed --warning=no-file-removed --warning=no-file-ignored "$@" || rc=$?
  [ "$rc" -le 1 ]
}

gz() { if command -v pigz >/dev/null 2>&1; then pigz -c; else gzip -c; fi; }

health() { curl -fsS -o /dev/null "http://localhost:$PORT/health" 2>/dev/null; }

# ─── backup ─────────────────────────────────────────────────────────────────

cmd_backup() {
  local dest="" keep="" projects=1
  local extra_excludes=()
  while [ $# -gt 0 ]; do
    case "$1" in
      --encrypt) ENCRYPTED=1 ;;
      --keep) keep="${2:?--keep needs a number}"; shift ;;
      --no-projects) projects=0 ;;
      --exclude) extra_excludes+=("${2:?--exclude needs a pattern}"); shift ;;
      --port) PORT="${2:?--port needs a number}"; shift ;;
      -h|--help) usage ;;
      -*) die "Unknown option: $1" ;;
      *) [ -z "$dest" ] || die "Only one destination, please."; dest="$1" ;;
    esac
    shift
  done
  [ -n "$dest" ] || usage 1
  [ -d "$dest" ] && [ -w "$dest" ] || die "$dest isn't a writable folder. Is the drive plugged in and mounted?"
  [ -z "$keep" ] || [[ "$keep" =~ ^[1-9][0-9]*$ ]] || die "--keep needs a number of 1 or more."
  dest="$(cd "$dest" && pwd)"

  local app_dir
  app_dir="$(cd "$(dirname "$SCRIPT_PATH")/.." && pwd)"
  [ -f "$app_dir/server/index.js" ] || die "Run the copy of this script inside the app's scripts/ folder to back up."
  ensure_node || die "Node 22.13+ wasn't found."
  health || die "Agentwaggle isn't running on port $PORT. Start it (or pass --port) and try again."
  if [ "$ENCRYPTED" = 1 ]; then ask_passphrase 1; SFX=".gpg"; fi

  local name stage final
  name="agentwaggle-$(date +%Y-%m-%d_%H%M%S)"
  stage="$dest/.$name.partial"
  final="$dest/$name"
  mkdir "$stage"
  # shellcheck disable=SC2064
  trap "rm -rf '$stage'" EXIT

  say "Exporting chats, agents and sessions from Agentwaggle (port $PORT)"
  echo "    Best done while no agent is mid-reply, so no session is caught half-written."
  curl -fsS "http://localhost:$PORT/api/backup/export" | seal | store "$stage" export.tar.gz \
    || die "The export failed. If Agentwaggle was started before it was updated to 1.2.65+, restart it and try again."

  say "Snapshotting the database"
  local db_file="${APP_DB_FILE:-$app_dir/server/store/data.sqlite3}"
  if [ -f "$db_file" ]; then
    node -e '
      const { DatabaseSync } = require("node:sqlite");
      const [from, to] = process.argv.slice(1);
      new DatabaseSync(from, { readOnly: true }).exec(`VACUUM INTO '\''${to.replace(/'\''/g, "'\'''\''")}'\''`);
    ' "$db_file" "$stage/snapshot.sqlite3"
    gz < "$stage/snapshot.sqlite3" | seal | store "$stage" data.sqlite3.gz
    rm "$stage/snapshot.sqlite3"
  else
    warn "No database at $db_file, skipping the snapshot."
  fi

  if [ -f "$app_dir/server/.env" ]; then
    say "Saving server/.env"
    seal < "$app_dir/server/.env" | store "$stage" env
  fi

  if [ "$projects" = 1 ]; then
    say "Archiving the agents' working directories"
    local roots
    roots="$(
      { curl -fsS "http://localhost:$PORT/api/agents" \
          | node -e 'let s = ""; process.stdin.on("data", (d) => s += d).on("end", () => { for (const a of JSON.parse(s)) console.log(a.workingDir); });'
        echo "$app_dir"; } \
        | sort -u \
        | awk '{ for (i = 1; i <= n; i++) if (index($0, kept[i] "/") == 1) next; kept[++n] = $0; print }'
    )"
    local rel=() root
    while IFS= read -r root; do
      [ -n "$root" ] || continue
      if [ -d "$root" ]; then rel+=("${root#/}"); echo "    $root"; else warn "$root doesn't exist any more, skipping it."; fi
    done <<<"$roots"
    printf '%s\n' "$roots" > "$stage/project-roots.txt"
    local excludes=()
    for e in "${EXCLUDES[@]}"; do excludes+=(--exclude="$e"); done
    # The live database is in the snapshot and the export, consistently;
    # a copy taken mid-write could be torn. And never the backup itself.
    excludes+=(--exclude="${app_dir#/}/server/store/data.sqlite3*" --exclude="${app_dir#/}/server/logs" --exclude="${dest#/}")
    for e in "${extra_excludes[@]}"; do excludes+=(--exclude="$e"); done

    # Git already knows what's regenerable: leave out every folder a repo
    # ignores (dist/, out/, downloaded models), but keep ignored single
    # files, since those are things like .env that can't be regenerated.
    local left_out="$stage/left-out.txt" repo path
    : > "$left_out"
    for root in "${rel[@]}"; do
      while IFS= read -r -d '' repo; do
        repo="$(dirname "$repo")"
        while IFS= read -r -d '' path; do
          [[ "$path" == */ ]] && printf '%s\n' "$repo/${path%/}" >> "$left_out"
        done < <(git -C "$repo" ls-files -z --others --ignored --exclude-standard --directory 2>/dev/null || true)
      done < <(find "/$root" \( -name node_modules -o -name .venv -o -name venv \) -prune -o -name .git -print0 2>/dev/null)
    done
    if [ -s "$left_out" ]; then
      echo "    Leaving out $(wc -l < "$left_out") git-ignored folders (listed in left-out.txt in the backup)"
      sed 's#^/##' "$left_out" > "$stage/.tar-excludes"
      excludes+=(--no-wildcards --exclude-from="$stage/.tar-excludes")
    fi
    if [ ${#rel[@]} -gt 0 ]; then
      tar_create -C / "${excludes[@]}" -cf - "${rel[@]}" | gz | seal | store "$stage" projects.tar.gz
    fi
    rm -f "$stage/.tar-excludes"
  fi

  say "Saving your Claude Code user config (settings, CLAUDE.md, commands, skills, MCP servers; not your login)"
  local items=() item
  for item in "${CLAUDE_CONFIG_ITEMS[@]}"; do
    [ -e "$HOME/$item" ] && items+=("${HOME#/}/$item")
  done
  if [ ${#items[@]} -gt 0 ]; then
    tar_create -C / -cf - "${items[@]}" | gz | seal | store "$stage" claude-config.tar.gz
  fi

  cp "$SCRIPT_PATH" "$stage/drive-backup.sh"
  chmod +x "$stage/drive-backup.sh"
  {
    echo "BUNDLE_FORMAT=1"
    echo "CREATED=$(date -Iseconds)"
    echo "BACKUP_USER=$(id -un)"
    echo "BACKUP_HOME=$HOME"
    echo "APP_DIR=$app_dir"
    echo "APP_VERSION=$(sed -n "s/.*APP_VERSION = '\(.*\)'.*/\1/p" "$app_dir/server/public/appVersion.js")"
    echo "ENCRYPTED=$ENCRYPTED"
  } > "$stage/bundle.env"
  cat > "$stage/README.txt" <<EOF
Agentwaggle backup, made $(date) on $(hostname) by $(id -un).

To restore on a fresh install (same username, same paths):
    bash $name/drive-backup.sh restore $name

It puts back the project folders and your Claude Code config (never
overwriting anything), then starts Agentwaggle and imports your chats.
Rerun it as often as needed; nothing gets duplicated.

Without the script: every *.part-* group is one file split into pieces,
e.g.  cat export.tar.gz$SFX.part-* > export.tar.gz$SFX
$( [ "$ENCRYPTED" = 1 ] && echo "and each is encrypted:  gpg -d export.tar.gz.gpg > export.tar.gz" )
export.tar.gz is what Settings → Backup → Import takes, and holds a readable
Markdown transcript of every chat under transcripts/.
EOF

  say "Writing checksums"
  (cd "$stage" && sha256sum -- * > SHA256SUMS)
  sync
  mv "$stage" "$final"
  trap - EXIT

  say "Checking the backup on the drive"
  (cd "$final" && sha256sum --quiet -c SHA256SUMS) || die "The copy on the drive doesn't match. Try another drive."
  local artifact
  for artifact in export.tar.gz data.sqlite3.gz projects.tar.gz claude-config.tar.gz; do
    has "$final" "$artifact" || continue
    load "$final" "$artifact" | unseal | gzip -t || die "$artifact on the drive is damaged."
  done

  if [ -n "$keep" ]; then
    local old
    while IFS= read -r old; do
      [ -f "$old/bundle.env" ] || continue
      say "Removing an older backup: $(basename "$old")"
      rm -rf "$old"
    done < <(find "$dest" -maxdepth 1 -type d -name 'agentwaggle-[0-9]*' | sort | head -n "-$keep")
  fi

  say "Done: $final ($(du -sh "$final" | cut -f1))"
  echo
  echo "To restore after reinstalling, plug the drive in and run:"
  echo "    bash \"$final/drive-backup.sh\" restore \"$final\""
}

# ─── restore ────────────────────────────────────────────────────────────────

cmd_restore() {
  local bundle="" projects=1 force=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --no-projects) projects=0 ;;
      --port) PORT="${2:?--port needs a number}"; shift ;;
      --force) force=1 ;;
      -h|--help) usage ;;
      -*) die "Unknown option: $1" ;;
      *) [ -z "$bundle" ] || die "Only one backup folder, please."; bundle="$1" ;;
    esac
    shift
  done
  [ -n "$bundle" ] || usage 1
  [ -f "$bundle/bundle.env" ] || die "$bundle isn't a backup made by this script (no bundle.env)."
  bundle="$(cd "$bundle" && pwd)"
  getval() { sed -n "s/^$1=//p" "$bundle/bundle.env" | head -1; }

  local backup_home app_dir
  backup_home="$(getval BACKUP_HOME)"
  app_dir="$(getval APP_DIR)"
  ENCRYPTED="$(getval ENCRYPTED)"
  [ "$ENCRYPTED" = 1 ] && SFX=".gpg"
  say "Restoring the backup made $(getval CREATED) (Agentwaggle $(getval APP_VERSION))"

  if [ "$HOME" != "$backup_home" ] && [ "$force" = 0 ]; then
    die "This backup came from $backup_home, but your home is $HOME. A restore needs the same username and paths: create user '$(getval BACKUP_USER)' and run it as them (or pass --force to go ahead anyway)."
  fi

  say "Checking the backup's files"
  (cd "$bundle" && sha256sum --quiet -c SHA256SUMS) || die "Some files in the backup are damaged."
  if [ "$ENCRYPTED" = 1 ]; then
    ask_passphrase 0
    load "$bundle" export.tar.gz | unseal | gzip -t 2>/dev/null || die "Wrong passphrase (or a damaged backup)."
  fi

  if [ "$projects" = 1 ] && has "$bundle" projects.tar.gz; then
    say "Putting back the project folders (anything already there is kept as it is)"
    sed 's/^/    /' "$bundle/project-roots.txt" 2>/dev/null || true
    load "$bundle" projects.tar.gz | unseal | tar -xz -C "$RESTORE_ROOT" --skip-old-files
  fi

  if has "$bundle" claude-config.tar.gz; then
    say "Putting back your Claude Code config (anything already there is kept as it is)"
    load "$bundle" claude-config.tar.gz | unseal | tar -xz -C "$RESTORE_ROOT" --skip-old-files
  fi

  [ -f "$app_dir/server/index.js" ] || die "Agentwaggle isn't at $app_dir. Clone it there, then run this again (it's safe to rerun)."

  if [ ! -e "$app_dir/server/.env" ] && has "$bundle" env; then
    say "Putting back server/.env"
    load "$bundle" env | unseal > "$app_dir/server/.env"
    chmod 600 "$app_dir/server/.env"
  fi

  ensure_node || die "Node 22.13+ wasn't found. Install it (e.g. https://github.com/nvm-sh/nvm, then: nvm install --lts), then run this again."
  command -v claude >/dev/null 2>&1 || warn "The claude CLI isn't installed yet. The restore doesn't need it, but your agents do: install it, then run 'claude' once to log in."

  if [ ! -d "$app_dir/server/node_modules" ]; then
    say "Installing the app's dependencies"
    (cd "$app_dir/server" && npm install --no-audit --no-fund)
  fi

  local started=""
  if health; then
    say "Agentwaggle is already running on port $PORT"
  else
    say "Starting Agentwaggle on port $PORT"
    mkdir -p "$app_dir/server/logs"
    (cd "$app_dir/server" && PORT="$PORT" nohup node index.js >> "$app_dir/server/logs/restore-start.log" 2>&1 &)
    local i
    for i in $(seq 1 30); do health && break; sleep 1; done
    health || die "Agentwaggle didn't start. See $app_dir/server/logs/restore-start.log"
    started=1
  fi

  say "Importing chats, agents and sessions"
  local tmp response status
  tmp="$(mktemp "${TMPDIR:-/tmp}/agentwaggle-import.XXXXXX")"
  response="$(mktemp "${TMPDIR:-/tmp}/agentwaggle-import-response.XXXXXX")"
  # shellcheck disable=SC2064
  trap "rm -f '$tmp' '$response'" EXIT
  load "$bundle" export.tar.gz | unseal > "$tmp"
  status="$(curl -sS -o "$response" -w '%{http_code}' -X POST -H 'Content-Type: application/gzip' -T "$tmp" "http://localhost:$PORT/api/backup/import")" || status=000
  if [ "$status" != 200 ]; then
    warn "The import failed (HTTP $status): $(cat "$response")"
    if has "$bundle" data.sqlite3.gz; then
      echo
      echo "Fallback: the raw database snapshot brings every chat back (but no agent memory)."
      echo "With Agentwaggle stopped and no database at $app_dir/server/store/data.sqlite3 yet:"
      echo "    cat \"$bundle\"/data.sqlite3.gz$SFX.part-* $( [ "$ENCRYPTED" = 1 ] && echo '| gpg -d ')| gunzip > \"$app_dir/server/store/data.sqlite3\""
    fi
    exit 1
  fi
  node -e '
    const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const t = r.tables;
    console.log(`    chats ${t.chats.added} added (${t.chats.skipped} already here), messages ${t.messages.added} added (${t.messages.skipped} already here), agents ${t.agents.added} added`);
    console.log(`    sessions restored ${r.sessionsRestored}, already here ${r.sessionsPresent}, agents starting a fresh session ${r.sessionsLost}`);
    if (r.overdueScheduledDropped) console.log(`    ${r.overdueScheduledDropped} scheduled messages were overdue and left out`);
  ' "$response"

  say "Done. Agentwaggle: http://localhost:$PORT"
  [ -n "$started" ] && echo "    It's running in the background; its output goes to $app_dir/server/logs/restore-start.log."
  echo "    Still to do by hand: log in to Claude Code ('claude'), and to cursor-agent / opencode if you use them."
}

# ─── main ───────────────────────────────────────────────────────────────────

case "${1:-}" in
  backup) shift; cmd_backup "$@" ;;
  restore) shift; cmd_restore "$@" ;;
  -h|--help|"") usage ;;
  *) die "Unknown command: $1 (backup or restore)" ;;
esac
