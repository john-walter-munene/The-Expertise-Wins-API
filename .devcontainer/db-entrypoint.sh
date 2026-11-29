#!/bin/sh
# ─── Entrypoint for the PostgreSQL container ─────────────────────────────────
#
# The `db` service also runs the CLI, so `npm run sync` and friends execute
# INSIDE the database container itself instead of in a throwaway container.
#
# The image has Postgres but no Node, so Node is downloaded into this
# container's writable layer on first boot (kept until the container is
# re-created). `postgres` then starts exactly as the official image would.
#
# The CLI's database client (Prisma) needs the Alpine/musl builds of both its
# engines, which the Debian app image never produces. Boot installs them from
# Prisma's own cache: see cli/ensure-prisma-engine.js.
#
# The repository is mounted read/write at /workspace, like it is in the app
# container, so `npm run sync` works here unchanged.

NODE_VERSION="${CLI_NODE_VERSION:-22.23.5}"

install_node_if_missing() {
  # Verify it actually RUNS: an unusable copy must not count as installed.
  if [ -x /opt/node/bin/node ] && /opt/node/bin/node --version >/dev/null 2>&1; then
    return 0
  fi
  rm -rf /opt/node

  echo "[cli-runtime] Node is not in this container yet; installing it once." >&2
  arch="$(uname -m)"
  case "$arch" in
    x86_64) node_arch="x64" ;;
    aarch64) node_arch="arm64" ;;
    *) echo "[cli-runtime] unsupported architecture: $arch" >&2; return 1 ;;
  esac

  # postgres:16-alpine is musl; the glibc Node build cannot run there.
  libc=""
  if ls /lib/ld-musl-* >/dev/null 2>&1; then
    libc="-musl"
  fi

  url="https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${node_arch}${libc}.tar.xz"
  tmp="/tmp/node.tar.xz"
  if ! wget -qO "$tmp" "$url"; then
    echo "[cli-runtime] could not download $url" >&2
    return 1
  fi

  mkdir -p /opt/node
  tar -xJf "$tmp" -C /opt/node --strip-components=1
  rm -f "$tmp"
  ln -sf /opt/node/bin/node /usr/local/bin/node
  ln -sf /opt/node/bin/npm /usr/local/bin/npm
  ln -sf /opt/node/bin/npx /usr/local/bin/npx
  echo "[cli-runtime] Node $(/opt/node/bin/node --version) installed." >&2
}

# Only pay for the download when something asks for Node. Starting the database
# (the image's own command) never does.
case "${1:-}" in
  node|npm|npx|sh|bash|boot)
    install_node_if_missing || exit 1
    ;;
esac

if [ "${1:-}" = "boot" ]; then
  shift
  # Prisma picks its engine from the OpenSSL it finds. Without this package it
  # looks for the openssl-1.1.x build, which does not exist for 6.x, and every
  # prisma command fails with "Schema engine exited". ~3 MB, once per container.
  command -v openssl >/dev/null 2>&1 || apk add --no-cache openssl >/dev/null
  # The shared node_modules came from the Debian app image, so it only holds the
  # Debian engines. Repair it, but never block the DATABASE from starting: a
  # failure only affects CLI commands, which report the problem themselves.
  node /workspace/cli/ensure-prisma-engine.js || \
    echo "[cli-runtime] WARNING: a Prisma engine is missing; restart this container to retry." >&2
  # A mount can hide image contents, exactly as in the app container: repair an
  # empty dependency directory instead of failing on a missing module.
  for dir in /workspace /workspace/backend /workspace/cli; do
    if [ -f "$dir/package.json" ] && [ ! -d "$dir/node_modules" ]; then
      echo "[cli-runtime] installing dependencies in $dir" >&2
      (cd "$dir" && PUPPETEER_SKIP_DOWNLOAD=true npm ci --no-audit --no-fund) || exit 1
    fi
  done
  set -- postgres
fi

exec docker-entrypoint.sh "$@"
