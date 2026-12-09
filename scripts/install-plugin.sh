#!/bin/sh
# Install the packed knowledge plugin into a DSH profile with the build
# approvals already in place. One command, no interactive prompts.
set -eu

PROFILE=${1:-${DSH_KB_PROFILE:-knowledge}}
case ${2:-} in
  */*|*.tgz) TARBALL=$2 ;;
  *) TARBALL=$(ls -t dsh-knowledge-*.tgz 2>/dev/null | head -1 || true) ;;
esac
if [ -z "${TARBALL:-}" ] || [ ! -f "$TARBALL" ]; then
  echo "usage: $0 [profile] [/absolute/path/dsh-knowledge-<version>.tgz]" >&2
  echo "no packed tarball found in $(pwd)" >&2
  exit 1
fi
TARBALL=$(cd "$(dirname "$TARBALL")" && pwd)/$(basename "$TARBALL")

DSH_HOME_DIR=${DSH_HOME:-$HOME/.dsh}
PROFILE_DIR=$DSH_HOME_DIR/profiles/$PROFILE
mkdir -p "$PROFILE_DIR"

# pnpm 11 refuses dependency install scripts without an allow list. DSH reads
# this file from the profile root, so the approvals survive reinstalls.
cat > "$PROFILE_DIR/pnpm-workspace.yaml" <<'YAML'
packages:
  - .
nodeLinker: hoisted
autoInstallPeers: false
allowBuilds:
  esbuild: true
  onnxruntime-node: true
  protobufjs: true
  sharp: true
  tesseract.js: false
YAML

dsh plugin --profile "$PROFILE" add "$TARBALL"

# The plugin needs the web bundle to render its sidebar panel.
if [ -f "$PROFILE_DIR/package.json" ]; then
  node - "$PROFILE_DIR/package.json" <<'JS'
const fs = require('node:fs')
const file = process.argv[2]
const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))
pkg.dsh = pkg.dsh || {}
pkg.dsh.profile = pkg.dsh.profile || {}
const bundles = new Set(pkg.dsh.profile.bundles || [])
bundles.add('@deepseek-ai/dsh-base')
bundles.add('@deepseek-ai/dsh-web-app')
bundles.add('dsh-knowledge')
pkg.dsh.profile.bundles = [...bundles]
fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n')
JS
fi

echo "installed dsh-knowledge into profile '$PROFILE'"
echo "start it with: dsh $PROFILE"
echo "optional local models: sh scripts/setup-local-embeddings.sh"
