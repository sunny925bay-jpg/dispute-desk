import { expect, test } from '@playwright/test';
import { signIn } from './helpers';

test('shows "waking up the server" while the API is cold, then loads normally', async ({
  page,
}) => {
  await signIn(page);
  // Simulate a sleeping free-tier host: the platform proxy answers 503 for a few seconds.
  let cold = 3;
  await page.route('**/api/disputes**', async (route) => {
    if (cold > 0) {
      cold -= 1;
      await route.fulfill({ status: 503, body: 'Service Unavailable' });
    } else {
      await route.continue();
    }
  });
  await page.goto('/disputes');
  await expect(page.getByText('Waking up the server…')).toBeVisible();
  await expect(page.getByRole('table')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('Waking up the server…')).toBeHidden();
});
