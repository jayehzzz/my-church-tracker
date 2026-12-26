# Contributing to My Church Tracker

Thank you for your interest in contributing to **My Church Tracker**.

## Privacy first

This application is used to track church attendance, guest follow-up, and pastoral care.

- **Never** include real member names, contact details, attendance records, environment secrets, or Auth0/Convex credentials in commits, fixtures, screenshots, issues, or pull requests.
- Use **demo mode** (`VITE_APP_MODE=demo`) or synthetic test fixtures for local development and bug reports.

## Local setup

### Prerequisites

- Node.js 24 recommended (matches CI in `.github/workflows/verify.yml`; minimum 22.17)
- npm and Git

### Quick start (no backend required)

```bash
git clone https://github.com/jayehzzz/my-church-tracker.git
cd my-church-tracker
npm ci
npm run dev:demo
```

Open the local address in the terminal and select **People**. The demo notice confirms you are using fictional records. Some actions are read-only. Address lookup and external maps are disabled. This command ignores local backend and sign-in settings without editing your files. Stop the server with Ctrl+C.

For backend work against a non-production Convex development deployment, configure an untracked `.env.local` with `VITE_APP_MODE=live`, your development `VITE_CONVEX_URL`, and Auth0 settings.

## Verification before opening a PR

`main` is branch-protected and requires the **Verify** workflow (`.github/workflows/verify.yml`) to pass before merge. Run the full local check before submitting changes.

```bash
npm run verify
```

This runs:
- `npm run test:unit` — frontend Vitest unit tests
- `npm run test:backend` — Convex backend tests (`convex-test`)
- `npm run check:backend` — TypeScript check on `convex/tsconfig.json`
- `npm run build` — SvelteKit production build

For quick edits to reporting calculations, `npm run watch:metrics` reruns the comparison metrics tests on changes. Keep the full verification step before submitting.

GitHub runs the frontend tests once with coverage, alongside the backend, browser and build checks. Both jobs must pass. For UI or workflow changes, also run

```bash
npm run test:e2e
```

## Pull request guidelines

1. Check existing issues (including `good first issue`) or open an issue before starting large changes.
2. Branch off `main` with a descriptive branch name (e.g. `feat/...`, `fix/...`).
3. Keep pull requests focused, small, and backed by tests for behavioral changes.
4. Confirm `npm run verify` passes and that no secrets or real church data appear in your diff.
5. Describe what changed, why, and how you verified it in the PR description.

## Maintainer release workflow

Production and Practice deployment procedures are documented in [docs/practice-workflow.md](docs/practice-workflow.md), [docs/release.md](docs/release.md), and [docs/recovery.md](docs/recovery.md).
