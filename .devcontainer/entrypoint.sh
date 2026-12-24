#!/bin/sh
set -eu

# The bind mount and named volume can hide dependencies baked into the image.
# Initialize/repair the CLI volume on first use, then leave it cached.
if ! node -e "require.resolve('axios', { paths: ['/workspace/cli'] })" >/dev/null 2>&1; then
  echo "Installing CLI dependencies into cli_node_modules..."
  PUPPETEER_SKIP_DOWNLOAD=true npm ci --prefix /workspace/cli
fi

# The bind mount and named volumes hide dependencies baked into the image.
# A freshly created named volume starts empty, which leaves the backend and
# frontend without their node_modules and makes the dev servers fail to start
# while the published ports still appear open. Repair them on first use.
install_if_missing() {
  label="$1"
  dir="$2"
  if ! node -e "require.resolve('$label', { paths: ['$dir'] })" >/dev/null 2>&1; then
    echo "Installing dependencies into $dir/node_modules..."
    PUPPETEER_SKIP_DOWNLOAD=true npm ci --prefix "$dir"
  fi
}

install_if_missing next /workspace/frontend
install_if_missing express /workspace/backend

# The generated Prisma client can outlive the JS runtime it was built against
# inside the shared backend_node_modules volume: a stale query engine then
# panics at runtime ("Failed to deserialize constructor options ... missing
# field enableTracing") and every API query fails while the published port
# still looks open. Regenerate when the client itself is broken. A database
# that is merely unreachable (still starting) must not trigger a needless
# generate, so the probe tells the two apart by exit code:
#   0 = connected, 1 = DB unreachable but client fine, 2 = client broken.
prisma_client_state() {
  node -e '
    const { PrismaClient } = require("/workspace/backend/node_modules/@prisma/client");
    const p = new PrismaClient();
    p.$queryRawUnsafe("select 1")
      .then(() => process.exit(0))
      .catch((e) => {
        const msg = String(e && e.message ? e.message : e);
        if (/reach database server|P1000|P1001|P1002|Authentication failed/i.test(msg)) process.exit(1);
        process.exit(2);
      });
  ' >/dev/null 2>&1
}
prisma_client_state || PRISMA_STATE=$?
PRISMA_STATE=${PRISMA_STATE:-0}
case "$PRISMA_STATE" in
  2)
    echo "Regenerating stale Prisma client in backend..."
    (cd /workspace/backend && npx prisma generate) || true
    ;;
esac

exec "$@"
