# ⛪ My Church Tracker

[![Verify](https://github.com/jayehzzz/my-church-tracker/actions/workflows/verify.yml/badge.svg)](https://github.com/jayehzzz/my-church-tracker/actions/workflows/verify.yml)
![SvelteKit](https://img.shields.io/badge/SvelteKit-FF3E00?style=for-the-badge&logo=svelte&logoColor=white)
![TailwindCSS](https://img.shields.io/badge/Tailwind_CSS-38B2AC?style=for-the-badge&logo=tailwind-css&logoColor=white)
![Convex](https://img.shields.io/badge/Convex-EF4823?style=for-the-badge&logo=convex&logoColor=white)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=for-the-badge)](LICENSE)

> **An open-source, data-driven church operations dashboard for tracking service attendance, first-time guests, pastoral follow-up, and community care.**

[Getting Started](#-getting-started) · [Self-Hosted Setup](docs/self-hosted-setup.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security Policy](SECURITY.md) · [License](LICENSE)

---

## ✨ Overview

**My Church Tracker** is a premium, high-performance web application designed to help church leaders visualise and manage their community data. Built with **SvelteKit** and **Tailwind CSS**, it offers a sleek, dark-mode-first interface that makes complex data intuitive and actionable.

Gone are the days of clunky spreadsheets. This tracker provides real-time insights into attendance, salvation decisions, evangelism efforts, and member care.

## 🚀 Key Features

### 👥 **Smart People Directory**
*   **Rich Profiles:** detailed member view with attendance history and engagement metrics.
*   **Advanced Filtering:** Filter by spiritual status, join date, age group, and more.
*   **Interactive Analytics:** Visualise growth trends and demographic breakdowns instantly.

### 📊 **Dynamic Dashboards**
*   **Service Tracking:** Monitor attendance trends, guest retention, and service type distribution.
*   **Evangelism Metrics:** Track outreach impact, salvation decisions, and top inviters.
*   **Visitation Logs:** Keep track of pastoral care visits and follow-ups with a dedicated calendar view.

### 🎨 **Premium UX/UI**
*   **Dark Mode Native:** Designed for focus and visual comfort.
*   **Smooth UI & Custom Charts:** Lightweight transitions and purpose-built SVG charts with interactive period drill-downs.
*   **Mobile Responsive:** Fully functional on tablets and desktops.

---

## 🛠️ Technology Stack

This project leverages the bleeding edge of web development:

*   **Framework:** [SvelteKit](https://kit.svelte.dev/) (Svelte 5 Runes)
*   **Styling:** [Tailwind CSS](https://tailwindcss.com/)
*   **Charts:** Custom SVG chart components
*   **Icons:** [Lucide Icons](https://lucide.dev/)
*   **Backend:** [Convex](https://www.convex.dev/)
*   **Authentication:** [Auth0](https://auth0.com/) with role-scoped access checks in `convex/access.ts`
*   **Testing & CI:** Vitest (frontend + `convex-test` backend), Playwright E2E, and GitHub Actions ([verify.yml](.github/workflows/verify.yml))

---

## ⚡ Getting Started

For the day-to-day process of requesting, trying and approving changes, start with
[Making changes with Practice](docs/practice-workflow.md). Practice has a separate
copy of the church data and a permanent website link.

Follow these steps to set up the project locally on your machine.

### Prerequisites
*   Node.js 24 recommended to match CI and Vercel (minimum 22.17)
*   Git
*   A non-production Convex development deployment for live local work

### 1. Clone the repository
```bash
git clone https://github.com/jayehzzz/my-church-tracker.git
cd my-church-tracker
```

### 2. Install dependencies
```bash
npm install
```

### 3. Try the local demo

```bash
npm run dev:demo
```

Open the printed local address and choose **People**. Look for the demo notice and sample people. No account, backend or environment file is needed. Use fictional examples only. Some actions are read-only and demo edits stay in this browser. Stop the server with Ctrl+C.

### 4. Optional connected development

For a separate development deployment, copy `.env.example` to an untracked `.env.local` and set `VITE_APP_ENV=development`, `VITE_APP_MODE=live`, a development `VITE_CONVEX_URL` and the Auth0 values. Then run `npm run dev`.

### Checks and release workflow

Run the full verification suite (frontend unit tests, Convex backend tests, backend TypeScript check, and production build) with:

```bash
npm run verify
```

For end-to-end browser workflows, run `npm run test:e2e`. Preview deployments use an isolated staging Convex
deployment; production release requires separately configured Vercel and Convex
production environments. Local development never deploys or releases production.

### Hosting your own church on Vercel

For the full multi-church walkthrough (environment variables, Convex schema/index deployment, Auth0 setup, bootstrapping the first owner, and backup rules), see the [Self-Hosted Multi-Church Setup Guide](docs/self-hosted-setup.md).

Use separate Convex deployments for Practice and Live. Set both public pins in
**both** Vercel environments before building. Set `VITE_REHEARSAL_CONVEX_URL` to
your Practice HTTPS origin and `VITE_LIVE_CONVEX_URL` to your Live HTTPS origin.
Use distinct hosts without paths. Configure Auth0 for your own domains and
deploy the matching Convex functions to each database.

| Variable | Preview | Production |
| --- | --- | --- |
| `VITE_APP_ENV` | `staging` | `production` |
| `VITE_APP_MODE` | `live` | `live` |
| `VITE_APP_VARIANT` | `rehearsal` | Leave unset |
| `VITE_CONVEX_URL` | Your Practice URL | Your Live URL |

Without either pin, the original project's Practice safeguards remain in effect.
Supplying just one pin or using the same host for both disables the connection.
The repository's backup and rehearsal refresh scripts are specific to the
original installation. Do not use them for your own deployment. The original
maintainer's workflow is in [Practice](docs/practice-workflow.md).

Recovery is provider-managed Convex Backup & Restore and must include file
storage for service photos. Follow [the recovery guide](docs/recovery.md) for
retention, isolated restore rehearsal, and destructive-restore safeguards.

The staged backend/frontend order, migration safeguards, and rollback limits
are documented in the [release runbook](docs/release.md). Passing these checks
means the code is ready for staging verification; it is not a production
deployment.

---

## 📂 Project Structure

```bash
convex/               # Convex schema, queries, mutations, crons, access control, and backend tests
src/
├── lib/
│   ├── components/   # Reusable UI components (Charts, Cards, Filters, Modals)
│   ├── services/     # Data fetching and business logic
│   └── stores/       # Global state management
├── routes/
│   ├── people/       # Directory & member profile pages
│   ├── services/     # Service attendance & first-timer tracking
│   ├── evangelism/   # Outreach & salvation metrics
│   ├── visitation/   # Pastoral care visits & follow-ups
│   ├── meetings/     # Recurring meetings & attendance
│   ├── my-bacenta/   # Leader workspace & group follow-up
│   ├── pipeline/     # Follow-up & guest pipeline
│   ├── reports/      # Attendance and ministry summaries
│   ├── development/  # Discipleship & growth tracking
│   ├── memories/     # Service photo memories
│   └── access/       # Role & access management
└── app.css           # Global styles & design tokens
```

---

## 🤝 Contributing & Security

Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) for local demo setup, privacy rules, and required CI checks (`npm run verify`).

To report a security issue privately, see [SECURITY.md](SECURITY.md).

## 📄 License

This project is licensed under the [MIT License](LICENSE).

---

<p align="center">
  Built with ❤️ for the Kingdom.
</p>
