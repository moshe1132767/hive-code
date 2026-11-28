#!/usr/bin/env bash
# The engine release for hosted rooms: the engine tree and the web app, with no APK and nothing published.
#
#   scripts/release-hosted.sh <X.Y.Z> [--ref REF] [--out DIR]
#
# From the commit REF (default HEAD), like scripts/release.sh but without the Android app (a hosted company is used in the
# browser, and the APK needs the release key) and without a tag or a GitHub Release:
#   1. the engine tree, `git archive` of the commit, without company/, memory/, research/, spikes/ and docs/;
#   2. the app for the web (Flutter web, no hq address built in: the app finds hq at <origin>/hq) in web/;
#   3. .engine-release: "v<X.Y.Z>-hosted <sha>".
# All in agent-company-v<X.Y.Z>-hosted.tar.gz (one top dir of the same name), next to SHA256SUMS. install.sh and
# bootstrap.sh take it with --from-tarball (the hosting controller's golden image: --prepare-only). Runs on macOS and Linux.
# Built from a clean export of the commit, never from the working tree. Needs Flutter (FLUTTER, default ~/flutter/bin/flutter).
set -euo pipefail

FLUTTER="${FLUTTER:-$HOME/flutter/bin/flutter}"
EXCLUDE=(company memory research spikes docs)

die() { echo "release-hosted: $*" >&2; exit 1; }
say() { echo "• $*"; }
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }

version=""; ref=HEAD; out=""
while (($#)); do
  case "$1" in
    --ref) ref="${2:?}"; shift 2 ;;
    --out) out="${2:?}"; shift 2 ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    -*) die "ארגומנט לא מוכר: $1" ;;
    *) [[ -z "$version" ]] || die "גרסה אחת בלבד"; version="$1"; shift ;;
  esac
done
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "שימוש: scripts/release-hosted.sh <X.Y.Z> [--ref REF] [--out DIR]"
tag="v$version-hosted"
name="agent-company-$tag"
repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"
sha="$(git rev-parse --verify "$ref^{commit}")" || die "אין commit בשם $ref"
[[ -x "$FLUTTER" ]] || die "חסר $FLUTTER"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
out="${out:-$repo_root/dist/$tag}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
rm -f "$out/$name.tar.gz" "$out/SHA256SUMS"

# ── the web app, built from an export of the commit ───────────────────────────
say "בונה את האפליקציה ל-web מ-${sha:0:7}"
mkdir "$work/src"
git archive "$sha" packages/app | tar -x -C "$work/src"
unset HIVECODE_ANDROID_CONFIG
(cd "$work/src/packages/app" \
  && "$FLUTTER" pub get >/dev/null \
  && "$FLUTTER" build web --release --base-href / --no-web-resources-cdn --no-wasm-dry-run >/dev/null) \
  || die "flutter build web נכשל"
web="$work/src/packages/app/build/web"
[[ -f "$web/index.html" ]] || die "ה-build של web לא נוצר"

# ── the tarball ───────────────────────────────────────────────────────────────
stage="$work/stage/$name"
mkdir -p "$stage"
excl=(); for d in "${EXCLUDE[@]}"; do excl+=(":(exclude)$d"); done
git archive "$sha" -- . "${excl[@]}" | tar -x -C "$stage"
cp -R "$web" "$stage/web"
echo "$tag $sha" >"$stage/.engine-release"
chmod -R u+rwX,go+rX "$stage"
# GNU tar: the same bytes for the same commit (names sorted, one owner, the commit's time). bsdtar (macOS): one owner, and
# none of the Mac's own metadata (no ._ files, no extended attributes) in the archive.
mtime="$(git show -s --format=%ct "$sha")"
if tar --version 2>/dev/null | grep -q 'GNU tar'; then
  tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$mtime" -C "$work/stage" -cf - "$name" | gzip -n >"$out/$name.tar.gz"
else
  COPYFILE_DISABLE=1 tar --uid 0 --gid 0 --uname root --gname root --no-mac-metadata --no-xattrs -C "$work/stage" -cf - "$name" | gzip -n >"$out/$name.tar.gz"
fi
(cd "$out" && sha256 "$name.tar.gz" >SHA256SUMS)
size="$(wc -c <"$out/$name.tar.gz" | tr -d ' ')"
say "$out/$name.tar.gz ($((size / 1048576)) MB): המנוע ב-${sha:0:7} והאפליקציה ל-web, בלי APK"
say "התקנה בחדר: bootstrap.sh --from-tarball $out/$name.tar.gz ... (SHA256SUMS לידו)"
