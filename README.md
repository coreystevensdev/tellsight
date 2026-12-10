<p align="center">
  <img src="docs/screenshots/banner.png" alt="Tellsight" width="100%">
</p>

<p align="center">
  <a href="https://tellsight.coreystevens.dev"><img src="https://img.shields.io/badge/demo-live-2DD4BF.svg" alt="Live demo"></a>
  <a href="https://github.com/coreystevensdev/tellsight/actions/workflows/ci.yml"><img src="https://github.com/coreystevensdev/tellsight/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/badge/tests-6%2C360-brightgreen.svg" alt="6,360 tests">
  <img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License">
  <img src="https://img.shields.io/badge/Next.js-16-black.svg" alt="Next.js 16">
  <img src="https://img.shields.io/badge/TypeScript-6.0-3178c6.svg" alt="TypeScript">
</p>

## Overview

Tellsight is a financial analytics dashboard for small businesses. It connects accounting and commerce platforms or accepts CSV uploads, computes financial statistics and uses Claude to explain trends and anomalies. Pro users receive weekly email digests.

[Live demo](https://tellsight.coreystevens.dev) opens with synthetic business data and a cached summary. No account is required. Billing uses Stripe test mode.

## Features

- CSV import and connectors for QuickBooks, Xero, Shopify, Square and bank feeds (bank feed credentials are not configured in the public deployment).
- Revenue and expense charts, streaming AI summaries and shareable insights.
- PostgreSQL row-level security for organization isolation.
- Weekly email digests with prior-week context.
- Claim citations that expose the underlying computed statistics and source rows.
- Agent-tier Q&A and structured findings with human approval for selected actions.

<img src="docs/screenshots/feature-charts.png" alt="Revenue and expense dashboard" width="100%">

<img src="docs/screenshots/feature-ai.png" alt="Streaming AI summary" width="100%">

[Dark mode screenshot](docs/screenshots/feature-charts-dark.png)

## Architecture

```mermaid
flowchart LR
    Browser --> NextJS["Next.js BFF<br/>(proxy.ts)"]
    NextJS --> Express["Express 5 API"]
    Express --> PG[(PostgreSQL 18)]
    Express --> Redis[(Redis 7)]
    Express --> Claude["Claude API"]

    subgraph Curation["Curation Pipeline"]
        direction TB
        Comp["Computation<br/>raw → stats"] --> Score["Scoring<br/>rank by relevance"]
        Score --> Assembly["Assembly<br/>stats → prompt"]
    end

    Express --> Curation
    Curation --> Claude

    Claude -- "SSE stream" --> Browser
```

The Next.js backend-for-frontend proxies requests to Express. The curation pipeline computes and ranks statistics before assembling prompts. Prompt assembly accepts computed statistics, not raw transaction rows.

The Claude SDK integration includes retries, a circuit breaker, cost controls and prompt caching. The weekly digest uses four BullMQ queues with independent concurrency, deterministic job IDs and retry budgets. PostgreSQL stores cached summaries; Redis supports queues, rate limits and shared worker state.

See [engineering notes](docs/readme-engineering-notes.md) and [ADR 0001](docs/adr/0001-anthropic-sdk-over-langchain.md) for design details.

## Technology stack

| Layer | Tools |
| --- | --- |
| Frontend | Next.js 16, React 19.2, Tailwind CSS 4 |
| Backend | Express 5, Node.js 22, TypeScript |
| Data | PostgreSQL 18, Drizzle ORM, Redis 7, BullMQ |
| AI | Anthropic SDK, SSE |
| Authentication | JWT refresh rotation, Google OAuth, scrypt |
| Testing | Vitest, Playwright, k6 |
| Infrastructure | AWS EC2, RDS, Docker Compose, Terraform, GitHub Actions |

## Getting started

### Prerequisites

- [Docker](https://docs.docker.com/get-docker/) and Docker Compose

### Quick start

```bash
# 1. Clone the repo
git clone https://github.com/coreystevensdev/tellsight.git
cd tellsight

# 2. Create your env file
cp .env.example .env
# Edit .env, most defaults work for local dev
# CLAUDE_API_KEY is optional: seed data includes a pre-generated AI summary

# 3. Start the full stack
docker compose up
```

The app starts at [http://localhost:3000](http://localhost:3000) with seed data pre-loaded. The dashboard shows charts and an AI summary immediately, no account needed.

Observability stack starts alongside the app:
- Prometheus scrapes the API at `:9090`
- Grafana dashboard (HTTP latency percentiles, AI token rate, SSE streams) at `:3002` (login: admin/admin)

### Local development

```bash
pnpm install
pnpm dev          # Start all services via Turborepo
pnpm lint         # Lint all packages
pnpm type-check   # TypeScript check
pnpm test         # Run all tests
pnpm screenshots  # Regenerate README assets via Playwright
```

### Reset local data

Run `bash scripts/reset-local.sh` to rebuild and reseed local data. This deletes local PostgreSQL and Redis volumes after confirmation.

For direct API requests, see [API examples](docs/api.md). Express routes have no /api prefix and authentication uses HTTP-only cookies.

## Project structure

```
apps/web/          Next.js 16 frontend (port 3000)
apps/api/          Express 5 API (port 3001)
packages/shared/   Shared schemas, types, constants
scripts/           CI tools (seed validation, screenshot generation, AI summary eval harness)
e2e/               Playwright E2E tests
```

## Testing and evaluation

The repository reports 6,360 test executions, including mobile browser tests run on both Chromium and WebKit. CI checks migrations, dependency advisories, secrets, log redaction and test-count consistency.

| Evaluation | Reported result |
| --- | --- |
| Summary faithfulness | 0.943 across 87 samples |
| Summary completeness | 1.00 |
| Q&A accuracy | 1.00 across 8 fixtures |
| Proposal routing precision | 0.80 (4 of 5 approval fixtures) |

Run `pnpm test:eval` for eval script tests, `pnpm eval` for the offline summary evaluation, `pnpm eval:qa` for Q&A and `pnpm eval:proposals` for proposal routing. The proposal precision track is CI-gated; the full summary and Q&A evaluations run offline. See [evaluation history](docs/eval-history.md) for model versions, methodology and corrections.

AI-assisted development was used. Automated tests, fixture-based evaluation and output validation help identify implementation and model errors. The detailed notes describe validation failures and subsequent fixes.

## Known limitations

- Revenue-only connectors cannot calculate reliable operating margin or cash flow. Margin and break-even are suppressed, but the cash-flow figure can still be misleading.
- Streaming summaries can reach the browser before validation completes. Numeric checks are approximate and do not guarantee factual accuracy; digest and alert emails use separate calls.
- The public deployment uses one EC2 instance and single-AZ RDS, with one-day automated backup retention and daily snapshots retained for 30 days.
- The bank connector requires credentials not configured in the public deployment.
- The deployed prompt missed the non-obvious actionable insight criterion in 7 of 155 generations (4.5%, 95% CI 2.2–9.0%).

See [full engineering notes and limitations](docs/readme-engineering-notes.md#known-limitations) for the remaining limitations, measurements and trade-offs.

## Documentation

- [Engineering notes and limitations](docs/readme-engineering-notes.md)
- [Evaluation history](docs/eval-history.md)
- [API examples](docs/api.md)
- [Infrastructure runbook](infra/README.md)

## Related project

[InvoiceFlow](https://github.com/coreystevensdev/invoiceflow) extracts structured data from PDF invoices. [Live demo](https://invoiceflow-cs.vercel.app).

## License

MIT. See [LICENSE](LICENSE).
