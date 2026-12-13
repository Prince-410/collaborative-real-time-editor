import { expect, test } from '@playwright/test';
import {
  createDoc,
  expectConverged,
  expectOnline,
  newUser,
  openDoc,
  pendingOf,
  textOf,
  typeAtEnd,
  typeAtStart,
} from './helpers';

test('two people edit concurrently and see each other live', async ({ browser }) => {
  const alice = await newUser(browser);
  const bob = await newUser(browser);
  const path = await createDoc(alice.page);
  await openDoc(bob.page, path);
  await expectOnline(bob.page);

  await Promise.all([
    typeAtEnd(alice.page, '# Shared notes\nAlice was here.'),
    typeAtStart(bob.page, 'Bob says hi. '),
  ]);
  const text = await expectConverged([alice.page, bob.page]);
  expect(text).toContain('Alice was here.');
  expect(text).toContain('Bob says hi. ');
  await expect(alice.page.getByTestId('doc-title')).not.toHaveText('Untitled');

  // Presence: each sees the other in the avatar list and as a labelled cursor.
  await expect(alice.page.getByTestId('peer')).toHaveCount(1);
  await expect(bob.page.getByTestId('peer')).toHaveCount(1);
  await expect(alice.page.locator('.cm-remote-caret-label')).toHaveCount(1);
  await expect(bob.page.locator('.cm-remote-caret-label')).toHaveCount(1);

  await alice.page.screenshot({ path: 'test-results/screens/two-users-alice.png' });
  await alice.context.close();
  await bob.context.close();
});

test('edits made offline merge automatically on reconnect', async ({ browser }) => {
  const alice = await newUser(browser);
  const bob = await newUser(browser);
  const path = await createDoc(alice.page);
  await typeAtEnd(alice.page, 'The quick fox jumps.');
  await openDoc(bob.page, path);
  await expectConverged([alice.page, bob.page]);

  await alice.page.getByTestId('toggle-offline').click();
  await expect(alice.page.getByTestId('status')).toHaveAttribute('data-status', 'offline');

  await typeAtEnd(alice.page, ' Alice, offline.');
  await typeAtStart(bob.page, 'Bob, online: ');
  await expect.poll(() => pendingOf(alice.page)).toBe(' Alice, offline.'.length);
  expect(await textOf(alice.page)).not.toContain('Bob');
  await alice.page.screenshot({ path: 'test-results/screens/offline-alice.png' });

  await alice.page.getByTestId('toggle-offline').click();
  const merged = await expectConverged([alice.page, bob.page]);
  expect(merged).toBe('Bob, online: The quick fox jumps. Alice, offline.');
  await alice.context.close();
  await bob.context.close();
});

test('offline edits survive closing the tab and sync next time', async ({ browser }) => {
  const alice = await newUser(browser);
  const bob = await newUser(browser);
  const path = await createDoc(alice.page);
  await typeAtEnd(alice.page, 'Saved online.');
  await expectConverged([alice.page]);

  await alice.page.getByTestId('toggle-offline').click();
  await typeAtEnd(alice.page, ' Written offline.');
  // Give the debounced IndexedDB save a moment, then "close the tab".
  await alice.page.waitForTimeout(800);
  await alice.page.close();

  // Bob never saw the offline edit.
  await openDoc(bob.page, path);
  await expectOnline(bob.page);
  expect(await textOf(bob.page)).toBe('Saved online.');

  // Alice comes back later in a new tab: the edit is restored from IndexedDB and uploaded.
  const again = await alice.context.newPage();
  await openDoc(again, path);
  expect(await textOf(again)).toBe('Saved online. Written offline.');
  expect(await expectConverged([again, bob.page])).toBe('Saved online. Written offline.');
  await alice.context.close();
  await bob.context.close();
});

test('clients on different server instances converge through Redis', async ({ browser }) => {
  const alice = await newUser(browser);
  const bob = await newUser(browser);
  const path = await createDoc(alice.page, '?server=localhost:4001');
  await openDoc(bob.page, path, '?server=localhost:4002');
  await expectOnline(bob.page);
  await expect(alice.page.locator('.server-tag')).toHaveText('server localhost:4001');
  await expect(bob.page.locator('.server-tag')).toHaveText('server localhost:4002');

  await Promise.all([typeAtEnd(alice.page, 'via 4001 '), typeAtEnd(bob.page, 'via 4002 ')]);
  const text = await expectConverged([alice.page, bob.page]);
  expect(text).toContain('via 4001');
  expect(text).toContain('via 4002');
  await expect(bob.page.locator('.cm-remote-caret-label')).toHaveCount(1);
  await alice.context.close();
  await bob.context.close();
});

test('undo only reverts your own edits', async ({ browser }) => {
  const alice = await newUser(browser);
  const bob = await newUser(browser);
  const path = await createDoc(alice.page);
  await openDoc(bob.page, path);
  await expectOnline(bob.page);

  await typeAtEnd(alice.page, 'alice ');
  await expectConverged([alice.page, bob.page]);
  await typeAtEnd(bob.page, 'bob');
  await expectConverged([alice.page, bob.page]);

  await alice.page.locator('.cm-content').click();
  await alice.page.keyboard.press('Control+z');
  expect(await expectConverged([alice.page, bob.page])).toBe('bob');
  await alice.context.close();
  await bob.context.close();
});

test('an unknown document shows a not-found page', async ({ page }) => {
  await page.goto('/d/this-doc-does-not-exist');
  await expect(page.getByRole('heading', { name: 'Document not found' })).toBeVisible();
});
