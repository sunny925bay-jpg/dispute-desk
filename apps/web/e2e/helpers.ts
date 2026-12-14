import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';
import { E2E } from '../playwright.config';

export async function signIn(page: Page): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Username').fill(E2E.admin.username);
  await page.getByLabel('Password').fill(E2E.admin.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Disputes' })).toBeVisible();
}

/**
 * Run axe with WCAG 2.0/2.1 A + AA rules plus axe's best-practice rules (landmarks, heading
 * order, one main, ...) and fail on ANY violation, with a readable report.
 */
export async function expectNoAxeViolations(page: Page, context: string): Promise<void> {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'])
    .analyze();
  const summary = results.violations.map(
    (v) =>
      `${v.id} (${v.impact ?? '?'}): ${v.help}\n    ${v.nodes.map((n) => n.target.join(' ')).join('\n    ')}`,
  );
  expect(summary, `axe violations on ${context}`).toEqual([]);
}

export async function caseIdFor(page: Page, key: string): Promise<number> {
  const res = await page.request.get(`/api/disputes?q=dp_seede2e${key}&limit=5`);
  const body = (await res.json()) as { items: { id: number }[] };
  const id = body.items[0]?.id;
  if (id === undefined) throw new Error(`seeded case ${key} not found`);
  return id;
}

/** Name of the focused element, for focus-management assertions. */
export async function focused(page: Page): Promise<string> {
  return page.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return 'BODY';
    return `${el.tagName}:${el.textContent.trim().slice(0, 60)}`;
  });
}
