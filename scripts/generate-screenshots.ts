/**
 * Retakes the README's picture: the expense chart with the AI analysis under it.
 * The demo's analysis is already saved, so this makes no AI calls.
 *
 * Run: pnpm screenshots
 * Set BASE_URL=http://localhost:3000 to use a local stack instead of the demo.
 */

import { fileURLToPath } from 'node:url';

import { chromium } from '@playwright/test';

const BASE_URL = process.env.BASE_URL ?? 'https://tellsight.coreystevens.dev';
const OUT_PATH = fileURLToPath(new URL('../docs/screenshots/dashboard.png', import.meta.url));

async function main() {
  const browser = await chromium.launch();
  const page = await browser.newPage({
    viewport: { width: 1280, height: 970 },
    deviceScaleFactor: 2,
  });

  await page.goto(`${BASE_URL}/dashboard`, { waitUntil: 'networkidle' });
  // error cards share the region's label but have no heading
  await page
    .getByRole('region', { name: 'AI business summary' })
    .getByRole('heading', { name: 'Analysis' })
    .waitFor();

  // the filter bar sticks to the top of the scroll area, so stop below it
  await page.locator('figure', { hasText: 'Expense Trend' }).evaluate((chart) => {
    chart.style.scrollMarginTop = '75px';
    chart.scrollIntoView();
  });
  await page.waitForTimeout(1200); // chart animation

  await page.screenshot({ path: OUT_PATH });
  await browser.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
