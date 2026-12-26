import { test, expect } from '@playwright/test';

// Use the local SvelteKit demo so browser history and the root layout are real.
const reports = 'http://127.0.0.1:5196/reports';
const today = new Date('2026-10-15T12:00:00Z');

test('a shared report keeps its month through export and Back/Forward', async ({ page, context }) => {
  await page.clock.setFixedTime(today);
  await page.goto(reports + '?tag=one&tag=two#summary');
  await page.getByRole('button', { name: /This Month/ }).first().click();
  await page.getByRole('button', { name: 'Sep', exact: true }).click();
  await expect(page).toHaveURL(url => url.searchParams.get('month') === '8');
  const link = new URL(page.url());
  expect(link.searchParams.getAll('tag')).toEqual(['one', 'two']);
  expect(link.hash).toBe('#summary');

  await page.evaluate(() => localStorage.setItem('filterState', JSON.stringify({
    type: 'specificMonth', year: 2026, month: 7
  })));
  const recipient = await context.newPage();
  await recipient.goto(link.href);
  const september = recipient.getByRole('button', { name: 'September 2026', exact: true }).first();
  await expect(september).toBeVisible();
  const download = recipient.waitForEvent('download');
  await recipient.getByRole('button', { name: 'Download monthly summary CSV' }).click();
  expect((await download).suggestedFilename()).toBe('monthly-summary-2026-09-01-to-2026-09-30.csv');

  await recipient.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Dashboard' }).click();
  await expect(recipient).toHaveURL(url => url.pathname === '/' && url.searchParams.get('month') === '8');
  await september.click();
  await recipient.getByRole('button', { name: 'Jan', exact: true }).click();
  await expect(recipient).toHaveURL(url => url.searchParams.get('month') === '0');
  await recipient.goBack();
  await expect(recipient).toHaveURL(link.href);
  await expect(september).toBeVisible();
  await recipient.goForward();
  await expect(recipient.getByRole('button', { name: 'January 2026', exact: true }).first()).toBeVisible();
});

test('an incomplete legacy month needs an explicit choice before export', async ({ page }) => {
  await page.clock.setFixedTime(today);
  await page.goto(reports + '?filterType=specificMonth&year=2026');
  await expect(page.getByRole('alert')).toContainText('incomplete or invalid date range');
  await expect(page.getByRole('button', { name: 'Download monthly summary CSV' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Open this month' }).click();
  await expect(page).toHaveURL(reports + '?filterType=thisMonth');
  await expect(page.getByRole('button', { name: /This Month \(October 2026\)/ }).first()).toBeVisible();
});

test.describe('custom report links west of UTC', () => {
  test.use({ timezoneId: 'America/Los_Angeles' });

  test('September calendar dates survive opening and downloading the report', async ({ page }) => {
    await page.clock.setFixedTime(today);
    await page.goto(reports + '?filterType=customRange&customStart=2026-09-01&customEnd=2026-09-30');
    const range = page.getByRole('button', { name: 'Sep 1 - Sep 30, 2026', exact: true }).first();
    await range.click();
    await page.getByRole('button', { name: /Custom Date Range/ }).click();
    await page.getByRole('button', { name: 'Apply Range' }).click();
    await expect(range).toBeVisible();
    await expect(page).toHaveURL(/customStart=2026-09-01&customEnd=2026-09-30/);
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download monthly summary CSV' }).click();
    expect((await download).suggestedFilename()).toBe('monthly-summary-2026-09-01-to-2026-09-30.csv');
  });
});
