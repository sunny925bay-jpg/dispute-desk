import { expect, test, type Page } from '@playwright/test';
import { E2E } from '../playwright.config';

async function focusedOutline(page: Page): Promise<string> {
  return page.evaluate(() => {
    const el = document.activeElement;
    if (!el) return 'none';
    const s = getComputedStyle(el);
    return `${s.outlineStyle} ${s.outlineWidth}`;
  });
}

test('keyboard only: skip link, sign in, open a case, act, with a visible focus ring throughout', async ({
  page,
}) => {
  await page.goto('/login');
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Username')).toBeFocused();
  expect(await focusedOutline(page)).toMatch(/^solid 3px$/);
  await page.keyboard.type(E2E.admin.username);
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Password')).toBeFocused();
  await page.keyboard.type(E2E.admin.password);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { level: 1, name: 'Disputes' })).toBeVisible();

  // First Tab on a page reaches the skip link, which moves focus to <main>.
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to main content' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('main')).toBeFocused();

  // Tab to the first case link and open it with Enter.
  const firstCase = page.getByRole('link', { name: /^Case #\d+/ }).first();
  for (let i = 0; i < 40; i++) {
    if (await firstCase.evaluate((el) => el === document.activeElement)) break;
    await page.keyboard.press('Tab');
  }
  await expect(firstCase).toBeFocused();
  expect(await focusedOutline(page)).toMatch(/^solid 3px$/);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { level: 1, name: /^Case #\d+$/ })).toBeVisible();

  // Every focusable control is reachable and shows a focus ring.
  const note = page.getByLabel('Note');
  for (let i = 0; i < 40; i++) {
    if (await note.evaluate((el) => el === document.activeElement)) break;
    await page.keyboard.press('Tab');
    expect(await focusedOutline(page)).toMatch(/^solid 3px$/);
  }
  await expect(note).toBeFocused();
  await page.keyboard.type('Added with the keyboard only');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Add note' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('status').filter({ hasText: 'Note added.' })).toBeVisible();
  await expect(page.getByText('Added with the keyboard only')).toBeVisible();
});
