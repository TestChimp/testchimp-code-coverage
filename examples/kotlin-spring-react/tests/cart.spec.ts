import { test, expect } from './fixtures';

test('adding an item updates the cart count', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Add item' }).click();
  await expect(page.getByTestId('count')).toHaveText('Items: 1');
  await expect(page.getByTestId('summary')).toHaveText('widget');
});
