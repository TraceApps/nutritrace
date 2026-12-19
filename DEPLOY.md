# NutriTrace — Deployment Guide

## Quick Start

```bash
# Clone and start
git clone git@github.com:traceapps/nutritrace.git
cd nutritrace
cp .env.example .env          # edit as needed
docker compose up -d
```

The app will be available at `http://localhost:3001`.

---

## Image tags

Every release publishes a multi-arch (linux/amd64 + linux/arm64) image to
**two registries** with an identical tag set. GHCR is primary; Docker Hub
is a discoverability mirror. Both are first-class; pick whichever fits.

- **`ghcr.io/traceapps/nutritrace`** (primary)
- **`traceapps/nutritrace`** on [Docker Hub](https://hub.docker.com/r/traceapps/nutritrace) (mirror)

Two tags are published (examples below use GHCR; swap the prefix for
Docker Hub if preferred):

| Tag | Updates when | Use case |
|-----|--------------|----------|
| `ghcr.io/traceapps/nutritrace:latest` | Every stable release | Running the app |
| `ghcr.io/traceapps/nutritrace:dev` | Every push to `dev` branch | Leading edge, not for production |

There are no version-number tags (`:1`, `:1.4`, `:1.4.0`); the ones published
for the first releases stopped updating and were retired. To hold a server on
one exact build, pin it by digest
(`ghcr.io/traceapps/nutritrace@sha256:...`; `docker inspect --format
'{{index .RepoDigests 0}}' ghcr.io/traceapps/nutritrace:latest` prints the one you run).

---

## Testing pre-release builds

Two mechanisms cover pre-release testing between stable releases.

### `dev-latest` (rolling, primary)

Every dev-worthy build refreshes the [`dev-latest`](https://github.com/traceapps/nutritrace/releases/tag/dev-latest) GitHub pre-release. The APK is signed with the same keystore as stable releases, so it upgrades in place. Same guarantees as the Docker `:dev` tag, which auto-publishes on every push to `dev`. This is the default channel for testers who want "always the newest thing."

### Milestone `v<version>-devNN` (occasional, pinnable)

When a specific feature or fix is worth its own tester milestone (a new wearable integration, an Adaptive TDEE change, a big backup rework), a numbered pre-release gets cut: `v1.0.4-dev01`, `v1.1.0-dev01`, etc. These get their own permanent GH release, their own tester-facing notes, but no Docker tag of their own: the server side of a milestone is the `:dev` image. `dev-latest` is refreshed to point at the same commit.

Iteration numbers are zero-padded two digits for 1 through 9 (`dev01`, `dev02`, …, `dev09`) and natural two digits from 10 onward (`dev10`, `dev11`, …). No dot between `dev` and the number. That keeps the identifier inside SemVer 2.0.0 §9 and gives correct lex ordering everywhere (GitHub Tags, `gh release list`). Historical tags `v1.1.0-dev.1` through `v1.1.0-dev.15` used the older dotted format; they sort correctly ahead of new no-dot tags so no retroactive rename was needed.

Use numbered dev builds when reporting bugs ("I saw this on `v1.1.0-dev02`") or if you want to install a specific milestone and stay on it. Everyone else, `dev-latest` covers you.

Both channels use the shared TraceApps keystore, so upgrading between them (or from either back to stable) works in place.

---

## docker-compose.yml

A minimal working setup:

```yaml
services:
  nutritrace:
    image: ghcr.io/traceapps/nutritrace:latest
    ports:
      - "3001:3001"
    volumes:
      - ./data/db:/data/db
      - ./data/uploads:/data/uploads
    environment:
      DB_PATH: /data/db/nutritrace.db
      UPLOADS_PATH: /data/uploads
      JWT_SECRET: change-me-to-a-long-random-string
    restart: unless-stopped
```

### With all optional features enabled

```yaml
services:
  nutritrace:
    image: ghcr.io/traceapps/nutritrace:latest
    ports:
      - "3001:3001"
    volumes:
      - ./data/db:/data/db
      - ./data/uploads:/data/uploads
    environment:
      # Required
      DB_PATH: /data/db/nutritrace.db
      UPLOADS_PATH: /data/uploads
      JWT_SECRET: change-me-to-a-long-random-string

      # Optional: SMTP for password reset / invite emails
      SMTP_HOST: smtp.example.com
      SMTP_PORT: 587
      SMTP_SECURE: "false"      # true for port 465
      SMTP_USER: user@example.com
      SMTP_PASS: yourpassword
      SMTP_FROM: '"NutriTrace" <noreply@example.com>'

      # Optional: session duration override (hours; 0 = never expires)
      # SESSION_HOURS: 720

      # Optional: backups directory (default: inside uploads volume)
      # BACKUPS_PATH: /data/backups
    restart: unless-stopped
```

---

## Environment Variables Reference

| Variable | Required | Default | Description |
|---|---|---|---|
| `DB_PATH` | Yes | `./nutritrace.db` | Path to SQLite database file |
| `UPLOADS_PATH` | Yes | `./uploads` | Path for uploaded food/meal images |
| `UPDATE_CHECK` | No | unset | Set to `off` to stop the server asking GitHub about new releases, whatever the in-app setting says |
| `JWT_SECRET` | Yes (prod) | `dev-secret` | Secret for signing JWT auth tokens — **change this**. Server refuses to start in production with the dev default. |
| `TOKEN_ENC_KEY` | No | derived from `JWT_SECRET` | At-rest encryption key (AES-GCM, HKDF) for OIDC client secrets and wearable OAuth tokens. By default we derive a key from `JWT_SECRET`, which means rotating `JWT_SECRET` invalidates every stored secret too. Set `TOKEN_ENC_KEY` explicitly if you want to rotate session tokens without forcing users to re-authorize their wearables and re-enter OIDC client secrets. Use a long random string (e.g. `openssl rand -base64 48`). |
| `PORT` | No | `3001` | Internal Express port (map to host in docker-compose) |
| `LOG_LEVEL` | No | `info` | `error` \| `warn` \| `info` \| `debug` \| `trace`. Use `debug` for verbose wellness sync output. |
| `TRACE_REQUEST_BODIES` | No | unset | Set to `1` with `LOG_LEVEL=trace` to log redacted request bodies temporarily. |
| `TRACE_REQUEST_PATHS` | No | `/api/diary,/api/sync/push` | Comma-separated body-trace path prefixes; `*` traces all and `none` traces no request bodies. |
| `TRACE_BODY_MAX_BYTES` | No | `32768` | Maximum serialized bytes emitted for one traced request body. |
| `RECOVERY_TOKEN` | No | (none) | Lockout-recovery token for Locked Out? on the login page. It can reset two-step sign-in for one account (the token must be 16 characters or more for this) or disable user management. Without it, both are off. |
| `TWO_STEP_KEY` | No | generated | Key that locks two-step sign-in secrets, kept apart from `JWT_SECRET`. Unset, NutriTrace makes `two-step.key` next to the database (the `/data/db` volume) the first time someone sets up two-step sign-in, and keeps it across restarts. Set it (or `TWO_STEP_KEY_FILE`, 32 characters or more) only to keep it outside the data folder. If it changes or is lost, codes from authenticator apps stop working until reset: recovery codes still sign in. See [Two-step sign-in](#two-step-sign-in). |
| `OIDC_APP_LINK_TOKEN` | No | on | `off` refuses single sign-on from Android builds that take their sign-in in the deep link (from before the one-time code). See [Sessions](#sessions). |
| `MAX_SESSION_HOURS` | No | `8760` (1 year) | Cap on JWT + cookie lifetime. The per-user setting in app_config can be lower than this but cannot exceed it. |
| `PUBLIC_URL` | No | unset | The full address people open the app at, subpath included (e.g. `https://nutrition.example.com` or `https://example.com/nt`). Links in password reset, invite and sharing emails use it. Unset, they use an address an admin has opened the app at; until an admin has opened it once, only an admin's own request sends an email. Never taken from request headers. The server also takes it as the app's own address when it refuses changes sent from other sites' pages: set it if your reverse proxy passes neither the public `Host` nor `X-Forwarded-Host`; otherwise changes from a browser are refused (403, `cross_site`) over plain http, and over https from older browsers without `Sec-Fetch-Site` (such as Safari before 16.4). |
| `INSECURE_COOKIES` | No | `0` | Set `1` to send the sign-in cookie over plain HTTP too. The cookie is HTTPS-only by default, so at a plain `http://` address other than `localhost` (a LAN IP, an Unraid WebUI link) the browser drops it and signing in loops back to the sign-in page; the sign-in and setup screens say so. Use `1` only on a trusted LAN, and leave it `0` behind HTTPS. See [Plain-HTTP LAN](https://traceapps.github.io/docs/getting-started/lan-http/). |
| `BACKUPS_PATH` | No | Inside uploads dir | Where full ZIP backups are stored |
| `TZ` | No | `UTC` | The server's time zone, such as `America/New_York` (needs no tzdata). Names backups and runs a backup schedule that has no time zone of its own, `BACKUP_TIME` included. A schedule set in Settings > Backup keeps the time zone of the browser that set it. Set it in the container's environment and restart. |
| `DEFAULT_LANGUAGE` / `DEFAULT_DATE_FORMAT` / `DEFAULT_TIME_FORMAT` / `DEFAULT_ENERGY_UNIT` / `DEFAULT_OFF_SEARCH_LANGUAGE` / `DEFAULT_OFF_SEARCH_COUNTRY` | No | each device's language and region | What everyone who hasn't chosen their own starts with. Each one set locks it in Settings > Users > Defaults for Everyone. Values as `.env.example` lists them. |
| `SMTP_HOST` | No | — | SMTP server hostname |
| `SMTP_PORT` | No | `587` | SMTP port |
| `SMTP_SECURE` | No | `false` | `true` for TLS (port 465), `false` for STARTTLS |
| `SMTP_USER` | No | — | SMTP username |
| `SMTP_PASS` | No | — | SMTP password |
| `SMTP_FROM` | No | — | From address, e.g. `"NutriTrace" <noreply@example.com>` |
| `AI_PROVIDER` | No | — | `claude` \| `openai` \| `gemini` \| `oai-compat`. If set, AI calls are proxied server-side and the provider/model/key fields are locked in Settings for all users. |
| `AI_API_KEY` | No | — | API key for the chosen provider. Server-only, never reaches the browser. Optional when `AI_PROVIDER=oai-compat`. |
| `AI_MODEL` | No | provider default | Optional model override (e.g. `claude-haiku-5-5`, `llama3.1:8b`). Required when `AI_PROVIDER=oai-compat`. |
| `AI_BASE_URL` | No | — | Required when `AI_PROVIDER=oai-compat`. Base URL of your OpenAI-compatible endpoint, e.g. `http://ollama:11434`, with or without `/v1` on the end, or the whole `/v1/chat/completions` address. Reached from the server container, not the browser, so Docker Compose sidecars on internal networks work. |
| `AI_ENABLED` | No | — | If `true`, auto-enables the AI Assistant for all users. |
| `MCP_ENABLED` | No | `0` | Set to `1` to expose the Model Context Protocol endpoint at `/api/mcp`. Off by default. See [the MCP setup guide](https://traceapps.github.io/docs/nutritrace/mcp/) for Claude Desktop / Cursor / Codex config. |
| `MCP_WRITE_ENABLED` | No | `0` | Set to `1` to allow MCP write tools (`log_food`, `log_external_food`, `log_water`, `log_meal`, `log_body_stat`, `log_diary_batch`) to be registered. Also requires the calling token to hold `mcp:write`. |
| `MCP_DESTROY_ENABLED` | No | `0` | Set to `1` to allow MCP destructive tools (`delete_diary_entry`, `edit_diary_entry`, `create_food`, `create_meal`, `update_meal`, `delete_meal`, `update_food`, `delete_food`). Also requires the token to hold `mcp:destroy` AND every call to include `confirm: true`. |
| `ALLOWED_ORIGINS` | No | — | Comma-separated list of Origins that browser-based MCP clients may use. Server-to-server clients (no Origin header) always pass. Leave empty unless you're specifically using the MCP Inspector in a browser. `*` is refused (DNS-rebinding defense). |
| `PUBLIC_API_ENABLED` | No | `0` | Set to `1` to expose the general-purpose REST routes for your own scripts and automations: `/api/v1/diary`, `/api/v1/goals`, `/api/v1/meals`, `/api/v1/steps`, `/api/v1/body-composition` and `/api/v1/profile`. Off by default. Reuses the same `mcp:read`/`mcp:write` token scopes as MCP. Does not affect the sister-app federation routes (`/api/v1/me`, `/api/v1/foods`, `/api/v1/workouts`, `/api/v1/activity`, `/api/v1/body-measurements`), which are always on. |
| `PUBLIC_API_WRITE_ENABLED` | No | `0` | Set to `1` to allow the public API's write routes (logging food, water, a meal, or a body stat). Also requires the calling token to hold `mcp:write`. |
| `WEBHOOKS_ENABLED` | No | `0` | Set to `1` to let configured outgoing webhooks actually fire. A webhook can be created in Settings before this is set; it just will not deliver until it is. |
| `ALLOW_PRIVATE_IMAGE_URLS` | No | `0` | Set to `1` to let every account download a food, meal or profile photo given as a link from an address on your own network (private or loopback). Without it only an admin can; on a single-user install with no sign-in, only this variable allows it. Your saved CookTrace or Mealie address always works. Link-local and cloud-metadata addresses stay blocked either way. |
| `ALLOW_PRIVATE_WEBHOOK_URLS` | No | `0` | Set to `1` to allow a webhook target on a private or loopback address (a same-Docker-network Home Assistant instance, for example). Off by default; public-internet-facing installs should leave this off. |
| `FRAME_ANCESTORS` | No |  | Addresses allowed to show NutriTrace inside a frame, such as a dashboard (`https://home.example.com`; several separated by spaces or commas). By default only NutriTrace itself may. If you show NutriTrace inside a dashboard (Homarr, Organizr, Home Assistant), it shows blank after this update until you set `FRAME_ANCESTORS` to the dashboard's address, for example `FRAME_ANCESTORS=https://home.example.com`. Origins only; a path is ignored. A proxy that already sets its own frame-ancestors for the dashboard needs `FRAME_ANCESTORS` too. |

> **Note:** SMTP and AI settings can also be configured in **Settings → Email** / **Settings → AI Assistant** (admin only). Environment variables take priority over the UI and lock the corresponding fields when set.

---

## Two-step sign-in

People who sign in with a password can turn on two-step sign-in in Settings > Profile. Their secrets are locked with `two-step.key` in the database folder (or `TWO_STEP_KEY`), never stored in the clear; recovery codes are kept only as hashes. Back up the key file with the database: a backup restored on a server with another key keeps everyone's recovery codes working, but codes from authenticator apps can't be checked until two-step sign-in is reset.

Getting back in, always for one account and never with SQL:

1. **A recovery code**, on the sign-in page (Use a Recovery Code).
2. **An admin**: Settings > Users, the person's Reset Two-Step Sign-In button. The admin gives their own password (and their own code when they use two-step sign-in), and can't reset their own this way.
3. **The owner**: Locked Out? on the sign-in page, with `RECOVERY_TOKEN` (16 characters or more) and the username. Or on the server:

   ```bash
   docker exec -it nutritrace npm run reset-2fa -- <username>
   ```

   Run it with no username to list the accounts that have two-step sign-in on.

Every reset is logged, and the person is emailed when the server sends email. Single sign-on never links itself by email (Auto-Link) to an account that uses two-step sign-in, or that must set it up; a provider linked to an account before is trusted to do its own two-step sign-in. Linking a provider from Profile asks for the password (and code) first, and finishes only in the browser it started in; an email changed in Profile waits for the same check before single sign-on links by it or a password reset goes to it. Admins can require two-step sign-in for everyone in Settings > Users: anyone who signs in with a password sets it up right after their password. Single sign-on accounts aren't affected.

---

## Sessions

A sign-in lasts until it expires (Settings > Users > Session Duration, up to a year) or until the account signs its sessions out. Changing the password (in Profile, with an emailed reset link, or by an admin), turning two-step sign-in on or off, any reset of it, and **Sign Out Everywhere** in Settings > Profile sign out every browser and phone signed in to the account. The device that made the change stays signed in. The others go to the sign-in page, which says they were signed out, and anything they saved offline waits there and goes up at the next sign-in. Sessions from before this keep working until one of those happens.

API tokens and MCP tokens are separate credentials: none of this signs them out, and each has its own Revoke in Settings > API Tokens. Creating a token asks for the password (and the two-step code when that's on); an account that signs in with single sign-on only must have signed in within the last 15 minutes. A token can expire after 30 days, 90 days or a year, or never; tokens made before this keep working.

The Android app finishes single sign-on with a one-time code that only it can swap for its sign-in. Android builds from before that code get their sign-in in the deep link itself (`nutritrace://oidc-callback`), which another app on the phone could catch. They still sign in, and the server log says so each time; set `OIDC_APP_LINK_TOKEN=off` to refuse them (they're told to update NutriTrace). Off will become the default after the next main release.

---

## First Run

1. **Open the app** — you'll be prompted with a setup wizard on first visit.
2. **Create your account** — the first account created is automatically admin.
3. **Single-user mode** — if you never create a second user account, the app runs without authentication (no login required). Add users in Settings → User Management to enable multi-user mode.
4. **Coaching (optional).** In multi-user mode, an admin can give an account the Coach role in Settings → Users. Coaching uses the server you already run: no extra setup, environment variable or port. Notifications go through each person's ntfy, Gotify or Apprise (Settings → Notifications); the optional email copy uses your SMTP settings. Message photos are kept under `UPLOADS_PATH/coaching` and never served publicly, so keep backing up `UPLOADS_PATH` as usual.

Opening the app from another device at a plain `http://` address (a LAN IP, an Unraid WebUI link)? Signing in only sticks over HTTPS, or with `INSECURE_COOKIES=1` on a trusted LAN; the sign-in and setup screens say so. `http://localhost` on the server itself works in Chrome and Firefox either way. See [Plain-HTTP LAN](https://traceapps.github.io/docs/getting-started/lan-http/).

---

## Connecting Fitbit or Withings

Each user connects their own fitness tracker using their own developer API credentials. No admin setup required.

### Fitbit

1. Go to [dev.fitbit.com](https://dev.fitbit.com) and sign in with your Fitbit account.
2. Click **Register an App**.
3. Fill in the form:
   - **Application Type**: Personal
   - **Redirect URL**: `https://your-domain.com/api/wellness/fitbit/callback`
   - Other fields: any values are fine
4. Copy your **Client ID** and **Client Secret**.
5. In NutriTrace → Settings → Wellness → Fitbit, paste the credentials and save.
6. Click **Connect** — you'll be redirected to Fitbit to authorize, then back to the Wellness page.

**Required OAuth scopes** (automatically requested): `activity`, `heartrate`, `sleep`, `oxygen_saturation`, `respiratory_rate`, `cardio_fitness`, `temperature`, `profile`, `location` (the last one is needed for TCX/GPS route data on workout logs)

### Withings

1. Go to [developer.withings.com](https://developer.withings.com) and sign in.
2. Create a new application.
3. Set the **Callback URL** to: `https://your-domain.com/api/wellness/withings/callback`
4. Copy your **Client ID** and **Client Secret**.
5. In NutriTrace → Settings → Wellness → Withings, paste the credentials and save.
6. Click **Connect** to authorize.

**Required scopes**: `user.info`, `user.metrics`, `user.activity`

---

## Local Open Food Facts mirror

Self-hosters on air-gapped networks, in strict-egress environments, or just wanting resilience when the OFF API is down can point NutriTrace at a local OFF DuckDB mirror. Barcode and food-name lookups try the mirror first; on a miss they fall back to the public OFF API unless you opt into full air-gap mode.

### Setup

1. Uncomment the OFF mirror volume mount in `docker-compose.yml`. **Bind-mount a parent directory, not the file itself** — Docker auto-creates missing single-file bind-mount sources as directories on the host, which then surfaces inside the container as a directory at the mount point and breaks atomic-swap refresh with `EISDIR` (issue #22 followup):
   ```yaml
   - ${OFF_LOCAL_DB_HOST_PATH:-./off-mirror}:/data/off-mirror
   ```
   The mount is read-write so NutriTrace can perform in-place refresh via atomic swap. Earlier docs suggested `:ro`; if you previously set that, change it to writable so scheduled and manual refreshes work.

2. Set the env vars in `.env`:
   ```bash
   OFF_LOCAL_DB_HOST_PATH=/path/on/host/off-mirror        # parent directory on host
   OFF_LOCAL_DB=/data/off-mirror/off.parquet              # in-container path to the file
   # Optional — pin the download URL (defaults to the maintained Hugging Face Parquet dump).
   # OFF_LOCAL_URL=https://huggingface.co/datasets/openfoodfacts/product-database/resolve/main/food.parquet?download=true
   # Optional: a regional mirror that keeps only these countries' products (names or tags, comma-separated)
   # OFF_LOCAL_COUNTRIES=United States
   # Optional — full air-gap mode (never call api.openfoodfacts.org)
   # OFF_LOCAL_ONLY=1
   ```

   Note on file formats: since rc.39, NutriTrace defaults to the OFF Parquet dump on Hugging Face (~7-8 GB) because OFF retired their pre-built native DuckDB snapshot. The lookup code transparently opens the Parquet via DuckDB's `read_parquet()` so per-barcode queries are still fast (DuckDB row-group prunes). If you still have a legacy `.duckdb` file at `OFF_LOCAL_DB`, that path is auto-detected by file extension and continues to work unchanged.

3. `docker compose up -d` to recreate the container.

4. **NutriTrace handles the initial download automatically.** On startup, if `OFF_LOCAL_DB` is set and the file is missing, it pulls the full snapshot (~7-8 GB) from `OFF_LOCAL_URL` in the background. Lookups during the initial pull fall through to the public OFF API (or, in air-gap mode, fail) until the download completes. Watch the container logs for `[off-local] refresh complete` to confirm readiness, or open Settings > Food Sources > Open Food Facts; the banner shows live download progress.

### Search Country and regional mirrors

Name search on the mirror keeps to each person's **Search Country** (Settings > Food Sources > Open Food Facts), or the instance default, as the public search does: the stock snapshot lists the countries each product is sold in (`countries_tags`). For the United States and Canada, among equally good matches the country's own packaging comes first, judged by the barcode's GS1 prefix, so a US search shows the US listing of a product before its European packaging tagged as also sold in the US. Other countries keep the usual order: where most shelf products are imported, a local barcode says little about what people buy, and GS1 itself says a prefix doesn't prove where a product is made or sold. A custom or legacy mirror file without `countries_tags` searches every country, and the app says the results are from every country.

`OFF_LOCAL_COUNTRIES` makes a **regional mirror**: each download keeps only the products sold in those countries, for example `OFF_LOCAL_COUNTRIES=United States` or `en:united-states,en:canada`. For one country the file shrinks from about 7-8 GB to well under 1 GB, and name searches and barcode lookups get much faster. Things to know:

- A refresh needs room for the mirror you have, the full download and the filtered copy at the same time; the full download is removed once the filtered copy is made, and the old mirror once the new one is in place.
- A name that matches no product (a misspelling) fails the refresh and keeps the mirror you had, rather than emptying it.
- A barcode from another country isn't in a regional mirror. Normally that lookup falls through to the public Open Food Facts API; with `OFF_LOCAL_ONLY=1` it is not found.
- Changing the countries takes effect at the next refresh (**Refresh Now** applies it right away). Settings > Food Sources > Open Food Facts shows the countries the mirror file holds now, and the ones waiting for the next refresh.
- A scheduled refresh that fails, for whatever reason, waits a day before the next try instead of re-downloading every hour. **Refresh Now** tries right away.
- Filtering uses at most 2 GB of memory and spills the rest to a temporary folder beside the mirror. `OFF_LOCAL_FILTER_MEMORY` changes the cap (for example `1GB` on a small host).

### Refreshing the mirror

The mirror refreshes itself on a schedule. Open Settings > Food Sources > Open Food Facts (admin only) and pick **Auto-Refresh**: `Off`, `Daily`, `Weekly` (default), or `Monthly`. Refreshes are full re-downloads (OFF does not publish a delta feed), so weekly is a sensible balance for most installs.

You can also click **Refresh Now** in the same panel to force an immediate refresh, regardless of the schedule. Downloads stream to `<path>.new`, validate the DuckDB opens cleanly, then atomically swap into place. A failed mid-flight download never corrupts the running mirror — the previous snapshot keeps serving until the next attempt succeeds.

**No container restart is needed.** The server closes its read-only connection during the swap and reopens against the new file in milliseconds.

If the mirror file won't open (a damaged download, say), **Settings > Food Sources > Open Food Facts** says so with the reason, and **Retry** downloads a fresh copy. Copying a good file over it works too. Neither needs a restart.

Prefer the command line? You can still drop a fresh file in place manually:

```bash
wget 'https://huggingface.co/datasets/openfoodfacts/product-database/resolve/main/food.parquet?download=true' -O /path/on/host/off-mirror/off.parquet.new
mv /path/on/host/off-mirror/off.parquet.new /path/on/host/off-mirror/off.parquet
# Optional — trigger reopen without waiting for the next lookup:
docker compose restart
```

### Fallback behavior

- **`OFF_LOCAL_DB` set, `OFF_LOCAL_ONLY` unset** (default): try local first. The public OFF API is consulted in three cases:
  1. The mirror file is unavailable (initial download in progress, query error, schema mismatch).
  2. The mirror returns a clean "not found" for a barcode lookup. Auto-heals false negatives from a stale mirror without you noticing.
  3. A name search against the mirror returns zero hits.
  Products that ARE in the mirror return instantly from local without a network round-trip.
- **`OFF_LOCAL_DB` set, `OFF_LOCAL_ONLY=1`** (or `true`; empty, `0`, `false`, `no` or `off` is off): true air-gap mode. The mirror is treated as authoritative; the public OFF API is never contacted for reads, including while the mirror is downloading or if it can't be opened, and even if `OFF_LOCAL_DB` is missing (the log warns at startup). USDA lookups are refused the same way. Product photos still load from `images.openfoodfacts.org`; block it at your firewall if nothing may leave. Misses return "product not found". Sharing products to Open Food Facts is also refused in this mode, by the app and the server, so an air-gapped admin's users can't accidentally leak data outbound by hitting the upload button.
- **`OFF_LOCAL_DB` unset**: original behavior; always hit the public OFF API.

### Notes for Android users

The native Android client normally calls `api.openfoodfacts.org` directly (bypassing the server proxy) to avoid CORS issues in the WebView. When the server reports that a local OFF mirror is configured (via `/api/app-config/env-locks`), the Android client switches to routing OFF lookups through the server proxy automatically, so the mirror gets used end-to-end. **Server-connected Android: works as expected.** Standalone Android (no server configured) has no proxy to route through, so the mirror doesn't apply — those users keep hitting the public OFF API directly.

### Backups

The mirror file is **deliberately excluded from NutriTrace's full-backup ZIPs**. It's a reproducible snapshot of 7-8 GB (much less for a regional mirror) of public OFF data; bundling it would balloon backups for no real benefit. Keep it outside the uploads folder, which backups include. Backups continue to contain only your SQLite database (foods, meals, diary, settings, etc.) and your uploaded photos. Your chosen Auto-Refresh interval is preserved (it's a tiny `app_config` row), so after restoring on a fresh install the schedule comes back automatically; the next refresh cycle (or a manual Refresh Now) re-populates the mirror file itself.

If you want a mirror snapshot in your own off-site storage, copy the `off.parquet` (or legacy `off.duckdb`) host file directly with whatever tool you already use (rsync, restic, borg, etc.) — separate from NutriTrace's backup flow.

### Caveats

- Only the public OFF read endpoints are proxied (barcode lookup `/api/v0/product/<code>.json` and name search `https://search.openfoodfacts.org/search`). Product **contributions** (write-back) go to the public OFF API directly when air-gap mode is off; in air-gap mode (`OFF_LOCAL_ONLY=1`) sharing is refused with a message. You cannot contribute to a local mirror file itself; the mirror is read-only and updates only via refresh.
- The mirror's search is a `LIKE` substring match against `product_name` + `brands`, ranked by whether the term appears at the start of the name. It's not a full-text index, so fuzzy and multi-word matching is less generous than the public OFF search. For air-gap use cases this is usually acceptable; for parity with the public search you'd need to build FTS5 indexes after download (out of scope for v1).
- DuckDB's schema isn't versioned; if OFF rotates field names in their dump, lookups may return empty `nutriments` until the local DB layer is updated. Watch the server logs for `[off-local]` warnings.

---

## Extra local food databases

Besides the Open Food Facts mirror, you can drop one or more Open Food Facts-compatible `.parquet` files into a folder and have NutriTrace serve each file as its own food database alongside OFF ([#193](https://github.com/TraceApps/nutritrace/issues/193)). Common uses include national reference tables such as ANSES CIQUAL (France) or DTU FRIDA (Denmark), or curated regional exports.

### Setup

1. Create a folder on the host (for example `./extra-dbs`) and drop your `.parquet` files into it.
2. Mount that folder into the container (read-only `:ro` is recommended because NutriTrace never writes into it) and set `EXTRA_FOOD_DBS_DIR`:
   ```yaml
   volumes:
     - ${EXTRA_FOOD_DBS_HOST_PATH:-./extra-dbs}:/data/extra-dbs:ro
   environment:
     - EXTRA_FOOD_DBS_DIR=/data/extra-dbs
   ```
3. Recreate the container (`docker compose up -d`).

Each `.parquet` file becomes a searchable source chip on the **Foods** tab named after the filename (for instance, `CIQUAL.parquet` becomes **CIQUAL**, `Local_Bakery.parquet` becomes **Local Bakery**). Sources appear in **All** mode, single-source tabs, and barcode scans, with each row labeled by its source. Replacing a file on the host updates its database automatically on the next query, and deleting a file removes the source with no container restart required.

Files inside `EXTRA_FOOD_DBS_DIR` stay outside NutriTrace's backup ZIPs, the same as `OFF_LOCAL_DB`. **Settings > Food Sources > Extra Food Databases** shows the detected `.parquet` files, their sizes, timestamps, and any open errors.

### Generating a CIQUAL database on the host

NutriTrace keeps build scripts out of the server runtime by design. To generate an OFF-compatible `CIQUAL.parquet` from the official ANSES Table de composition nutritionnelle des aliments CIQUAL (Etalab 2.0, [doi:10.57745/RDMHWY](https://doi.org/10.57745/RDMHWY)), run the bundled converter script on the host (or via cron) and point `--output` at your mounted folder:

```bash
# Download the official CIQUAL XML files directly and build CIQUAL.parquet:
node scripts/ciqual-to-parquet.mjs --download --output /path/on/host/extra-dbs/CIQUAL.parquet

# Or convert an offline directory containing alim_*.xml, compo_*.xml and alim_grp_*.xml:
node scripts/ciqual-to-parquet.mjs --input-dir ./ciqual-xml --output /path/on/host/extra-dbs/CIQUAL.parquet
```

---

## Cloudflare Tunnel (optional)

If you use Cloudflare Tunnel for external access, no special NutriTrace configuration is needed. Just set your OAuth redirect URIs to the tunnel's public URL (e.g. `https://nutritrace.example.com/api/wellness/fitbit/callback`).

**Free-tier upload limit**: Cloudflare's free plan caps proxied request bodies at **100 MB**. Normal use (auth, sync, food images) is well under this, but a full-backup *restore* upload can exceed it on accounts with many photos. Either run the restore from your local network (bypassing the tunnel), upgrade to a paid plan, or split the backup. Browsing and creating backups is fine — only restore-upload is affected.

---

## Behind a Sign-In Proxy

Behind a sign-in proxy (an Authentik or Authelia outpost, VoidAuth, Cloudflare Access), let `/api/*` through to NutriTrace without it. The Android and Wear apps can't sign in to the proxy; NutriTrace signs people in itself, with SSO when OIDC is set up (its callback is under `/api/auth/oidc/`). If the proxy answers the app instead, the app says that something other than NutriTrace answered with a web page. Examples: [The Android app behind a sign-in proxy](https://traceapps.github.io/docs/getting-started/reverse-proxy/#android-behind-a-login).

Any reverse proxy must also pass NutriTrace's CORS headers (`Access-Control-Allow-Origin` and the rest) for the Android app, whose pages run at `https://app.nutritrace.local`. A proxy that removes them (Cosmos Cloud does by default) lets the app sign in, then blocks it; the app says so. See [The Android app and CORS](https://traceapps.github.io/docs/getting-started/reverse-proxy/#android-cors).

## Reverse Proxy with Subpath

To run NutriTrace behind a reverse proxy at a subpath (e.g. `https://example.com/nutritrace/`), set the `BASE_URL` environment variable to the path prefix:

```yaml
environment:
  - BASE_URL=/nutritrace
```

The path must start with `/` and must NOT have a trailing slash. Empty (the default) keeps the app at root, identical to the previous behavior — no change for existing deployments.

With `BASE_URL` set, the app's assets, API routes, service worker, and image URLs all live under that prefix. Your reverse proxy should pass requests through *without* stripping the path:

### Caddy

```caddyfile
example.com {
  handle /nutritrace/* {
    reverse_proxy localhost:3001
  }
}
```

(Note: `handle`, not `handle_path`, since we want the prefix preserved.)

### nginx

```nginx
location /nutritrace/ {
  proxy_pass http://localhost:3001/nutritrace/;  # trailing slash on both sides
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
}
```

### Traefik (docker-compose labels)

```yaml
labels:
  - "traefik.http.routers.nutritrace.rule=PathPrefix(`/nutritrace`)"
  # No StripPrefix middleware — pass the full path through.
```

### OAuth callback URLs at a subpath

When you connect Fitbit / Withings / Garmin OAuth, register the callback URL with the dev portal **including the prefix**, for example `https://example.com/nutritrace/api/wellness/fitbit/callback`. Enter the same URL in the in-app Settings → Wellness configuration. The provider redirects back through your reverse proxy to the prefixed path, the app handles it, and the OAuth flow completes.

### Service worker and PWA install

The PWA service worker registers correctly under the subpath. Installing the PWA from a subpath uses the prefixed URL as `start_url`. Both work, but the in-app browser experience is the primary supported case for subpath deployments.

### Native Android app

If you connect the Android app to a server running at a subpath, enter the full URL including the prefix when prompted by the setup wizard (e.g. `https://example.com/nutritrace`). All subsequent API calls preserve the path.

---

## Connecting from Android

The Android app connects to your NutriTrace server over HTTPS, or over plain HTTP to a server on your own network. Local mode (no server) needs neither.

### Plain HTTP on your own network

Enter the `http://` address, such as `http://192.168.1.20:3001`. The app first asks **Connect Without Encryption?**: the connection isn't encrypted, and anyone on the same network can read and change what's sent, including your password. Use it only on your home network or over a VPN. Choose **Connect Anyway** and the app remembers the answer for that server. Settings > Server Connection then shows **Not Encrypted** under the address.

Pictures, avatars, audio and video from the server show whether you entered it by IP address or by name: Android's web view won't load them from a plain-HTTP IP address itself, so the app fetches them from your confirmed server.

Plain HTTP works only with a server at one of these addresses:

- a private IPv4 address: `10.x.x.x`, `172.16.x.x` to `172.31.x.x`, `192.168.x.x`;
- a Tailscale address (`100.64.x.x` to `100.127.x.x`), loopback `127.x.x.x` or link-local `169.254.x.x`;
- an IPv6 unique local (`fc00::/7`), link-local (`fe80::/10`) or `::1` address;
- a one-word name, such as `http://nutritrace:3001`;
- a name ending in `.local`, `.home.arpa`, `.internal` or `.lan`.

Any other `http://` address (a public domain or IP) is refused before the app sends anything, and the app points to the HTTPS options below. Over a VPN such as Tailscale or WireGuard, the tunnel already encrypts the traffic.

`INSECURE_COOKIES` makes no difference to the app: it signs in with a token, not the cookie. Set it only if browsers also open NutriTrace over plain HTTP.

Coming from a build that allowed plain HTTP without asking (a debug build you built yourself)? On first start the app asks the same question before it contacts the server. Until you choose Connect Anyway it works with what's on the phone, nothing syncs, and it asks again on the next start. A saved `http://` server that isn't on your own network is refused the same way; to switch it to an HTTPS address, use Disconnect & Use Locally in Settings > Server Connection and connect again.

### HTTPS

HTTPS works with no prompt. Three ways to get it:

#### Real domain + Let's Encrypt (recommended)

Point a real domain at your server (`nutritrace.yourdomain.com`) and terminate TLS with a publicly-trusted cert via Caddy, Traefik, nginx + certbot, etc. The DNS-01 challenge works even when your server is on an internal IP, with no port forwarding needed. Enter `https://nutritrace.yourdomain.com` in the app and you're done.

#### Cloudflare Tunnel / Tailscale Funnel / Tailscale mesh

These hand out publicly-trusted certs automatically, with no domain or cert management on your end. Enter the tunnel URL (`https://nutritrace.yourtunnel.example.com`) in the app. See the Cloudflare Tunnel section above for the free-tier upload caveat.

#### Self-signed cert + install your CA on Android

If you generate your own root CA and use it to sign certs for `nutritrace.home.arpa` (or whatever internal domain you use), install your CA on the device once and the app accepts any cert your CA signed.

1. Export your CA's certificate as a `.crt` or `.pem` file
2. On your phone: Settings > Security & Privacy > More security settings > Encryption & credentials > Install a certificate > CA certificate
3. Browse to the file and install. Android warns that anyone with this CA can monitor your traffic; that's expected, you're explicitly trusting your own CA
4. Open NutriTrace and connect to `https://nutritrace.home.arpa`

This survives app updates. You only need to repeat it if you regenerate the CA or factory-reset the device.

---

## Updating

```bash
docker compose pull
docker compose up -d
```

Data is in bind-mounted volumes and persists across updates.

---

## Docker Secrets

The container supports Docker/Swarm-style `*_FILE` environment variables. For any server environment variable, you can provide a mounted file path instead of the raw value:

- `JWT_SECRET_FILE=/run/secrets/nutritrace_jwt_secret`
- `RECOVERY_TOKEN_FILE=/run/secrets/nutritrace_recovery_token`
- `SMTP_PASS_FILE=/run/secrets/nutritrace_smtp_pass`
- `AI_API_KEY_FILE=/run/secrets/nutritrace_ai_api_key`

Rules:

- Set either `NAME` or `NAME_FILE`, not both.
- If `NAME_FILE` is set, the container reads that file at startup and exports `NAME` before Node starts.
- If the file is missing or unreadable, the container exits immediately with a startup error.

Example Compose snippet:

```yaml
services:
  nutritrace:
    image: ghcr.io/traceapps/nutritrace:latest
    environment:
      DB_PATH: /data/db/nutritrace.db
      UPLOADS_PATH: /data/uploads
      JWT_SECRET_FILE: /run/secrets/nutritrace_jwt_secret
      SMTP_PASS_FILE: /run/secrets/nutritrace_smtp_pass
    secrets:
      - nutritrace_jwt_secret
      - nutritrace_smtp_pass

secrets:
  nutritrace_jwt_secret:
    file: ./secrets/jwt_secret.txt
  nutritrace_smtp_pass:
    file: ./secrets/smtp_pass.txt
```

This works for any environment variable the server reads directly, including `TOKEN_ENC_KEY`, `SMTP_USER`, `AI_API_KEY`, and similar values.

---

## Backup & Restore

Full backups (database + uploaded images) can be created and restored from Settings → Backup & Restore. Backups are ZIP files that include all user data and can be used to migrate between servers.
