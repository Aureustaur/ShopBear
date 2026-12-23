#!/usr/bin/env bash
# Check that package.json, workspace packages, README.md, SECURITY.md,
# ROADMAP.md, CHANGELOG.md, and any release tag agree on the version.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${root}"

read_pkg_version() {
  node -e "const fs = require('node:fs'); const pkg = JSON.parse(fs.readFileSync(process.argv[1], 'utf8')); console.log(pkg.version ?? '');" "$1"
}

version="$(read_pkg_version package.json)"
if [ -z "${version}" ]; then
  echo "package.json has no version" >&2
  exit 1
fi

for pkg in server/package.json web/package.json; do
  ws_version="$(read_pkg_version "${pkg}")"
  if [ "${ws_version}" != "${version}" ]; then
    echo "${pkg} has version ${ws_version:-<missing>}, expected ${version}" >&2
    exit 1
  fi
done

if [ "${GITHUB_REF_TYPE:-}" = "tag" ] && [ "v${version}" != "${GITHUB_REF_NAME}" ]; then
  echo "package.json version is v${version}, but the tag is ${GITHUB_REF_NAME}" >&2
  exit 1
fi

heading="^## v${version}([[:space:]]|\$)"
if ! grep -Eq "${heading}" CHANGELOG.md; then
  echo "CHANGELOG.md has no '## v${version}' section; the release would have no notes" >&2
  exit 1
fi

section="$(awk -v heading="${heading}" '
  $0 ~ heading { inside = 1; next }
  inside && /^## / { exit }
  inside { print }
' CHANGELOG.md)"

if ! printf '%s\n' "${section}" | grep -Eq '^[[:space:]]*(### |[-*+] )'; then
  echo "CHANGELOG.md has a '## v${version}' section with no entries; the release would have no notes" >&2
  exit 1
fi

if ! grep -qF "[![Version: v${version}]" README.md \
  || ! grep -qF "badge/Version-v${version}-" README.md; then
  echo "README.md badge does not show v${version} in both its label and its link" >&2
  exit 1
fi

if ! grep -qF "ShopBear (\`v${version}\`)" README.md; then
  echo "README.md intro line does not say 'ShopBear (\`v${version}\`)'" >&2
  exit 1
fi

series="$(printf '%s' "${version}" | awk -F. '{ print $1 "." $2 ".x" }')"
if ! grep -qF "${series}" SECURITY.md; then
  echo "SECURITY.md does not list supported series ${series}" >&2
  exit 1
fi

if ! grep -Eq "^Baseline:.*v${version}" ROADMAP.md; then
  echo "ROADMAP.md baseline heading does not reference v${version}" >&2
  exit 1
fi

echo "Release metadata agrees: v${version} (package.json, workspaces, README.md, SECURITY.md, ROADMAP.md, CHANGELOG.md)"
