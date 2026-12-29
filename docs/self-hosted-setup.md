# Self-Hosted Multi-Church Setup Guide

This guide explains how to run **My Church Tracker** for one or more independent churches — from trying the offline demo in 60 seconds to hosting separate, locked-down Practice and Live environments on Convex, Auth0, and Vercel.

> **Privacy first:** Never commit `.env.local`, Auth0 credentials, Convex deploy keys, backup archives, or real member records to Git. Always use the offline demo (`npm run dev:demo`) for screenshots, bug reports, and pull requests.

---

## 1. How multi-church isolation works

My Church Tracker is designed around **strict per-church isolation** rather than a shared multi-tenant database:

- Each church gets its **own Convex project** (with separate **Live** and **Practice** deployments), its **own Vercel project**, and its **own Auth0 application** (or Auth0 tenant).
- No church's people, attendance, pastoral notes, giving flags, or service photos ever share a database or storage bucket with another church.
- Within each church, **Practice** (Vercel Preview + Practice Convex deployment) and **Live** (Vercel Production + Live Convex deployment) are strictly separated and pinned at build time by `src/lib/convex.js` and `vite.config.js`.

---

## 2. Prerequisites

- **Node.js 24** recommended (matches `.github/workflows/verify.yml` and the `nodejs24.x` runtime in `vite.config.js`; minimum **Node 22.17**)
- **Git** and **npm**
- Accounts for **Convex**, **Auth0**, and **Vercel** (not required for the local demo)

Clone the repository and install dependencies:

```bash
git clone https://github.com/jayehzzz/my-church-tracker.git
cd my-church-tracker
npm ci
```

---

## 3. Try the zero-backend local demo (`npm run dev:demo`)

Before provisioning cloud accounts, evaluate the full UI safely offline:

```bash
npm run dev:demo
```

Optional custom port:

```bash
npm run dev:demo -- --port 5200
```

What `scripts/dev-demo.mjs` guarantees:

- Strips all inherited `VITE_*` environment variables and ignores local `.env*` files (`envDir: false`) without editing your files.
- Refuses to start if `VERCEL_ENV` is present (demo mode is strictly development-only).
- Forces `VITE_APP_ENV=development` and `VITE_APP_MODE=demo`, binds only to loopback `127.0.0.1` (default port `5195`), and applies a strict Content-Security-Policy (`connect-src 'self' ws://127.0.0.1:*; img-src 'self' data: blob:; form-action 'self'`).
- Loads deterministic synthetic sample data from `src/lib/data/mockData.js`. Address lookups and external maps stay offline, demo edits live only in browser memory, and destructive/media actions (uploads, album writes, profile merges) are read-only.

Open the printed URL and click **People** to verify the demo notice. Press `Ctrl+C` to stop.

---

## 4. Environment variable reference

### A. Frontend variables (Vercel project settings or untracked `.env.local`)

These are **public client settings only**. Never place an Auth0 Client Secret, Convex deploy key, or private API token in any `VITE_` variable.

| Variable | Local dev (`.env.local`) | Vercel Preview (Practice) | Vercel Production (Live) | Notes |
| --- | --- | --- | --- | --- |
| `VITE_APP_ENV` | `development` | `staging` | `production` | Must be `development`, `staging`, or `production`. |
| `VITE_APP_MODE` | `live` | `live` | `live` | `demo` is rejected outside `development`. |
| `VITE_APP_VARIANT` | *(unset, or `rehearsal` for local Practice)* | `rehearsal` | *(leave unset)* | Required on Vercel Preview; displays the amber Practice banner. |
| `VITE_CONVEX_URL` | Your dev Convex HTTPS origin | Your Practice Convex HTTPS origin | Your Live Convex HTTPS origin | Origin only (no path, query, hash, or credentials). `http://localhost` / `127.0.0.1` allowed in local `development` only. |
| `VITE_REHEARSAL_CONVEX_URL` | Your Practice Convex HTTPS origin | Your Practice Convex HTTPS origin | Your Practice Convex HTTPS origin | **Set in BOTH Preview and Production.** Must differ from Live host. |
| `VITE_LIVE_CONVEX_URL` | Your Live Convex HTTPS origin | Your Live Convex HTTPS origin | Your Live Convex HTTPS origin | **Set in BOTH Preview and Production.** Must differ from Practice host. |
| `VITE_AUTH0_DOMAIN` | `your-church.region.auth0.com` | `your-church.region.auth0.com` | `your-church.region.auth0.com` | Hostname only — **no** `https://` and **no** trailing slash. |
| `VITE_AUTH0_CLIENT_ID` | Your Auth0 SPA Client ID | Your Auth0 SPA Client ID | Your Auth0 SPA Client ID | Public Single Page Application ID. |

> **Critical pinning rule (`src/lib/convex.js`):**
> - If you omit **both** `VITE_REHEARSAL_CONVEX_URL` and `VITE_LIVE_CONVEX_URL`, the upstream project's default Practice/Live pins remain active.
> - If you set **only one** pin, use a non-HTTPS URL, include a path, or point both pins to the same host, the app **fails closed** and disables all Convex connections.
> - `vite.config.js` injects `import.meta.env.HOSTING_ENV` from Vercel's build-time `VERCEL_ENV`. Vercel Preview enforces `staging + live + rehearsal + VITE_REHEARSAL_CONVEX_URL`; Vercel Production enforces `production + live + VITE_LIVE_CONVEX_URL`.

### B. Convex deployment variables (set per Convex deployment, never in frontend)

Configure these on **each** Convex deployment (Dashboard → Settings → Environment Variables, or `npx convex env set`):

| Variable | Development | Practice (Staging) | Live (Production) | Notes |
| --- | --- | --- | --- | --- |
| `AUTH0_DOMAIN` | `your-church.region.auth0.com` | `your-church.region.auth0.com` | `your-church.region.auth0.com` | Must match `VITE_AUTH0_DOMAIN` (no `https://`, no trailing slash). `convex/auth.config.ts` fails closed (`providers: []`) if omitted. |
| `AUTH0_CLIENT_ID` | Your Auth0 SPA Client ID | Your Auth0 SPA Client ID | Your Auth0 SPA Client ID | Must match `VITE_AUTH0_CLIENT_ID`. |
| `CHURCH_ENV` | `development` | `staging` | `production` | Used by `convex/lib/maintenance.ts` safety guards. |
| `CHURCH_MAINTENANCE_ENABLED` | `false` | `false` | `false` | Temporarily set `true` **only** while bootstrapping the first owner, then immediately reset to `false`. |
| `CHURCH_DATA_DISPOSABLE` | `true` *(only if disposable)* | `false` | `false` | Destructive resets require `CHURCH_MAINTENANCE_ENABLED=true`, `CHURCH_DATA_DISPOSABLE=true`, `CHURCH_ENV` in `development`/`test`, and exact confirmation `DISPOSABLE <CONVEX_CLOUD_URL>`. |

---

## 5. Step-by-step Convex backend setup (schema, indexes, crons & deployment)

1. **Create two Convex deployments** for your church (for example, a Production deployment for Live and a separate Staging/Practice deployment — plus an optional personal dev deployment for local work).
2. **Set the Convex environment variables** listed in Section 4B on each deployment (`AUTH0_DOMAIN`, `AUTH0_CLIENT_ID`, `CHURCH_ENV`, `CHURCH_MAINTENANCE_ENABLED=false`, `CHURCH_DATA_DISPOSABLE=false`).
3. **Deploy the Convex schema and functions before deploying the frontend:**
   - For your Live production deployment:
     ```bash
     npx convex deploy
     ```
   - For a separate staging/Practice deployment, select that deployment explicitly via your Convex deploy key or project link before running `npx convex deploy`.
4. **Verify schema, indexes, and scheduled jobs in the Convex Dashboard:**
   - **Schema (`convex/schema.ts`):** 33 tables, 100 secondary indexes, and 2 full-text search indexes (`search_first_name` and `search_last_name` on `people`). Wait until all indexes finish building before releasing the frontend.
   - **Cron job (`convex/crons.ts`):** Confirm the daily scheduled job `"synchronise quarterly re-engagement"` (`internal.crm.runQuarterlyReengagement`) is registered at `00:10 UTC`. It is idempotent and safe across retries.
5. **Optional default meeting programmes:** Default meeting programmes are **not** auto-created on page load. After signing in as an owner/admin, trigger the explicit setup action on the **Meetings** page if you want default programme templates.

---

## 6. Auth0 configuration & bootstrapping the first church owner

### A. Configure Auth0

1. In Auth0, create a **Single Page Application (SPA)**.
2. Under **Settings → Application URIs**, add your church's exact origins to **Allowed Callback URLs**, **Allowed Logout URLs**, and **Allowed Web Origins**:
   - `https://your-church-live.vercel.app`
   - `https://your-church-practice.vercel.app`
   - `http://localhost:5173` *(only if running connected local dev)*
3. Under **Authentication → Database**, enable an **Email/Password (`Username-Password-Authentication`)** connection with **email verification required**.
   - `convex/lib/security.ts` enforces `EMAIL_VERIFICATION_REQUIRED` for all `auth0|` password logins before they can request or use access.
   - Optional: enable Google social login if your team signs in with Google.
4. Copy the tenant **Domain** and SPA **Client ID** into both Vercel (`VITE_AUTH0_DOMAIN`, `VITE_AUTH0_CLIENT_ID`) and each Convex deployment (`AUTH0_DOMAIN`, `AUTH0_CLIENT_ID`).

### B. Deploy the frontend to Vercel

1. Import your repository (or fork) into Vercel (`vercel.json` configures SvelteKit with `npm run build` and `vite.config.js` targets `nodejs24.x`).
2. Configure **Preview** (Practice) and **Production** (Live) environment variables from Section 4A — ensuring **both** `VITE_REHEARSAL_CONVEX_URL` and `VITE_LIVE_CONVEX_URL` are set in **both** environments.
3. Deploy Preview first and verify the amber **PRACTICE** banner appears, then deploy Production.

### C. Bootstrap the first Owner account

My Church Tracker **never** auto-approves the first visitor and never binds access by email alone — access is strictly bound to the verified Auth0 `tokenIdentifier` (`issuer|subject`) in `crm_users`.

Repeat this one-off sequence separately for Practice and Live:

1. Open your deployed app, sign in with Auth0 (verifying your email first if using email/password), and click **Request access**.
2. Open the Convex Dashboard → **Data → `access_requests`** and copy your pending row's `external_auth_id` (this is your verified `tokenIdentifier`).
3. In Convex Dashboard → **Settings → Environment Variables**, temporarily set:
   ```text
   CHURCH_MAINTENANCE_ENABLED=true
   ```
4. Run the internal mutation `access:provisionFirstOwner` (from the Convex Dashboard **Functions** tab, or via CLI against the target deployment):
   ```bash
   npx convex run --prod access:provisionFirstOwner \
     '{"tokenIdentifier":"<copied external_auth_id>","displayName":"Your Name","canViewConfidential":true}'
   ```
   - This mutation refuses to run if an active `owner` already exists (`OWNER_ALREADY_EXISTS`).
5. **Immediately** reset `CHURCH_MAINTENANCE_ENABLED=false` in the Convex Dashboard.
6. Refresh the app — you are now signed in as **Owner** and can approve subsequent team members from the in-app **Access** page (`/access`).

### D. Role & permission boundaries (`convex/access.ts` & `convex/lib/security.ts`)

| Role | Scope & rules |
| --- | --- |
| `owner` | Full church administration plus managing accounts and access requests in `/access`. The last active owner cannot be downgraded or deactivated (`LAST_OWNER_REQUIRED`). |
| `admin` | Full operational management across people, services, meetings, reports, and authorized CSV exports. Confidential notes (`canViewConfidential`) and giving (`canViewGiving`) are granted explicitly. |
| `leader` | Scoped by row-level security to assigned follow-up contacts, managed Bacenta programmes/meetings, and self. **Must** be linked to a `people` record (`LINKED_PERSON_REQUIRED`); cannot view giving (`LEADER_CANNOT_READ_GIVING`). |
| `viewer` | Aggregate dashboard summary counts only (`access:summary`). Cannot read individual confidential notes or giving (`VIEWER_CANNOT_READ_NOTES`). |

Sessions keep tokens in browser memory (`cacheLocation: 'memory'`), re-verify account approval every 60 seconds and on window focus, and propagate sign-out across tabs via `BroadcastChannel('church-tracker-session')`.

---

## 7. Hosting additional churches (multi-church checklist)

To onboard a second church (Church B) alongside Church A:

1. Create a **new Convex project** for Church B with its own Live and Practice deployments.
2. Create a **new Auth0 SPA application** (or dedicated Auth0 tenant) with Church B's Live and Practice callback/logout/web origins.
3. Create a **new Vercel project** connected to your repository (or release fork) with Church B's own `VITE_REHEARSAL_CONVEX_URL`, `VITE_LIVE_CONVEX_URL`, `VITE_CONVEX_URL`, `VITE_AUTH0_DOMAIN`, and `VITE_AUTH0_CLIENT_ID`.
4. Deploy Convex functions/schema to Church B's Practice and Live deployments, then deploy Vercel.
5. Bootstrap Church B's first owner via `access:provisionFirstOwner` (remembering to reset `CHURCH_MAINTENANCE_ENABLED=false` immediately afterwards).
6. Keep upgrades predictable: pull tested upstream releases (e.g. tagged releases from `CHANGELOG.md`), run `npm run verify`, deploy Convex **before** Vercel on Practice first, smoke-test, and then promote to Live.

---

## 8. Backups, restore drills, and privacy rules

- **Do not run the upstream helper scripts** (`scripts/backup-live.py`, `scripts/check-backup-health.py`, `scripts/refresh-rehearsal.py`) against your own church — they are hard-pinned to the upstream maintainer's deployments.
- **Always include file storage in backups:** Service photos (`service_photos`) and Memories media (`memory_media`) live in Convex file storage (`_storage`). A database-only export or a Reports CSV export **cannot** restore church records or media.
  - Via Convex Dashboard: select the target deployment → **Backup & Restore** → create backup with **file storage included**.
  - Via Convex CLI (against your explicitly named deployment):
    ```bash
    npx convex export --include-file-storage --deployment <your-deployment> --path <private-backup-path.zip>
    ```
- **Rehearse restores in isolation only:** Test restoring into a separate, empty disposable deployment (`npx convex import --deployment <disposable-deployment> <snapshot.zip>`). Never pass `--replace` or `--replace-all` against a live database without independent target verification and a fresh pre-restore backup.
- **Release safety order (`docs/release.md`):** Before every production release, take a fresh file-inclusive backup, deploy Convex backend/schema first, wait for indexes to finish building, then deploy the Vercel frontend and verify the `00:10 UTC` cron job after release.
- **Data protection:** Keep backup archives encrypted/off-device outside source control, restrict Convex/Auth0/Vercel team membership to authorized church operators, and never post real names, phone numbers, addresses, or pastoral notes in GitHub issues or PRs.
