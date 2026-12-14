import { expect, test } from '@playwright/test';
import { caseIdFor, signIn } from './helpers';

test('every page works under the production Content-Security-Policy with zero violations', async ({
  page,
}) => {
  const violations: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && /Content Security Policy|Refused to/i.test(m.text()))
      violations.push(m.text());
  });
  const res = await page.goto('/login');
  expect(res?.headers()['content-security-policy']).toContain("default-src 'self'");
  await signIn(page);
  await page.goto(`/disputes/${String(await caseIdFor(page, 'a3'))}`);
  await expect(page.getByRole('heading', { level: 2, name: 'Timeline' })).toBeVisible();
  await page.goto('/ledger');
  await expect(page.getByRole('heading', { level: 2, name: /Trial balance/ })).toBeVisible();
  expect(violations).toEqual([]);
});
