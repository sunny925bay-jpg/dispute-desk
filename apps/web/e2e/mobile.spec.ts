import { expect, test } from '@playwright/test';
import { caseIdFor, signIn } from './helpers';

const noHorizontalScroll = () => document.documentElement.scrollWidth <= window.innerWidth + 1;

test('mobile: list, detail and ledger fit the screen width', async ({ page }) => {
  await signIn(page);
  expect(await page.evaluate(noHorizontalScroll)).toBe(true);
  // Rows become labelled cards on small screens.
  await expect(page.getByRole('row').nth(1)).toBeVisible();
  await page.goto(`/disputes/${String(await caseIdFor(page, 'a3'))}`);
  await expect(page.getByRole('heading', { level: 2, name: 'Actions' })).toBeVisible();
  expect(await page.evaluate(noHorizontalScroll)).toBe(true);
  await page.goto('/ledger');
  await expect(page.getByRole('heading', { level: 2, name: /Trial balance/ })).toBeVisible();
  expect(await page.evaluate(noHorizontalScroll)).toBe(true);
});
