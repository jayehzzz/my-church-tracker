import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
test('a first recorded visit at a special service counts in Follow-up, the overview and the monthly CSV', async ({ page }) => {
  await page.goto('/tests/browser/task04/?fixture=first-timers');
  await page.getByRole('button', { name: 'Record Sunday service', exact: true }).click();
  const service = page.getByRole('dialog', { name: 'Record service', exact: true });
  await service.getByLabel('Service Type', { exact: true }).selectOption('special_service');
  await service.getByLabel('Service Date').fill('2026-09-16');
  await service.getByRole('button', { name: /2 Attendance/ }).click();
  await service.getByRole('button', { name: 'Everyone', exact: true }).click();
  await service.getByRole('button', { name: 'Browser Guest Non-member profile', exact: true }).click();
  await service.getByRole('button', { name: 'Review service', exact: true }).click();
  await service.getByRole('button', { name: 'Record service', exact: true }).click();
  await expect(service).not.toBeVisible();
  await expect(page.getByRole('status', { name: 'Overview First timers' })).toHaveText('First timers: 1');
  const followUp = page.getByRole('region', { name: 'First visits and salvation overview' });
  await expect(followUp.getByRole('button', { name: 'Browser Guest', exact: true })).toBeVisible();
  await expect(followUp.getByText('First recorded visit', { exact: true })).toBeVisible();
  await followUp.getByLabel('Service type').selectOption('special');
  await expect(followUp.getByRole('status')).toContainText('1 person recorded as a first timer');
  await followUp.getByText('Visit details', { exact: true }).click();
  await expect(followUp.getByText(/special service\s*·\s*16 Sept 2026/)).toBeVisible();

  const filePromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download monthly summary CSV' }).click();
  const file = await filePromise;
  expect(file.suggestedFilename()).toBe('monthly-summary-2026-08-01-to-2026-09-30.csv');
  expect(await readFile(await file.path(), 'utf8')).toBe([
    'Start,End,Service scope,Attendance visits,Distinct first timers',
    '2026-08-01,2026-08-31,All service types,4,0',
    '2026-09-01,2026-09-30,All service types,1,1',
  ].join('\n'));
});
