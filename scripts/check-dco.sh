#!/usr/bin/env bash
#
# Checks that every commit in a range carries a Developer Certificate of Origin
# sign-off (https://developercertificate.org) from the person who made it.
#
#   scripts/check-dco.sh <base> <head>
#   scripts/check-dco.sh origin/main HEAD      # your branch, before you push
#
# A commit passes when it has a `Signed-off-by:` trailer whose email address is
# the commit's author or committer. Merge commits are skipped: they carry no
# change of their own.
#
# Only commit ids are printed, never subjects or names. Those are written by
# whoever opened the pull request, and anything echoed into a CI log can be read
# by the runner as a command.

set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "Usage: scripts/check-dco.sh <base> <head>" >&2
  exit 2
fi
base="$1"
head="$2"

lower() { tr '[:upper:]' '[:lower:]'; }

checked=0
missing=()
while IFS= read -r sha; do
  [ -n "$sha" ] || continue
  checked=$((checked + 1))
  author="$(git log -1 --format='%ae' "$sha" | lower)"
  committer="$(git log -1 --format='%ce' "$sha" | lower)"

  signed=0
  while IFS= read -r trailer; do
    case "$trailer" in
      *'<'*'>'*) ;;
      *) continue ;;
    esac
    email="${trailer##*<}"
    email="$(printf '%s' "${email%%>*}" | lower)"
    if [ -n "$email" ] && { [ "$email" = "$author" ] || [ "$email" = "$committer" ]; }; then
      signed=1
    fi
  done < <(git log -1 --format='%(trailers:key=Signed-off-by,valueonly,unfold)' "$sha")

  [ "$signed" -eq 1 ] || missing+=("$sha")
done < <(git rev-list --no-merges "$base..$head")

if [ "${#missing[@]}" -eq 0 ]; then
  echo "All $checked commit(s) are signed off."
  exit 0
fi

echo "${#missing[@]} of $checked commit(s) have no sign-off matching their author:"
for sha in "${missing[@]}"; do
  echo "  ${sha:0:12}"
done
cat <<'EOF'

Every commit needs a line like this, with the name and email you commit with:

  Signed-off-by: Ada Lovelace <ada@example.com>

It certifies that you may submit the change under this project's licence.
To add it:

  git commit --amend -s --no-edit     # the most recent commit
  git rebase --signoff <base>         # every commit on your branch

then push again. CONTRIBUTING.md explains what the sign-off means.
EOF
exit 1
