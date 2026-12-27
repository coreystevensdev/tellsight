import Link from 'next/link';
import { TellsightLogo } from '@/components/common/TellsightLogo';
import { LandingProductStory } from './LandingProductStory';

function GridBg() {
  return (
    <div className="absolute inset-0 overflow-hidden" aria-hidden="true">
      <div
        className="absolute inset-0 opacity-[0.25] dark:opacity-[0.08]"
        style={{
          backgroundImage: 'radial-gradient(circle, var(--color-border) 1px, transparent 1px)',
          backgroundSize: '24px 24px',
        }}
      />
      <div
        className="absolute inset-0"
        style={{
          background: 'radial-gradient(ellipse at 70% 20%, transparent 20%, var(--color-background) 70%)',
        }}
      />
    </div>
  );
}

export default function LandingPage() {
  return (
    <div className="min-h-screen bg-background">
      {/* Nav */}
      <nav className="sticky top-0 z-40 border-b border-border/50 bg-background/80 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between px-4 md:px-6">
          <Link href="/" className="flex items-center gap-2 text-lg font-semibold text-foreground">
            <TellsightLogo size={24} />
            Tellsight
          </Link>
          <div className="flex items-center gap-4">
            <Link
              href="/dashboard"
              className="text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              Demo
            </Link>
            <Link
              href="/login"
              className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90"
            >
              Sign in
            </Link>
          </div>
        </div>
      </nav>

      <main id="main-content">
      {/* Hero, oversized headline with live transformation visual */}
      <section className="relative overflow-hidden">
        <GridBg />
        <div className="relative mx-auto max-w-6xl px-4 pt-16 md:px-6 md:pt-28">
          <p className="text-xs font-medium uppercase tracking-[0.15em] text-muted-foreground">
            Live demo &middot; no signup needed
          </p>

          <h1 className="mt-5 max-w-4xl font-serif text-[2.75rem] font-medium leading-[1.05] tracking-[-0.01em] text-foreground md:text-6xl lg:text-7xl">
            Your spreadsheet,
            <br />
            <span className="relative inline-block italic">
              <span className="relative z-10">actually</span>
              <span
                className="absolute inset-x-0 bottom-[0.08em] -z-0 h-[0.3em] bg-primary/20 dark:bg-primary/25"
                aria-hidden="true"
              />
            </span>{' '}
            explained.
          </h1>

          <p className="mt-6 max-w-xl font-serif text-lg leading-relaxed text-muted-foreground md:text-xl">
            Connect QuickBooks directly, or upload a CSV from Square, your bank,
            or anywhere else. Get charts in seconds and an AI summary that reads
            your numbers like a financial analyst.
          </p>

          <div className="mt-9 flex flex-wrap items-center gap-3">
            <Link
              href="/dashboard"
              className="group inline-flex items-center gap-2 rounded-lg bg-foreground px-5 py-3 text-sm font-medium text-background shadow-sm transition-all hover:shadow-md"
            >
              See the demo
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
                className="transition-transform group-hover:translate-x-0.5"
                aria-hidden="true"
              >
                <path d="M5 12h14M13 5l7 7-7 7" />
              </svg>
            </Link>
            <Link
              href="/login"
              className="rounded-lg border border-border px-5 py-3 text-sm font-medium text-foreground transition-colors hover:bg-muted"
            >
              Sign in with Google
            </Link>
          </div>

          {/* Transformation preview, shows what the product actually does */}
          <div className="relative mt-16 pb-20 md:mt-20 md:pb-28">
            <div className="grid gap-6 md:grid-cols-[1fr_auto_1.1fr] md:items-center md:gap-4">
              {/* CSV row */}
              <div className="rounded-lg border border-border/60 bg-card p-4 shadow-sm">
                <div className="flex items-center gap-2 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                    <path d="M14 3v4a1 1 0 001 1h4" />
                    <path d="M17 21H7a2 2 0 01-2-2V5a2 2 0 012-2h7l5 5v11a2 2 0 01-2 2z" />
                  </svg>
                  revenue.csv
                </div>
                <div className="mt-3 space-y-1 font-mono text-xs leading-relaxed text-card-foreground">
                  <div className="text-muted-foreground">date,amount,category</div>
                  <div>2026-03-12,4820.00,Revenue</div>
                  <div>2026-03-12,1247.50,Payroll</div>
                  <div>2026-03-13,890.00,Supplies</div>
                  <div className="text-muted-foreground">… 247 more rows</div>
                </div>
              </div>

              {/* Arrow connector */}
              <div className="flex justify-center" aria-hidden="true">
                <div className="relative flex items-center justify-center">
                  <svg
                    width="44"
                    height="44"
                    viewBox="0 0 44 44"
                    fill="none"
                    className="rotate-90 text-primary md:rotate-0"
                  >
                    <circle cx="22" cy="22" r="21" stroke="currentColor" strokeWidth="1" strokeDasharray="3 4" opacity="0.3" />
                    <path
                      d="M14 22h16M24 16l6 6-6 6"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </div>
              </div>

              {/* AI insight */}
              <div className="relative rounded-lg border border-border/40 bg-ai-surface p-5 shadow-md">
                <div className="text-[10px] font-medium uppercase tracking-wider text-accent-warm">
                  AI analysis
                </div>
                <p className="mt-3 font-serif text-[15px] leading-[1.7] text-card-foreground first-letter:float-left first-letter:mr-1 first-letter:font-serif first-letter:text-[2.6em] first-letter:font-medium first-letter:leading-[0.8] first-letter:text-primary md:text-base">
                  Revenue grew <span className="font-mono font-medium text-foreground">18%</span> in March
                  driven by a surge in catering orders on weekends. Payroll held steady, so{' '}
                  <span className="font-mono font-medium text-foreground">margin expanded to 34%</span>.
                  If you&apos;re planning April hires, the weekend volume is your signal.
                </p>
                <p className="mt-4 text-[11px] text-muted-foreground">
                  Marks in the text open the numbers behind it.
                </p>
              </div>
            </div>
          </div>
        </div>
      </section>

      <LandingProductStory />

      {/* Privacy section */}
      <section className="border-t border-border/40">
        <div className="mx-auto max-w-4xl px-4 py-14 md:px-6 md:py-20">
          <h2 className="font-serif text-2xl font-medium tracking-tight text-foreground md:text-3xl">
            Claude gets the results, not your spreadsheet.
          </h2>
          <p className="mt-4 font-serif text-muted-foreground md:text-lg">
            Whether your data comes from a CSV upload or a QuickBooks sync,
            Tellsight does the math itself: totals, trends, anomalies,
            year-over-year. Claude gets those results and your business
            profile, not the rows.
          </p>
          <p className="mt-3 font-serif text-muted-foreground md:text-lg">
            The results can still include single details: the amount, category
            and month of an unusual payment, the smallest and largest amounts
            in a category, and the name of your biggest customer. Exact dates,
            descriptions and your other customers&apos; names are left out.
          </p>
          <p className="mt-3 font-serif text-muted-foreground md:text-lg">
            The function that builds the AI prompt has a signature that
            won&apos;t accept raw rows. Try to pass them and TypeScript refuses
            to compile.
          </p>

          <details className="mt-6 rounded-lg border border-border/60 bg-card p-4 text-sm">
            <summary className="cursor-pointer select-none font-medium text-foreground">
              For engineers, how it&apos;s enforced
            </summary>
            <div className="mt-3 space-y-2 text-muted-foreground">
              <p>
                The prompt-assembly function in{' '}
                <a
                  href="https://github.com/coreystevensdev/tellsight/blob/main/apps/api/src/services/curation/assembly.ts"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-mono text-xs underline underline-offset-4 hover:text-primary"
                >
                  apps/api/src/services/curation/assembly.ts
                </a>{' '}
                takes <code className="font-mono text-xs">
                  ScoredInsight[]
                </code>
                , not <code className="font-mono text-xs">DataRow[]</code>.
                Trying to pass raw transactions is a TypeScript compile
                error.
              </p>
              <p>
                The pipeline is three layers: compute statistics, score them,
                assemble the prompt. Only the third layer talks to Claude. Its
                input type has no field for a row. It does have fields for an
                amount, a category and a customer name, which is how the
                details above get through.
              </p>
              <p>
                Side benefit of the same boundary: the cost ceiling in{' '}
                <a
                  href="https://github.com/coreystevensdev/tellsight/blob/main/apps/api/src/lib/cost.ts"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-mono text-xs underline underline-offset-4 hover:text-primary"
                >
                  apps/api/src/lib/cost.ts
                </a>{' '}
                catches anomalously expensive AI calls before they pollute the
                rolling-median baseline.
              </p>
              <p>
                The summaries themselves are graded, not just trusted. An
                offline eval harness runs three labeled fixtures (healthy
                growth, cash crunch, seasonal anomaly) through the real
                pipeline and scores faithfulness and completeness. Last
                measured run: 0.943 faithfulness across 87 samples and 1.00
                completeness, graded by a third model so neither candidate
                grades itself. That run used prompt version v2.1; the current
                v2.4 prompt has not been scored this way yet. It once flagged a summary for the banned phrase
                &quot;you need to&quot;, which turned out to be a false positive
                on &quot;what you need to break even&quot;; the fix went into
                the matcher production uses, not a second copy living in the eval.
              </p>
            </div>
          </details>
        </div>
      </section>
      </main>

      {/* Footer */}
      <footer className="border-t border-border/50">
        <div className="mx-auto max-w-6xl px-4 py-5 md:px-6">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <TellsightLogo size={16} />
              Tellsight
            </div>
            <p className="text-xs text-muted-foreground">
              Plain-English analytics for small business
            </p>
          </div>
        </div>
      </footer>
    </div>
  );
}
