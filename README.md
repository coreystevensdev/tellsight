# Tellsight

[![CI](https://github.com/coreystevensdev/tellsight/actions/workflows/ci.yml/badge.svg)](https://github.com/coreystevensdev/tellsight/actions/workflows/ci.yml)
<img src="https://img.shields.io/badge/tests-6%2C369-brightgreen" alt="6,369 tests">

Tellsight shows a small business where its money goes, then explains what changed in plain English.

**[Try the live demo](https://tellsight.coreystevens.dev)** with sample data. No account needed.

Built with TypeScript, Next.js, Express, PostgreSQL and Claude.

![Tellsight's dashboard for a sample cafe. A chart of monthly expenses sits above a written analysis that points out unusually strong December sales and a jump in October payroll.](docs/screenshots/dashboard.png)

> [!NOTE]
> The cafe in the demo is made up. Free accounts see only the start of each analysis. Payments run in test mode, so no card is ever charged.

## Problem

A report can tell an owner that sales are up 8% and profit margin is down 3%. It won't say which one deserves attention this month. Many small businesses have no finance person to ask.

## Solution

Upload a spreadsheet saved as CSV, or connect QuickBooks, Xero, Shopify or Square. Ordinary code does the math first: totals, trends, unusual amounts and changes from last year. Claude then explains the results that matter most. Once you sign in, small marks in the text open the numbers and records behind a statement.

Claude gets those results and your business profile, not your full records. They can still include single unusual amounts and the name of your biggest customer.

## Evaluation

AI models graded summaries written about three made-up businesses.

| Measure | Result | What it tells you |
| --- | --- | --- |
| Faithfulness | 0.943 | About 94 of every 100 statements were backed by the data |
| Completeness | 1.00 | Every result that had to be covered was covered |
| Useful insight | 148 of 155 | The other seven had no point that was both useful and not obvious |

A different model graded the first two. The third adds up four earlier batches, mostly about one business, where the writer graded itself. All three are from older versions of the prompt, and the live one hasn't been scored.

An early faithfulness score of 0.99 didn't hold up. The [evaluation history](docs/eval-history.md) shows why.

## Architecture

```mermaid
---
config:
  flowchart:
    wrappingWidth: 280
---
flowchart TB
    D["CSV file or connected account"] --> M["Calculate totals, trends and outliers"]
    M --> R["Rank what matters most"]
    R --> C["Claude explains the results"]
    C --> K["Check its figures and wording"]
    C --> P["Dashboard or weekly email"]
```

The dashboard shows Claude's words as they are written, so the checks come after. The weekly email skips them.

## Tech stack

| Layer | Technology | Why |
| --- | --- | --- |
| Website and API | Next.js and Express | Next.js passes requests on to the API. Only the return from connecting an account skips it |
| Database | PostgreSQL | Row rules keep each business's dashboard data apart, even if a query forgets to. AI and background jobs skip them |
| Background jobs | BullMQ and Redis | Each step of the weekly email has its own queue, because workers sharing one can lose each other's jobs |
| AI | Claude, called directly | It began as one kind of request, so [a framework cost more than it saved](docs/adr/0001-anthropic-sdk-over-langchain.md) |
| Hosting | AWS, Docker and Terraform | The servers are described in files that can be reviewed |

## Getting started

```bash
git clone https://github.com/coreystevensdev/tellsight.git
cd tellsight
cp .env.example .env
docker compose up   # then open http://localhost:3000
```

It starts with the sample cafe, so you can look around without an API key. Without one, the analysis is fixed text that doesn't match the charts.

## Testing

The tests run in CI, some in real browsers and some against a real database. CI also fails if the count on the badge or certain numbers in the docs go stale.

AI tools helped with development. The [engineering notes](docs/readme-engineering-notes.md#how-this-was-built) list mistakes that testing caught.

## Known limitations

- It has only run on made-up data and test accounts, never a real business's books.
- Shopify and Square report sales but not costs, so cash flow from them alone looks better than it is.
- The figure check misses many wrong dollar amounts. Text that does fail it stays on screen with a warning.
- The site runs on one server. If that goes down, so does Tellsight.

[The full list](docs/readme-engineering-notes.md#known-limitations) has the rest, with measurements.

## Documentation

- [Engineering notes](docs/readme-engineering-notes.md): design, evaluation, local commands and limitations
- [API examples](docs/api.md) and [decision records](docs/adr/)
- [Infrastructure guide](infra/README.md)
- [InvoiceFlow](https://github.com/coreystevensdev/invoiceflow), a related project that turns invoices into a CSV

## License

[MIT](LICENSE)
