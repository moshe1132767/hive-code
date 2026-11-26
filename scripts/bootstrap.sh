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
set -euo pipefail

REPO_DEFAULT='https://github.com/hivecode-app/hive-code.git'
WEB_PORT=7480

usage() {
  cat <<'EOF'
bootstrap.sh [--user NAME] [--repo URL|PATH] [--version REF] [install.sh options]
  as root: packages, the browser's libraries, Tailscale, the user NAME (default hive, no sudo) with linger,
  then scripts/install.sh of the same repo and version as that user. As any other user: install.sh directly.
EOF
}

step() { printf '\n\033[1mהכנה %s/4 · %s\033[0m\n' "$1" "$2"; }
say() { printf '  %s\n' "$*"; }
done_() { printf '  ✓ %s\n' "$*"; }
die() { printf '\n  ✗ %s\n' "$1" >&2; shift; for l in "$@"; do printf '    %s\n' "$l" >&2; done; exit 1; }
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

# The installer of the same repo and version: a local checkout, or the raw file on GitHub.
fetch_installer() { # repo ref dest
  if [ -d "$1" ]; then cp "$1/scripts/install.sh" "$3"; return; fi
  local slug=""
  [[ "$1" =~ ^(https://github\.com/|git@github\.com:|ssh://git@github\.com/)([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)$ ]] && slug="${BASH_REMATCH[2]}/${BASH_REMATCH[3]%.git}"
  [ -n "$slug" ] || die "‏--repo: מאגר ב-GitHub או תיקייה מקומית."
  curl -fsSL "https://raw.githubusercontent.com/$slug/$2/scripts/install.sh" -o "$3" \
    || die "לא הצלחתי להוריד את ההתקנה מ-$slug ($2)." "בודקים את החיבור לאינטרנט ומריצים שוב את אותה פקודה."
}

main() {
  local user=hive repo="$REPO_DEFAULT" version="" address="" dry=0
  local pass=()
  while (($#)); do
    case "$1" in
      --user) user="${2:?}"; shift 2 ;;
      --repo) repo="${2:?}"; pass+=(--repo "$2"); shift 2 ;;
      --version) version="${2:?}"; pass+=(--version "$2"); shift 2 ;;
      --address) address="${2:?}"; pass+=(--address "$2"); shift 2 ;;
      --dry-run) dry=1; pass+=(--dry-run); shift ;;
      -h|--help) usage; exit 0 ;;
      *) pass+=("$1"); shift ;;
    esac
  done
  [[ "$user" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die "‏--user: שם משתמש לא תקין."
  installer="$(mktemp)"; trap 'rm -f "$installer"' EXIT
  fetch_installer "$repo" "${version:-main}" "$installer"
  chmod 644 "$installer"

  # Not root: this user is the company's user, and the installer does the rest.
  if [ "$(id -u)" -ne 0 ] || ((dry)); then
    ((dry == 0)) || say "הכנה (כ-root): חבילות, ספריות הדפדפן, Tailscale, המשתמש $user עם linger. אחר כך ההתקנה:"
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
  say "מעדכן את רשימת החבילות (בשרת חדש זה יכול לקחת כמה דקות)"
  "${apt[@]}" update >/dev/null || die "apt-get update נכשל." "מריצים שוב את אותה פקודה בעוד כמה דקות."
  "${apt[@]}" install git curl tar ca-certificates python3 poppler-utils ffmpeg >/dev/null \
    || die "התקנת החבילות נכשלה." "מריצים שוב את אותה פקודה."
  local libs; libs="$(browser_libs "$id" "$ver")"
  if [ -n "$libs" ]; then
    # shellcheck disable=SC2086
    "${apt[@]}" install $libs >/dev/null || die "התקנת ספריות הדפדפן נכשלה." "מריצים שוב את אותה פקודה."
  else say "$id $ver לא ברשימת הספריות של הדפדפן: אם חסר משהו, ההתקנה תדפיס פקודה אחת להריץ."; fi
  "${apt[@]}" install fonts-liberation fonts-noto-color-emoji fonts-culmus >/dev/null 2>&1 || true
  done_ "git, curl, ספריות הדפדפן וגופנים (כולל עברית)"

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
  if [ -n "$address" ] && [ "$address" != funnel ]; then done_ "‏--address $address: בלי Tailscale"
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
  local q=""
  ((${#pass[@]} == 0)) || q="$(printf ' %q' "${pass[@]}")"
  if runuser -l "$user" -c "cd ~ && bash -s --$q" <"$installer"; then
    printf '\n\033[1mהשרת מוכן.\033[0m\n'
    say "קוד צימוד חדש לטלפון, בכל זמן: su - $user -c '~/.local/bin/company pair'"
  else
    die "ההתקנה נעצרה (למעלה כתוב למה)." "מתקנים, ומריצים שוב את אותה פקודה: מה שכבר נעשה לא נעשה שוב."
  fi
}

main "$@"
