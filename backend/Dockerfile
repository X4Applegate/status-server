# Use the floating Node 26 Alpine variant so
# rebuilds pick up the newest supported Alpine patch stream published by the
# official Node image maintainers.
FROM node:26-alpine

# Pull the latest Alpine security patches into the base layer before adding
# anything else. `apk upgrade` picks up CVE fixes that land between base-image
# rebuilds, which is the main source of "Fixable critical or high" findings
# in Scout. Runs before we add our own packages so the cache invalidates
# whenever upstream publishes new patches.
RUN apk upgrade --no-cache \
 && apk add --no-cache iputils wget tini \
 && rm -rf /var/cache/apk/*

# Writable config directory owned by the built-in non-root `node` user.
RUN mkdir -p /config && chown node:node /config

WORKDIR /app

# Copy manifests first for layer-cache friendliness, then install *only*
# production deps from the committed lockfile for reproducible builds.
COPY --chown=node:node package.json package-lock.json ./
#
# Then remove the npm CLI itself (and npx/corepack). The app never runs npm at
# runtime, but the copy bundled with the Node image carries its own vendored
# dependencies (tar, glob, minimatch, ...) and those were every CVE Trivy found
# in the v3.16.16 image: 28 findings, 25 high, none in the app's own packages.
# Deleting the tool is the only fix that does not wait on an upstream npm release.
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /root/.npm /home/node/.npm

# App source.
COPY --chown=node:node server.js public-status.js public-status-serializer.js ./
COPY --chown=node:node views ./views
COPY --chown=node:node public ./public

ENV NODE_ENV=production
ENV PORT=3000
ENV CHECK_INTERVAL=30000
ENV CONFIG_PATH=/config/servers.json
# Silences noisy npm telemetry nags at container start.
ENV NPM_CONFIG_UPDATE_NOTIFIER=false

EXPOSE 3000

# Drop privileges — runtime does not need root.
USER node

# Docker reports the container unhealthy if /healthz fails 3× in a row.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1

# tini runs as PID 1 instead of node. Node as PID 1 ignores SIGTERM until its
# own handler is installed (so `docker stop` during boot waited for SIGKILL)
# and never reaps orphaned children — timed-out healthcheck wgets and ping
# children were left behind as zombies. tini forwards signals and reaps them.
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server.js"]
