# Changelog

All notable changes to **My Church Tracker** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased] — through `56bd58b` (28 Dec 2026)

### Added

- **Monthly summary CSV export (`#17`, `7e6336f`):** Added authorized monthly attendance and distinct first-timer CSV exports on the Reports page (`MonthlySummaryExport.svelte`, `monthlySummary.js`, `exportUtils.js`), counting each person once per month across qualifying services while preserving guest repeat visits and withholding export when required evidence is unavailable.
- **One-command offline demo (`#18`, `e72db17`, `2cf0e76`):** Added `npm run dev:demo` (`scripts/dev-demo.mjs`), starting a loopback-only (`127.0.0.1:5195`) demo workspace with strict CSP, offline address lookups, and zero backend or Auth0 dependencies, backed by Playwright E2E coverage (`tests/browser/e2e/local-demo.spec.js`).
- **Independent multi-church Vercel pinning (`#17`, `42a039b`):** Added `VITE_REHEARSAL_CONVEX_URL` and `VITE_LIVE_CONVEX_URL` fail-closed environment pinning in `src/lib/convex.js` and build-time `HOSTING_ENV` verification in `vite.config.js` so other churches can self-host independently without colliding with upstream deployments.
- **Explicit meeting programme setup (`#28` / `#27`, `a60a774`):** Turned default meeting programme creation into an explicit administrator setup action rather than automatic seeding on read.
- **PR `#28` boundary & regression coverage (`#29`, `8445ca2`, `56bd58b`):** Added 40 deterministic unit, component, and Convex backend boundary tests (35 frontend + 5 backend), lifting frontend line coverage to `64.34%` with 0 per-file drift across repeated runs.

### Changed

- **Framework & dependency upgrades (`#17`, `feadef5`, `4722205`):** Migrated routing and Vercel deployment builds to SvelteKit 3 (`@sveltejs/kit` `3.5.3`, `@sveltejs/adapter-vercel` `7.0.5`, Node 24 runtime), upgraded Vite and Vitest, cleared critical/high dependency alerts, and adapted Auth0 test constructors.
- **CI workflow optimization (`#18`, `e1ac1a2`):** Streamlined `.github/workflows/verify.yml` so the frontend Vitest suite runs once with coverage in parallel with backend tests, TypeScript checks, Playwright E2E, and production build.
- **Attendance & dashboard query efficiency (`#18`, `#28`, `08d00dd`, `f35dff7`, `aa06047`):** Scoped attendance lookups to the relevant person, reused registers within each transaction, shared one service list per dashboard refresh (including empty periods), and skipped redundant profile lookups.
- **Deterministic demo fixtures (`#29`, `8445ca2`):** Replaced unseeded `Math.random()` in `src/lib/data/mockData.js` with a fixed-seed PRNG (`mulberry32`) and removed silent conditional-skip guards in `followUpCrmService.test.js`, eliminating frontend coverage drift across identical runs.

### Fixed

- **Care visit retry safety (`#18`, `c84db0f`):** Preserved mounted care visit drafts across 5-second request timeouts, locked non-retry fields, and reconciled original notes/visits on retry to prevent duplicate visits or stale success messages.
- **Permission, confidentiality & session isolation (`#17`, `#28`, `42a039b`, `f45c58b`, `5140fa2`, `e51be96`):** Enforced row-level church permissions across contact profile task history, linked task outcomes, and older history; isolated browser sessions across account switches and sign-out.
- **Duplicate profile merge & register concurrency guards (`#28`, `53b3125`, `8c7dd77`, `716b44e`, `745c9bd`, `abc84a4`, `752e436`):**
  - Reconciled attendance during duplicate profile merges and blocked unsafe contact/first-visit merges using rechecked reviewed relationship counts (`expectedRelationshipCounts`).
  - Rejected stale Services edits (`expectedRegisterVersion`) and stale/partial meeting register replacements before overwriting check-ins.
  - Blocked merged/archived profiles from being added to new service or meeting check-ins.
- **Follow-up closure & quarterly outreach integrity (`#18`, `#28`, `532db22`, `07e9ca4`, `9de7e19`):** Kept closed follow-ups out of automated tasks and 90-day quarterly re-engagement, preserved closure across attendance edits, and released settled timers cleanly.
- **Meeting registers & reporting accuracy (`#28`, `cc871c0`, `29d33b9`, `678da2a`, `1cfe579`, `21216d4`, `7142b0d`, `67c789f`, `dd3bf14`, `378b083`, `30c7c37`):**
  - Unified report totals, details, shared report dates, local calendar CSV dates, prayer-minute rounding, and Sunday follow-through rules.
  - Preserved dated expectations, excused absences, and confirmed register removals when moving a completed meeting or changing programmes.
  - Omitted voided responses from previous Sunday results while retaining actual attendance records.
  - Restored demo meeting previews and allowed administrators to confirm missing register entries.

---

## [1.0.0] — 2026-12-14 (`6891d33`)

Initial open-source release of **My Church Tracker** (`#12`, `cd44c9c`, `6891d33`).

### Included in `v1.0.0`

- **Core operations dashboard:** People directory with rich profiles, service attendance and first-timer tracking, evangelism outreach and salvation metrics, pastoral care visitations, recurring meetings/programmes (Bacenta, Basonta, prayer, workers), leader workspace (`My Bacenta`), follow-up pipeline, discipleship/development tracking, service photo memories, reports, and role-scoped access management (`/access`).
- **Backend & security architecture:** Convex schema and row-level access control (`convex/access.ts`, `convex/lib/security.ts`), Auth0 SPA authentication with owner-approved accounts (`crm_users` / `access_requests`), and scheduled quarterly re-engagement (`convex/crons.ts`).
- **Open-source governance & documentation:** MIT `LICENSE`, `CONTRIBUTING.md`, `SECURITY.md`, GitHub PR/issue privacy templates, Practice/release/recovery runbooks (`docs/`), and GitHub Actions CI (`Verify` workflow with Vitest frontend, `convex-test` backend, TypeScript check, Playwright E2E, and SvelteKit build).
