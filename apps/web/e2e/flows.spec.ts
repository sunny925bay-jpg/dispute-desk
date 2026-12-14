import { expect, test } from '@playwright/test';
import { caseIdFor, signIn } from './helpers';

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

  test('sign out ends the session', async ({ page }) => {
    await signIn(page);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login$/);
    await page.goto('/ledger');
    await expect(page).toHaveURL(/\/login$/);
  });
});
