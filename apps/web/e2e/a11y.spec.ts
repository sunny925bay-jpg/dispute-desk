import { expect, test } from '@playwright/test';
import { caseIdFor, expectNoAxeViolations, signIn } from './helpers';

test.describe('accessibility (axe, WCAG 2.1 A + AA + best practices): every page and state, zero violations', () => {
  test('sign-in page, including its error state', async ({ page }) => {
    await page.goto('/login');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expectNoAxeViolations(page, 'login');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('alert')).toBeVisible();
    await expectNoAxeViolations(page, 'login with error');
  });

  test('dispute list (populated and empty states)', async ({ page }) => {
    await signIn(page);
    await expectNoAxeViolations(page, 'dispute list');
    await page.goto('/disputes?q=nothing-matches-this');
    await expect(page.getByText('No disputes match these filters.')).toBeVisible();
    await expectNoAxeViolations(page, 'dispute list, empty');
  });

  test('dispute detail (open case and settled case)', async ({ page }) => {
    await signIn(page);
    await page.goto(`/disputes/${String(await caseIdFor(page, 'a3'))}`);
    await expect(page.getByRole('heading', { level: 2, name: 'Timeline' })).toBeVisible();
    await expectNoAxeViolations(page, 'dispute detail (open)');
    await page.goto(`/disputes/${String(await caseIdFor(page, 'd2'))}`);
    await expect(page.getByText('Lost', { exact: true })).toBeVisible();
    await expectNoAxeViolations(page, 'dispute detail (lost)');
  });

  test('ledger', async ({ page }) => {
    await signIn(page);
    await page.goto('/ledger');
    await expect(page.getByRole('heading', { level: 2, name: /Trial balance/ })).toBeVisible();
    await expectNoAxeViolations(page, 'ledger');
  });

  test('not-found page', async ({ page }) => {
    await signIn(page);
    await page.goto('/no-such-page');
    await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
    await expectNoAxeViolations(page, 'not found');
  });

  test('error state and "waking up" state', async ({ page }) => {
    await signIn(page);
    await page.route('**/api/ledger/trial-balance', (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({
          error: { code: 'internal', message: 'internal server error', requestId: 'r-test' },
        }),
      }),
    );
    await page.goto('/ledger');
    await expect(page.getByRole('alert')).toContainText('internal server error', {
      timeout: 15_000,
    });
    await expectNoAxeViolations(page, 'ledger error state');
    await page.unroute('**/api/ledger/trial-balance');

    await page.route('**/api/disputes**', (route) =>
      route.fulfill({ status: 503, body: 'Service Unavailable' }),
    );
    await page.goto('/disputes');
    await expect(page.getByText('Waking up the server…')).toBeVisible();
    await expectNoAxeViolations(page, 'waking up banner');
  });
});
