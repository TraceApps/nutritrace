# ── Stage 1: Build Svelte frontend ──────────────────────────────────────────
FROM --platform=$BUILDPLATFORM node:24-alpine AS build
WORKDIR /app
COPY package*.json ./
# scripts/postinstall.cjs is referenced by the "postinstall" npm hook, so it
# must exist before npm install runs. Copy it explicitly here so we don't
# bust the rest of the source-code Docker layer cache on every change.
COPY scripts/ ./scripts/
RUN npm install
COPY . .
RUN npm run build

# ── Stage 2: Server dependencies ────────────────────────────────────────────
# better-sqlite3 and the other native modules build from source when no
# prebuilt binary fits the platform, which needs python3 and a compiler. They
# stay in this stage: the server image gets only the finished node_modules,
# without the compiler (about 250 MB) or npm's download cache. Same base as
# the server image, so the native modules match its glibc and Node.
FROM node:24-slim AS deps
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 build-essential \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY server/package*.json ./
RUN npm install --omit=dev \
 && npm cache clean --force

# ── Stage 3: Express server + static frontend ────────────────────────────────
# Debian-slim base (not Alpine) — the @duckdb/node-bindings-linux-* native
# libraries used by the OFF mirror feature are glibc-linked and won't load
# on musl-based images. On Alpine, DuckDB fails with "Error loading shared
# library ld-linux-*.so.2: No such file or directory" because the glibc
# dynamic linker isn't present. DuckDB does not ship a musl variant of
# those node bindings, so a glibc base is required.
#
# Multi-arch note: this image builds for both linux/amd64 and linux/arm64
# (Raspberry Pi 4 / 5). npm picks the right @duckdb/node-bindings-linux-<arch>
# automatically during install based on the build platform.
# node:24 follows the newest Node 24 LTS release, so every image build picks up
# its security fixes without a Dockerfile change (24.22.1 or later carries the
# CVE-2026-111497 fix, nutritrace#302).
FROM node:24-slim
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY server/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh
COPY server/ .
COPY --from=build /app/dist ./dist
# The MCP daily-totals tool reuses the shared Nutrition module that also
# powers the Svelte frontend (source of truth for exploded-recipe / legacy
# item summing). Its relative import climbs out of /app/lib/mcp/tools to
# /src/lib/nutrition.js — mirror that path in the container so local dev
# and Docker resolve the same file without a re-export shim.
COPY src/lib/nutrition.js /src/lib/nutrition.js
# create_meal and update_meal weigh a recipe like the meal editor.
COPY src/lib/recipe-rollup.js /src/lib/recipe-rollup.js
COPY src/lib/decimal-input.js /src/lib/decimal-input.js
# Same arrangement for the Sleep Quality walk: Google Health derives it on
# the server, Health Connect on the phone, from this one file (#236).
# scripts/docker-src-imports.test.js fails if a server import of src/lib has
# no COPY line here.
COPY src/lib/sleep-quality.js /src/lib/sleep-quality.js
# Coaching resolves a client's targets for a day the way their Diary does.
COPY src/lib/goal-resolver.js /src/lib/goal-resolver.js
# Goal history keeps the configuration of a past day; the server and the
# app's local copy build it with the same rules.
COPY src/lib/goal-snapshot.js /src/lib/goal-snapshot.js
# Coaching checks a coach's recommended targets with the app's own rules.
COPY src/lib/coach-targets.js /src/lib/coach-targets.js
COPY src/lib/coach-plans.js /src/lib/coach-plans.js
# The weekly summary covers a week the way the app counts one (#232).
COPY src/lib/week.js /src/lib/week.js
# The MCP food tools search and map Open Food Facts and USDA with the app's
# own code, so an assistant gets the numbers the Foods page shows (#314).
COPY src/lib/off-map.js /src/lib/off-map.js
COPY src/lib/off-name.js /src/lib/off-name.js
COPY src/lib/off-rank.js /src/lib/off-rank.js
# off-local and off-rank rank a country's own barcodes first (#363).
COPY src/lib/gs1-country.js /src/lib/gs1-country.js
# Brands in Open Food Facts searches, shared with the app.
COPY src/lib/off-brands.js /src/lib/off-brands.js
COPY src/lib/off-nutrition-sets.js /src/lib/off-nutrition-sets.js
COPY src/lib/usda-map.js /src/lib/usda-map.js
# usda-map reads household units with units.js (#289).
COPY src/lib/units.js /src/lib/units.js
# Foods, meals and recipes read and clean their categories the app's way (#332).
COPY src/lib/categories.js /src/lib/categories.js
# Untagged weigh-ins are found and tagged with the app's own rule.
COPY src/lib/body-stats-unit.js /src/lib/body-stats-unit.js
# Also ship the root package.json so the server can read APP_VERSION from
# it at runtime when TRACEAPPS_APP_VERSION isn't injected via ARG below.
# Keeps versioning working even for builds that don't pass the build-arg.
COPY --from=build /app/package.json ./package.json
# Bake the app version into the image so the in-app updates checker can
# report the running server version. CI can pass `--build-arg
# APP_VERSION=$(node -p 'require("./package.json").version')`; falls
# back to reading /app/package.json at runtime.
ARG APP_VERSION=""
ENV TRACEAPPS_APP_VERSION=${APP_VERSION}
EXPOSE 3001
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "index.js"]
