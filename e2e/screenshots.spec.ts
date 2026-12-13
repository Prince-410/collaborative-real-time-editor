/**
 * Regenerates the README screenshots: `npm run screenshots`. Excluded from `npm run e2e`.
 */
import { expect, test } from '@playwright/test';
import { createDoc, expectConverged, expectOnline, newUser, openDoc } from './helpers';

const NOTES = `# Sprint planning

Agenda for **Thursday**:

- Review the CRDT merge results
- Ship *offline mode*
- Load test the Redis fan-out

> Everyone with the link can edit. Changes merge automatically, even offline.

Owner: \`@platform-team\`
`;

test('@screenshots capture README images', async ({ browser }) => {
  const viewport = { width: 1280, height: 720 };
  const alice = await browser.newContext({ viewport, colorScheme: 'light' });
  const bob = await browser.newContext({ viewport, colorScheme: 'light' });
  const a = await alice.newPage();
  const b = await bob.newPage();
  await a.evaluate(() => localStorage.clear()).catch(() => {});

  const path = await createDoc(a);
  await a.locator('.cm-content').click();
  await a.keyboard.insertText(NOTES);
  await openDoc(b, path);
  await expectOnline(b);
  await expectConverged([a, b]);

  // Bob selects a line; Alice puts her cursor elsewhere.
  await b.locator('.cm-line', { hasText: 'Load test' }).click();
  await b.keyboard.press('End');
  await b.keyboard.press('Shift+Home');
  await a.locator('.cm-line', { hasText: 'Thursday' }).click();
  await a.keyboard.press('End');
  await a.getByRole('button', { name: 'Preview' }).click();
  await expect(a.locator('.cm-remote-selection')).toHaveCount(1);
  await a.waitForTimeout(400);
  await a.screenshot({ path: 'docs/images/editor.png' });

  // Offline: Bob disconnects and keeps typing.
  await b.getByTestId('toggle-offline').click();
  await b.locator('.cm-line', { hasText: 'Owner' }).click();
  await b.keyboard.press('End');
  await b.keyboard.type('\nAdded while offline: retry policy for reconnects.', { delay: 5 });
  await b.waitForTimeout(300);
  await b.screenshot({ path: 'docs/images/offline.png' });

  await b.goto('/');
  await b.waitForTimeout(300);
  await b.screenshot({ path: 'docs/images/home.png' });
  await alice.close();
  await bob.close();
});
