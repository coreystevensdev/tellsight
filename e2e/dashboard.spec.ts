import { test, expect } from '@playwright/test';

test.describe('Dashboard', () => {
  test('loads with seed data and renders key elements', async ({ page }) => {
    await page.goto('/dashboard');

    // org name heading renders, proves RSC pipeline + API worked
    const heading = page.locator('#dashboard-heading');
    await expect(heading).toBeVisible({ timeout: 15_000 });

    // recharts-surface, not a bare svg. The old selector was
    // 'canvas, svg, [class*="recharts"]', which also matches ChartSkeleton's
    // own <svg> and the header logo, so it passed while every chart 500ed and
    // sat as a skeleton forever. recharts only emits this class once it has
    // actually drawn.
    const charts = page.locator('svg.recharts-surface');
    await expect(charts.first()).toBeVisible({ timeout: 15_000 });
  });

  test('AI summary card renders the seed summary', async ({ page }) => {
    await page.goto('/dashboard');

    // No skip here. The seed stores a summary even when it can't reach Claude,
    // so a missing card means the seed or the page is broken.
    const summaryRegion = page.locator('[aria-label="AI business summary"]');
    await expect(summaryRegion).toBeVisible({ timeout: 15_000 });

    // The seed summary is never truncated, so this only covers the full text.
    // AiSummaryCard.test.tsx covers the free preview.
    const disclaimer = page.getByText(/not financial advice/i);
    await expect(disclaimer).toBeVisible();

    // Subtracting it is what makes the length check mean anything. The
    // disclaimer is 72 characters by itself, so the old
    // `text.length >= 50` over the whole card passed with no summary prose in
    // it at all. Read from the DOM rather than importing the constant, because
    // shared/* does not resolve from the e2e project.
    const text = await summaryRegion.innerText();
    const chrome = ((await disclaimer.innerText()) + 'Analysis').replace(/\s/g, '');
    const prose = text.replace(/\s/g, '');

    expect(prose.length - chrome.length).toBeGreaterThanOrEqual(200);
  });

  // These routes used to need a session the demo doesn't have, so every mark
  // opened a sheet that said "Missing access token".
  test('a signed-out visitor can open the numbers behind the summary', async ({ page }) => {
    await page.goto('/dashboard');

    const summary = page.locator('[aria-label="AI business summary"]');
    await summary.getByRole('button', { name: /^Show how/ }).first().click({ timeout: 15_000 });

    const sheet = page.getByRole('dialog');
    await expect(sheet.locator('dl')).toBeVisible();
    await sheet.getByRole('button', { name: 'View source rows' }).click();

    await expect(sheet.getByText(/^\d+ rows?$/)).toBeVisible();
    await expect(sheet.getByRole('cell', { name: /^\$/ }).first()).toBeVisible();
    await expect(sheet.getByText('Something look wrong?')).toHaveCount(0);
  });
});
