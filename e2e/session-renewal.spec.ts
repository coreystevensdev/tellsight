import { test, expect, type Browser, type Page } from '@playwright/test';
import {
  cleanupFixtureConnection,
  createRefreshToken,
  ensureTestUser,
  FREE_TIER_USER,
  TEST_USER,
} from './helpers/fixtures';

// A refresh token used again after ten seconds reads as theft, which signs every
// device out. Ordinary browsing sends one twice: tabs reopening together, a page
// prefetched and then clicked.

test.afterAll(async () => {
  await cleanupFixtureConnection();
});

async function signedInPage(
  browser: Browser,
  account: typeof TEST_USER | typeof FREE_TIER_USER,
  width = 1280,
): Promise<Page> {
  const { userId, orgId } = await ensureTestUser(account);
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  await context.addCookies([
    {
      name: 'refresh_token',
      value: await createRefreshToken(userId, orgId),
      domain: 'localhost',
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  const page = await context.newPage();
  await page.clock.install();
  return page;
}

// Twenty minutes away drops the 15-minute cookie and lets the router's prefetched
// pages go stale, so the next hover or menu fetches them again.
async function idle(page: Page) {
  await page.context().clearCookies({ name: 'access_token' });
  await page.clock.fastForward('20:00');
}

function prefetchOf(page: Page, pathname: string) {
  return page.waitForResponse(
    (res) =>
      new URL(res.url()).pathname === pathname &&
      Boolean(res.request().headers()['next-router-prefetch']),
  );
}

async function refreshCookie(page: Page) {
  const cookies = await page.context().cookies();
  return cookies.find((cookie) => cookie.name === 'refresh_token')?.value;
}

const accountMenu = (page: Page) => page.getByRole('button', { name: 'Account menu' });

test('tabs reopening together all sign in, and the phone stays signed in', async ({ browser }) => {
  const laptop = await signedInPage(browser, FREE_TIER_USER);
  const phone = await signedInPage(browser, FREE_TIER_USER, 390);
  const tabs = [laptop, await laptop.context().newPage(), await laptop.context().newPage()];

  await Promise.all(tabs.map((tab) => tab.goto('/settings/alerts')));
  for (const tab of tabs) {
    await expect(tab).toHaveURL(/\/settings\/alerts$/);
    await expect(accountMenu(tab)).toBeVisible();
  }

  await phone.goto('/settings/alerts');
  await expect(phone).toHaveURL(/\/settings\/alerts$/);
});

test('opening the menu renews nothing, and the tap that follows does', async ({ browser }) => {
  const page = await signedInPage(browser, FREE_TIER_USER, 390);
  await page.goto('/settings/alerts');
  await idle(page);
  const before = await refreshCookie(page);

  const prefetched = prefetchOf(page, '/settings/datasets');
  await page.getByRole('button', { name: 'Open navigation menu' }).click();
  await prefetched;
  expect(await refreshCookie(page)).toBe(before);

  await page.getByRole('link', { name: 'Datasets', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/datasets$/);
  await expect(accountMenu(page)).toBeVisible();
  expect(await refreshCookie(page)).not.toBe(before);
});

// app/admin/loading.tsx makes the prefetch render the header, and the click keeps it.
test('the admin page keeps a signed-in header after an idle spell', async ({ browser }) => {
  const page = await signedInPage(browser, TEST_USER);
  await page.goto('/settings/alerts');
  await idle(page);

  const link = page.getByRole('link', { name: 'Admin', exact: true });
  const prefetched = prefetchOf(page, '/admin');
  await link.hover();
  await prefetched;
  await link.click();

  await expect(page.getByRole('heading', { name: 'Platform Admin' })).toBeVisible();
  await expect(accountMenu(page)).toBeVisible();
});
