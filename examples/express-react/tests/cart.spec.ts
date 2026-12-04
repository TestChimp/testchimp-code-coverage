import { test, expect } from './fixtures';

test('adding an item updates the total', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Add item' }).click();
  await expect(page.getByTestId('total')).toHaveText('Total: 12.5');
});
