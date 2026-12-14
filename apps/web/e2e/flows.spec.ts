import { expect, test } from '@playwright/test';
import { caseIdFor, focused, signIn } from './helpers';

test.describe('agent flows', () => {
  test('unauthenticated visitors are sent to sign in, and a wrong password is explained', async ({
    page,
  }) => {
    await page.goto('/disputes');
    await expect(page).toHaveURL(/\/login$/);
    await page.getByLabel('Username').fill('admin');
    await page.getByLabel('Password').fill('definitely wrong');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('alert')).toHaveText('Wrong username or password.');
  });

  test('sign in, see the list with deadline urgency, filter and search', async ({ page }) => {
    await signIn(page);
    const table = page.getByRole('table');
    await expect(table.getByRole('row')).toHaveCount(13); // header + 12 seeded cases
    await expect(
      table.getByText(/Due in 2 hours \d+ minutes|Due in 3 hours/).first(),
    ).toBeVisible();

    // The checkbox is controlled by the URL, which updates asynchronously: click, then wait.
    await page.getByRole('checkbox', { name: 'Won' }).click();
    await expect(page.getByRole('checkbox', { name: 'Won' })).toBeChecked();
    await expect(page).toHaveURL(/status=won/);
    await expect(table.getByRole('row')).toHaveCount(2);
    await expect(table.getByText('Won', { exact: true })).toBeVisible();

    await page.getByRole('checkbox', { name: 'Won' }).click();
    await expect(page.getByRole('checkbox', { name: 'Won' })).not.toBeChecked();
    await page.getByRole('searchbox', { name: 'Search' }).fill('subscription');
    await page.getByRole('button', { name: 'Search' }).click();
    await expect(table.getByRole('row')).toHaveCount(2);

    await page.getByRole('searchbox', { name: 'Search' }).fill('no-such-dispute');
    await page.getByRole('button', { name: 'Search' }).click();
    await expect(page.getByText('No disputes match these filters.')).toBeVisible();
  });

  test('open a case and mark evidence submitted; the action then becomes unavailable', async ({
    page,
  }) => {
    await signIn(page);
    const id = await caseIdFor(page, 'e1');
    await page.getByRole('link', { name: new RegExp(`^Case #${String(id)}\\b`) }).click();
    await expect(
      page.getByRole('heading', { level: 1, name: `Case #${String(id)}` }),
    ).toBeVisible();
    await expect(page.getByText('Evidence due', { exact: true })).toBeVisible();
    const submit = page.getByRole('button', { name: 'Mark evidence submitted' });
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect(
      page.getByRole('status').filter({ hasText: 'Evidence marked as submitted.' }),
    ).toBeVisible();
    await expect(page.getByText('Submitted', { exact: true })).toBeVisible();
    await expect(submit).toBeDisabled();
    // The button used is now disabled; focus moved to the result, not to <body>.
    expect(await focused(page)).toBe('P:Evidence marked as submitted.');
    const timeline = page.getByRole('region', { name: 'Timeline' });
    await expect(timeline.getByText('Status changed to Submitted')).toBeVisible();
    await expect(
      page.getByRole('region', { name: 'Ledger entries' }).getByText('evidence submitted'),
    ).toBeVisible();
  });

  test('issue a partial refund; over-refunding is refused with a clear message', async ({
    page,
  }) => {
    await signIn(page);
    const id = await caseIdFor(page, 'a2'); // 45.50 USD, evidence due
    await page.goto(`/disputes/${String(id)}`);
    await page.getByLabel('Amount (USD)').fill('50.00');
    await page.getByLabel('Reason').fill('goodwill');
    await page.getByRole('button', { name: 'Issue refund' }).click();
    await expect(page.getByRole('alert')).toHaveText('At most $45.50 can still be refunded.');
    // The error belongs to the amount field and focus is moved there.
    await expect(page.getByLabel('Amount (USD)')).toBeFocused();
    await expect(page.getByLabel('Amount (USD)')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByLabel('Reason')).not.toHaveAttribute('aria-invalid', 'true');

    // A European decimal comma is refused, never read as a 10x/100x amount (review finding 5.1).
    await page.getByLabel('Amount (USD)').fill('2,0');
    await page.getByRole('button', { name: 'Issue refund' }).click();
    await expect(page.getByRole('alert')).toContainText('using a dot for decimals');

    await page.getByLabel('Amount (USD)').fill('10.25');
    await page.getByRole('button', { name: 'Issue refund' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Refunded $10.25.' })).toBeVisible();
    await expect(
      page.getByText('Up to $35.25 can still be refunded (already refunded: $10.25).'),
    ).toBeVisible();
    await expect(
      page.getByRole('region', { name: 'Timeline' }).getByText('Refund issued'),
    ).toBeVisible();
  });

  test('a stale page gets a clear conflict message and then shows the latest version', async ({
    page,
  }) => {
    await signIn(page);
    const id = await caseIdFor(page, 'a4');
    await page.goto(`/disputes/${String(id)}`);
    await expect(page.getByRole('button', { name: 'Mark evidence submitted' })).toBeEnabled();
    // Someone else changes the case behind this page's back (a refund bumps the version).
    const session = await page.request.get('/api/auth/session');
    const { csrfToken } = (await session.json()) as { csrfToken: string };
    const detail = (await (await page.request.get(`/api/disputes/${String(id)}`)).json()) as {
      dispute: { version: number };
    };
    const other = await page.request.post(`/api/disputes/${String(id)}/refunds`, {
      headers: { 'x-csrf-token': csrfToken },
      data: { expectedVersion: detail.dispute.version, amountCents: 100, note: 'by another agent' },
    });
    expect(other.status()).toBe(201);
    await page.getByRole('button', { name: 'Mark evidence submitted' }).click();
    await expect(page.getByRole('alert')).toContainText('was changed by someone else');
    await expect(page.getByText('already refunded: €1.00')).toBeVisible(); // latest version now shown
  });

  test('the ledger page shows a balanced trial balance prominently', async ({ page }) => {
    await signIn(page);
    await page.getByRole('link', { name: 'Ledger' }).click();
    await expect(
      page.getByRole('heading', { level: 2, name: 'Trial balance: balanced' }),
    ).toBeVisible();
    for (const cur of ['USD', 'EUR', 'JPY']) {
      await expect(page.getByRole('table', { name: `Trial balance in ${cur}` })).toBeVisible();
    }
  });

  test('pagination walks every page once, and focus stays on the page indicator', async ({
    page,
  }) => {
    await signIn(page);
    await page.goto('/disputes?limit=5');
    const rows = page.getByRole('table').getByRole('row');
    const seen = new Set<string>();
    const collect = async () => {
      for (const link of await page.getByRole('link', { name: /^Case #\d+/ }).all()) {
        seen.add((await link.textContent()) ?? '');
      }
    };
    await expect(rows).toHaveCount(6); // header + 5
    await collect();
    const next = page.getByRole('button', { name: 'Next page' });
    await next.click();
    await expect(page.getByText('Page 2', { exact: true })).toBeFocused();
    await collect();
    await next.click();
    await expect(page.getByText('Page 3', { exact: true })).toBeFocused(); // the last page: Next is now disabled...
    await expect(next).toBeDisabled();
    await collect();
    expect(seen.size).toBe(12); // ...every seeded case seen exactly once across the pages
    await page.getByRole('button', { name: 'Previous page' }).click();
    await expect(page.getByText('Page 2', { exact: true })).toBeFocused();
  });

  test('when the session ends mid-visit, the next request sends the agent back to sign in', async ({
    page,
  }) => {
    await signIn(page);
    // End the session server-side (as an expiry or a sign-out in another tab would).
    const session = await page.request.get('/api/auth/session');
    const { csrfToken } = (await session.json()) as { csrfToken: string };
    expect(
      (
        await page.request.post('/api/auth/logout', { headers: { 'x-csrf-token': csrfToken } })
      ).status(),
    ).toBe(204);
    await page.getByRole('link', { name: 'Ledger' }).click();
    await expect(page).toHaveURL(/\/login$/);
    await expect(
      page.getByRole('status').filter({ hasText: 'Your session has ended' }),
    ).toBeVisible();
    // Signing in again returns to where the agent was.
    await page.getByLabel('Username').fill('admin');
    await page.getByLabel('Password').fill('e2e-admin-password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page).toHaveURL(/\/ledger$/);
  });

  test('sign out ends the session', async ({ page }) => {
    await signIn(page);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login$/);
    await page.goto('/ledger');
    await expect(page).toHaveURL(/\/login$/);
  });
});
