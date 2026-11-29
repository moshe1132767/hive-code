#!/usr/bin/env bash
# Prepares a fresh server and runs the installer: one command for someone who has never used a terminal, pasted into
# the console of a new server (which logs in as root). As root it does, once, what needs root:
#   1. packages: git, curl, the media helpers, fonts, and the system libraries of the workers' browser
#   2. a dedicated user (default `hive`, no sudo) with linger, so the company runs after logout and reboot
#   3. Tailscale for the default address (Funnel): installed, signed in (a link to approve), the user as its operator
#   4. scripts/install.sh of the same repo and version, run as that user, with every other option passed through
# As a regular user it runs the installer directly. Safe to run again: every step checks what is already there.
#
#   curl -fsSL https://raw.githubusercontent.com/<owner>/<repo>/<ref>/scripts/bootstrap.sh | bash -s -- --version <ref> [options]
#   options of this script: --user NAME; --repo and --version also choose the installer; the rest go to install.sh
#
# A hosted room (an LXD system container, one per customer, made by the hosting controller; no terminal anywhere):
#   bootstrap.sh --from-tarball <release-hosted tarball> --prepare-only          the golden image, once per engine release
#   bootstrap.sh --from-tarball <same> --address proxy --domain <host> --listen 0.0.0.0 --trusted-proxy <host proxy>/32 \
#     --hosted --accept-full-access --claude-login app --git local --no-outside-check [--seed CODE --seed-url URL] [--language he]
# With --from-tarball the installer is the tarball's own (checked against the SHA256SUMS next to it); packages already in
# place skip apt; there is no Tailscale. The last line on stdout is install.sh's `HIVE_RESULT {json}`.
set -euo pipefail

REPO_DEFAULT='https://github.com/hivecode-app/hive-code.git'
WEB_PORT=7480

usage() {
  cat <<'EOF'
bootstrap.sh [--user NAME] [--repo URL|PATH] [--version REF] [install.sh options]
  as root: packages, the browser's libraries, Tailscale, the user NAME (default hive, no sudo) with linger,
  then scripts/install.sh of the same repo and version as that user. As any other user: install.sh directly.
  --from-tarball FILE: the installer and the engine from a release file (SHA256SUMS next to it).
  --prepare-only, --address proxy, --hosted: no Tailscale (see install.sh --help).
EOF
}

step() { printf '\n\033[1mהכנה %s/4 · %s\033[0m\n' "$1" "$2"; }
say() { printf '  %s\n' "$*"; }
done_() { printf '  ✓ %s\n' "$*"; }
# A failure before the installer runs still ends with the machine line the hosting controller reads (install.sh's format).
die() { printf '\n  ✗ %s\n' "$1" >&2; local first="$1"; shift; for l in "$@"; do printf '    %s\n' "$l" >&2; done
  printf 'HIVE_RESULT {"ok":false,"error":"%s"}\n' "$(printf '%s' "$first" | tr -d '"\\' | tr '\n\t' '  ')"; exit 1; }
has_tty() { [ -r /dev/tty ] && [ -w /dev/tty ] && { : </dev/tty; } 2>/dev/null; }

# The system libraries of the pinned Chromium, per distribution (playwright-core 1.63 install-deps: the same list,
# so the installer never stops to ask for sudo). Another distribution: the installer prints the one sudo command.
browser_libs() { # id version
  case "$1:$2" in
    ubuntu:22.04) echo 'libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2 libcups2 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0 libnspr4 libnss3 libpango-1.0-0 libwayland-client0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2' ;;
    debian:12) echo 'libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2 libcups2 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0 libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2' ;;
    ubuntu:24.04|ubuntu:24.10|ubuntu:25.*|ubuntu:26.*|debian:13) echo 'libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcairo2 libcups2t64 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0t64 libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2' ;;
  esac
}

# The installer of the same repo and version: a local checkout, or the raw file on GitHub. With a release file, its own:
# the tarball is checked against the SHA256SUMS next to it first, so the installer that runs is the release's.
fetch_installer() { # repo ref dest [tarball]
  if [ -n "${4:-}" ]; then
    local dir file want
    dir="$(cd "$(dirname "$4")" && pwd)"; file="$(basename "$4")"
    want="$(awk -v f="$file" '$2 == f || $2 == "*" f { print $1; exit }' "$dir/SHA256SUMS" 2>/dev/null)"
    [[ "$want" =~ ^[0-9a-f]{64}$ ]] || die "אין checksum ל-$file ב-$dir/SHA256SUMS."
    [ "$(sha256sum "$dir/$file" | cut -c1-64)" = "$want" ] || die "ה-checksum של $file לא תואם ל-SHA256SUMS. לא מתקינה."
    # The member by its listed name (GNU tar and bsdtar read globs differently): <top>/scripts/install.sh.
    local member; member="$(tar -tzf "$dir/$file" 2>/dev/null | grep -m1 -E '^(\./)?[^/]+/scripts/install\.sh$' || true)"
    [ -n "$member" ] && tar -xzf "$dir/$file" -O "$member" >"$3" 2>/dev/null && [ -s "$3" ] || die "אין scripts/install.sh ב-$file."
    return
  fi
  if [ -d "$1" ]; then cp "$1/scripts/install.sh" "$3"; return; fi
  local slug=""
  [[ "$1" =~ ^(https://github\.com/|git@github\.com:|ssh://git@github\.com/)([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)$ ]] && slug="${BASH_REMATCH[2]}/${BASH_REMATCH[3]%.git}"
  [ -n "$slug" ] || die "‏--repo: מאגר ב-GitHub או תיקייה מקומית."
  curl -fsSL "https://raw.githubusercontent.com/$slug/$2/scripts/install.sh" -o "$3" \
    || die "לא הצלחתי להוריד את ההתקנה מ-$slug ($2)." "בודקים את החיבור לאינטרנט ומריצים שוב את אותה פקודה."
}

main() {
  local user=hive repo="$REPO_DEFAULT" version="" address="" dry=0 tarball="" prepare=0
  local pass=()
  while (($#)); do
    case "$1" in
      --user) user="${2:?}"; shift 2 ;;
      --from-tarball) tarball="${2:?}"; shift 2 ;;
      --prepare-only) prepare=1; pass+=(--prepare-only); shift ;;
      --repo) repo="${2:?}"; pass+=(--repo "$2"); shift 2 ;;
      --version) version="${2:?}"; pass+=(--version "$2"); shift 2 ;;
      --address) address="${2:?}"; pass+=(--address "$2"); shift 2 ;;
      --dry-run) dry=1; pass+=(--dry-run); shift ;;
      -h|--help) usage; exit 0 ;;
      *) pass+=("$1"); shift ;;
    esac
  done
  [[ "$user" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die "‏--user: שם משתמש לא תקין."
  if [ -n "$tarball" ]; then
    [ -f "$tarball" ] || die "אין קובץ $tarball."
    tarball="$(cd "$(dirname "$tarball")" && pwd)/$(basename "$tarball")"
  fi
  installer="$(mktemp)"; trap 'rm -f "$installer"' EXIT
  fetch_installer "$repo" "${version:-main}" "$installer" "$tarball"
  chmod 644 "$installer"

  # Not root: this user is the company's user, and the installer does the rest.
  if [ "$(id -u)" -ne 0 ] || ((dry)); then
    ((dry == 0)) || say "הכנה (כ-root): חבילות, ספריות הדפדפן, Tailscale, המשתמש $user עם linger. אחר כך ההתקנה:"
    [ -z "$tarball" ] || pass+=(--from-tarball "$tarball")
    bash -s -- "${pass[@]}" <"$installer"
    return
  fi

  # ── 1. packages ────────────────────────────────────────────────────────────
  step 1 "חבילות מערכת"
  local id="" ver=""
  [ -r /etc/os-release ] && { id="$(. /etc/os-release; echo "${ID:-}")"; ver="$(. /etc/os-release; echo "${VERSION_ID:-}")"; }
  case "$id" in ubuntu|debian) ;; *) die "צריך Ubuntu או Debian (נמצא: ${id:-לא ידוע})." "בוחרים בספק מערכת Ubuntu 24.04 ומתחילים מחדש." ;; esac
  [ -d /run/systemd/system ] || die "המכונה לא רצה עם systemd." "בוחרים שרת רגיל (VPS), לא קונטיינר."
  export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a
  # A new server often runs its first automatic update right now: wait for the lock instead of failing.
  local apt=(apt-get -o DPkg::Lock::Timeout=600 -y -q)
  local libs; libs="$(browser_libs "$id" "$ver")"
  # The Hebrew fonts are `culmus` on Ubuntu 24.04 and Debian 12 (there is no fonts-culmus there).
  local base=(git curl tar ca-certificates python3 poppler-utils ffmpeg) fonts=(fonts-liberation fonts-noto-color-emoji culmus)
  # A copy of a prepared machine (a hosted room from its golden image) has every package already: no apt at all, so a
  # new room is up in seconds and does not depend on the mirrors. Only what the install needs decides that: the fonts
  # are optional, and one font apt could not find made every room run apt (it hung there when archive.ubuntu.com was down).
  local missing_pkgs=()
  # shellcheck disable=SC2086
  for pk in "${base[@]}" $libs; do
    [ "$(dpkg-query -W -f='${Status}' "$pk" 2>/dev/null)" = 'install ok installed' ] || missing_pkgs+=("$pk")
  done
  if ((${#missing_pkgs[@]} == 0)); then done_ "החבילות כבר מותקנות"
  else
    say "מעדכן את רשימת החבילות (בשרת חדש זה יכול לקחת כמה דקות)"
    "${apt[@]}" update >/dev/null || die "apt-get update נכשל." "מריצים שוב את אותה פקודה בעוד כמה דקות."
    "${apt[@]}" install "${base[@]}" >/dev/null \
      || die "התקנת החבילות נכשלה." "מריצים שוב את אותה פקודה."
    if [ -n "$libs" ]; then
      # shellcheck disable=SC2086
      "${apt[@]}" install $libs >/dev/null || die "התקנת ספריות הדפדפן נכשלה." "מריצים שוב את אותה פקודה."
    else say "$id $ver לא ברשימת הספריות של הדפדפן: אם חסר משהו, ההתקנה תדפיס פקודה אחת להריץ."; fi
    # One by one: a font missing from this release's archive does not keep the others out.
    for f in "${fonts[@]}"; do "${apt[@]}" install "$f" >/dev/null 2>&1 || true; done
    done_ "git, curl, ספריות הדפדפן וגופנים (כולל עברית)"
  fi

  # ── 2. the company's user ──────────────────────────────────────────────────
  step 2 "המשתמש של החברה"
  if id -u "$user" >/dev/null 2>&1; then done_ "המשתמש $user קיים"
  else useradd -m -s /bin/bash "$user" || die "יצירת המשתמש $user נכשלה."; done_ "נוצר המשתמש $user (בלי sudo: העובדים לא מקבלים root)"; fi
  local uid; uid="$(id -u "$user")"
  loginctl enable-linger "$user" || die "הפעלת linger ל-$user נכשלה."
  for _ in $(seq 60); do [ -S "/run/user/$uid/bus" ] && break; sleep 0.5; done
  [ -S "/run/user/$uid/bus" ] || die "ה-systemd של $user לא עלה." "מריצים שוב את אותה פקודה."
  done_ "linger פעיל: החברה תרוץ גם אחרי ניתוק והפעלה מחדש"

  # ── 3. the address: Tailscale for Funnel (the default) ─────────────────────
  step 3 "כתובת לטלפון (Tailscale)"
  if ((prepare)); then done_ "‏--prepare-only: בלי Tailscale"
  elif [ -n "$address" ] && [ "$address" != funnel ]; then done_ "‏--address $address: בלי Tailscale"
  else
    command -v tailscale >/dev/null || { say "מתקין את Tailscale"; curl -fsSL https://tailscale.com/install.sh | sh >/dev/null 2>&1 || die "התקנת Tailscale נכשלה." "מריצים שוב את אותה פקודה."; }
    if ! tailscale status >/dev/null 2>&1; then
      has_tty || die "צריך להתחבר ל-Tailscale, ואין terminal." "מריצים את הפקודה מהמסוף של השרת."
      say "מתחברים ל-Tailscale: יופיע קישור. פותחים אותו, נכנסים עם Google או GitHub ומאשרים את השרת."
      tailscale up </dev/tty || die "ההתחברות ל-Tailscale לא הושלמה." "מריצים שוב את אותה פקודה."
    fi
    tailscale set --operator="$user" || die "לא הצלחתי לתת ל-$user לנהל את Tailscale."
    done_ "Tailscale מחובר, ו-$user מנהל אותו"
    # Funnel's one-time approval in the tailnet, here, while someone is at the terminal (the installer runs it again).
    if has_tty; then
      say "מפעיל את הכתובת הציבורית (Funnel). אם יופיע קישור לאישור, פותחים ומאשרים."
      tailscale funnel --bg "http://127.0.0.1:$WEB_PORT" </dev/tty 2>&1 | sed 's/^/    /' || true
    fi
  fi

  # ── 4. the installer, as the company's user ────────────────────────────────
  step 4 "ההתקנה, כמשתמש $user"
  say "מכאן ההתקנה הרגילה, 8 שלבים. היא שואלת כאן במסוף, ופותחת קישורים לאישור בדפדפן."
  # The release file, where the user can read it: a copy in its own cache, next to its SHA256SUMS.
  if [ -n "$tarball" ]; then
    local cache="/home/$user/.cache/agent-company-release"
    if ! runuser -u "$user" -- test -r "$tarball" || ! runuser -u "$user" -- test -r "$(dirname "$tarball")/SHA256SUMS"; then
      install -d -o "$user" -g "$user" -m 700 "$cache"
      install -o "$user" -g "$user" -m 600 "$tarball" "$cache/$(basename "$tarball")"
      install -o "$user" -g "$user" -m 600 "$(dirname "$tarball")/SHA256SUMS" "$cache/SHA256SUMS"
      tarball="$cache/$(basename "$tarball")"
    fi
    pass+=(--from-tarball "$tarball")
  fi
  local q="" envs=()
  ((${#pass[@]} == 0)) || q="$(printf ' %q' "${pass[@]}")"
  # A login shell starts with a clean environment: what the installer reads from its own (--help: env) goes along.
  for v in INSTALL_MIN_MEM_GB HIVE_SEED_URL CLOUDFLARE_TUNNEL_TOKEN; do [ -z "${!v:-}" ] || envs+=("$v=${!v}"); done
  local e=""; ((${#envs[@]} == 0)) || e="env$(printf ' %q' "${envs[@]}") "
  if runuser -l "$user" -c "cd ~ && ${e}bash -s --$q" <"$installer"; then
    # A machine run (a hosted room, a golden image) ends on install.sh's HIVE_RESULT line: nothing after it.
    if ((prepare == 0)) && [[ " ${pass[*]} " != *" --hosted "* ]]; then
      printf '\n\033[1mהשרת מוכן.\033[0m\n'
      say "קוד צימוד חדש לטלפון, בכל זמן: su - $user -c '~/.local/bin/company pair'"
    fi
  else
    printf '\n  ✗ %s\n    %s\n' "ההתקנה נעצרה (למעלה כתוב למה)." "מתקנים, ומריצים שוב את אותה פקודה: מה שכבר נעשה לא נעשה שוב." >&2
    exit 1
  fi
}

main "$@"
