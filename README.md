# The Expertise Wins

> [The Expertise Wins on Telegram](https://t.me/+D_jIXFB807E0NmRk)

The Expertise Wins is a monorepo containing a sports-tip CLI, an Express/Prisma API, and a Next.js frontend. The CLI collects and normalizes FreeTips records into local JSON dumps; `npm run sync` pushes those dumps into PostgreSQL, which is what the web app reads. Channel publication remains manual.

## Project Structure

- `cli/` collects and normalizes FreeTips records, writes local snapshots and dated dumps, formats cards, applies manually pasted settlement markers, and syncs dumps to a database.
- `backend/` contains the Express API, PostgreSQL Prisma schema, and the importer that `npm run sync` uses.
- `frontend/` contains the Next.js public site, blog, account pages, and admin dashboard UI.

## Documentation

All documentation lives in [`docs/`](./docs):

| Document | What it covers |
|---|---|
| [`docs/runbook.md`](./docs/runbook.md) | Docker-first setup, database initialization, syncing, and local CLI operations |
| [`docs/roadmap.md`](./docs/roadmap.md) | Development phases, current status, and open work |
| [`docs/v2-ideation.md`](./docs/v2-ideation.md) | Open, non-committal V2 ideas for discussion |
| [`docs/packages/backend.md`](./docs/packages/backend.md) | Express API, Prisma schema, route map, database setup |
| [`docs/packages/frontend.md`](./docs/packages/frontend.md) | Next.js app, pages, API layer, SEO notes |
| [`docs/packages/cli.md`](./docs/packages/cli.md) | Scraper, normalizer, card formatting, settlement, syncing |

## Quick Start (Docker)

Docker runs the API, frontend, and PostgreSQL. Node.js is only needed on the host if you choose to run the CLI locally.

Install Docker Desktop with Linux container support enabled. From the repository root in PowerShell, set a private random `JWT_SECRET` of at least 32 characters and configure the local admin credentials in the ignored `backend/.env` file, then initialize the database:

```powershell
if (-not (Test-Path backend/.env)) { Copy-Item backend/.env.example backend/.env }
if (-not (Test-Path frontend/.env)) { Copy-Item frontend/.env.example frontend/.env }
docker compose config --quiet
docker compose up -d db
docker compose exec db npm run --prefix backend prisma:generate
docker compose exec db npm run --prefix backend prisma:migrate -- --name init
docker compose exec db npm run --prefix backend seed:check
docker compose exec db npm run sync
docker compose up -d app
```

Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `backend/.env` before syncing. The sync promotes an existing user with that email without changing its password, or creates an active admin if the user does not exist. Passwords are stored as bcrypt hashes.

The first start of `db` takes about a minute: it downloads Node and the Prisma engines into that container once, and keeps them until the container is re-created.

Run the daily CLI commands inside the `db` container, which is the one place where the CLI and the database both exist:

```powershell
docker compose exec db npm run expertise
docker compose exec db npm run settlement
docker compose exec db npm run sync
```

`exec` runs each command in the container Compose already started, so nothing new is created and nothing has to be installed on the host. The repository is bind-mounted, so the JSON dumps these commands write appear in your working copy where you can review them. When Compose first starts `db` with an empty or older `cli_node_modules` volume, the entrypoint installs the CLI dependencies into that volume automatically.

Stop the services while preserving data:

```powershell
docker compose down
```

`docker compose down --volumes` also erases PostgreSQL data and dependency caches. That is destructive and resets the environment.

For local development, the API, frontend, and PostgreSQL use host ports `3201`, `3200`, and `5441`. Frontend settings live in `frontend/.env`; API/database and admin settings live in `backend/.env`. Inside the containers, the API listens on `3201`, the frontend on `3001`, and PostgreSQL on `5432`. Dependency and database data live in Docker volumes, so `docker compose down` keeps them. These ports and development servers are not a production deployment; keep the database private and configure production access controls before publishing the site.

## Daily Workflow

```powershell
# Morning: scrape and print cards, then sync the reviewed dumps into the database
docker compose exec db npm run expertise
docker compose exec db npm run sync

# Later: paste yesterday's results into cli/settlement/settlement-template.txt
docker compose exec db npm run settlement
docker compose exec db npm run sync
```

Every command runs inside the already-running `db` container, so none of them creates a container or needs Node on the host. `sync:prod` is the exception: it must run on the host (`npm run sync:prod`) because the container exports a local `DATABASE_URL` that would override `.env.production`.

## Default Ports

| Service | Host URL | Inside the containers |
|---|---|---|
| Backend API | `http://localhost:3201` | `localhost:3201` (`app`), reachable from `db` at `localhost:5432` for Postgres |
| Frontend | `http://localhost:3200` | `localhost:3001` (`app`) |
| PostgreSQL | `localhost:5441` (loopback only) | `localhost:5432` inside `db` |

`docker compose exec db npm run sync` pushes the dumps into the Compose database. `npm run sync:prod` is a separate, explicit production operation that uses `.env.production` and runs on the host.

## API Areas

| Area | Current purpose |
|---|---|
| Authentication | Registration, login, profiles, password changes, and avatar upload. Emails are trimmed and lowercased for both registration and login; usernames may contain letters, numbers, dots, hyphens, and underscores (3–30 characters), and passwords require at least 8 characters. |
| Tips | Public Free tips, entitlement-gated current VIP/MaxBet feeds, a public historical archive across tiers, and admin curation under `/api/admin/tips`. Routine daily production and settlement use CLI dump → review → sync. |
| Statistics | Win rate, ROI, odds, sport/market/competition breakdowns, time-filtered analytics, and admin-only application usage |
| Products and access | Product tiers plus access tokens, which are **always issued by an admin to a registered user** |
| Administration | User, access-token, and product management; admin routes and mutation services enforce an active `ADMIN` role. Admins can change a user's role, suspend or reactivate an account, or permanently delete it. Daily tip production/settlement remains CLI dump → review → sync. |

Subscription-style access is represented by access tokens; the Prisma schema has no separate `Subscription` model.

### Access tokens

Tokens are issued **only by an admin** and **only for a specific registered, active user**:

- Creating or bulk-creating a token requires a product and an assigned user; the API rejects a missing, unknown, or suspended user.
- A token can only be redeemed by the account it was issued to, while signed in. Anonymous redemption is no longer supported.
- A token's owner cannot be changed after creation, so access cannot be transferred.
- Revoke disables a token while retaining its record; `DELETE /api/admin/subscription-tokens/:id` permanently deletes it.
- Run backend service-logic checks with `docker compose exec db npm run --prefix backend test`; they use mocked persistence and do not require PostgreSQL.

### User accounts

Admins manage accounts from `/admin/users`:

- **Role** changes take effect on the account's next request; the API re-reads the user on every JWT-authenticated call.
- **Suspend / Activate** toggles the account between `SUSPENDED` and `ACTIVE` and is reversible.
- **Delete** (`DELETE /api/admin/users/:id`) permanently removes the account. Its access tokens are unassigned, and its usage events and tip authorship references are cleared, inside a single transaction so the delete cannot fail on a foreign-key constraint; those records are retained. An admin cannot delete their own account, and the last active admin cannot be deleted, demoted, or suspended.

## V1 Status

V1 feature work is complete. The codebase includes the daily scrape → review → sync workflow; public Free tips; access-controlled VIP and MaxBet feeds; archives and transparent performance statistics; accounts, admin curation, access-token redemption, and a content/blog area. The API, frontend, and PostgreSQL run through Docker Compose.

The project is **under active testing and validation** across all core functionality: authentication and account flows, tip publication and settlement, access-token redemption, admin curation, archive and stats accuracy, and frontend-to-API acceptance. Backend service tests, CLI scraper/contract/settlement tests, and the frontend lint and optimized production build all pass; the only outstanding warning is the existing profile-page `<img>` optimization notice.

Production deployment, origin isolation, backup/restore, and final real-user acceptance remain the final launch steps. This is a step closer to live.

### Current verification

- All routes, the frontend-to-API contract, and access-control logic are reviewed and consistent.
- The frontend API layer (auth, tips, stats, subscriptions, products, admin) matches the backend route map — all endpoints align.
- Docker Compose reports the application container running and PostgreSQL healthy.
- Backend service tests, CLI scraper/contract/settlement tests pass; frontend lint and the optimized production build pass with one existing `img` optimization warning in the profile page.
- SEO uses `NEXT_PUBLIC_SITE_URL` for canonical URLs, social metadata, sitemap, and robots.
- Admins can settle a single tip and assign an outcome to every selection in that tip in one save.

These checks verify code-level tests and a local build only; they do not exercise a production database, browser account flows, edge configuration, origin firewall, or database recovery. Public historical archive and tier performance routes remain available to website visitors. Deployment bot controls are intended to deter automated extraction without introducing a content paywall.

| Area | Implemented in V1 | Still needs work or validation |
|---|---|---|
| CLI | Scrape/normalize/export, sport-aware channel formatting, local JSON dumps, manual settlement, and repeatable database sync. | Telegram publishing and live-score settlement are not automated. Review scrape and settlement output before sync. |
| Backend | Express/Prisma REST API, accounts, token-based product access, tip administration, archives, statistics, and usage tracking. | Developer API services are a V2 idea. Finish real-user/database-backed acceptance and reconcile data before launch. |
| Frontend | Next.js public pages, account/profile pages, transparent archives and stats, product access, editorial content, and admin pages. | UI-to-API acceptance is still required across the full set of customer and admin workflows. |
| Operations | Docker Compose for API, frontend, and PostgreSQL; separate `backend/.env` and `frontend/.env`; standard host/container ports. | Production deployment, security review, backups/restores, monitoring, and release acceptance remain open. |

The current release scope and remaining acceptance work are in [`docs/roadmap.md`](./docs/roadmap.md). [`docs/v2-ideation.md`](./docs/v2-ideation.md) is a separate, open proposal for possible future enhancements; it is not a V1 commitment.

### Operational Notes

- **Settlement flows to the database.** `docker compose exec db npm run settlement` records results in the dump (defaulting to yesterday's file, or an explicit `--date`); `docker compose exec db npm run sync` publishes them, so win rate and ROI update automatically. Review the generated settlement before syncing.
- **Settlement defaults are channel-aware.** An unmarked free-channel pick settles as a **loss**; an unmarked paid-group (VIP/MaxBet) pick settles as a **win**. Explicit `✅✅` / `❎❎` markers always override the default, a `Refunded ♻️♻️` card settles as **void**, and a `Plays today...♻️♻️` card settles as a **win** for the day it was published while being flagged **carried forward** for the next day's settlement (`npm run --prefix cli settlement next`).
- **Live tips are day-scoped.** Daily tips are intended to show the current Nairobi day across tiers; historical tips belong in the archive. Admin tip management defaults to today and provides today/yesterday filters for daily review and settlement.
- **Admins see every tier.** The tips page loads Free, VIP, and MaxBet for an admin account; the public tips list intentionally exposes only the public (Free) product.
- **Single-tip settlement supports every selection.** From Admin → Tips, choose Settle, set the overall outcome, then set each selection's outcome (or apply the overall outcome to all) and save once.
- **Syncing is safe and idempotent.** The Docker sync command validates every dump before writing, masks the database password in its output, and refuses to run against a half-configured environment. Running it repeatedly never duplicates tips or discards settled results.
- **Regenerate the Prisma client** after any `schema.prisma` change (`docker compose exec db npm run --prefix backend prisma:generate`). A stale client silently omits newly added models and causes runtime failures in code that references them.

## License

MIT License.