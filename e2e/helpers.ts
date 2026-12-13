import { type Browser, type BrowserContext, type Page, expect } from '@playwright/test';

export async function createDoc(page: Page, query = ''): Promise<string> {
  await page.goto(`/${query}`);
  await page.getByTestId('new-doc').click();
  await page.waitForURL(/\/d\/[A-Za-z0-9_-]+/);
  await expectOnline(page);
  return new URL(page.url()).pathname;
}

/** A fresh browser profile (separate localStorage/IndexedDB), like a different person. */
export async function newUser(browser: Browser): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  return { context, page };
}

export async function openDoc(page: Page, path: string, query = ''): Promise<void> {
  await page.goto(`${path}${query}`);
  await expect(page.getByTestId('editor')).toBeVisible();
}

export async function expectOnline(page: Page): Promise<void> {
  await expect(page.getByTestId('status')).toHaveAttribute('data-status', 'online');
}

export async function typeAtEnd(page: Page, text: string): Promise<void> {
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(text, { delay: 15 });
}

export async function typeAtStart(page: Page, text: string): Promise<void> {
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+Home');
  await page.keyboard.type(text, { delay: 15 });
}

/** What the editor shows; also asserts it matches the CRDT replica underneath. */
export async function textOf(page: Page): Promise<string> {
  const { editor, crdt } = await page.evaluate(() => ({
    editor: window.__collab?.editorText() ?? '',
    crdt: window.__collab?.crdtText() ?? '',
  }));
  expect(editor).toBe(crdt);
  return editor;
}

export async function pendingOf(page: Page): Promise<number> {
  return page.evaluate(() => window.__collab?.pending() ?? -1);
}

/** Wait until all pages show the same text with nothing pending, and return it. */
export async function expectConverged(pages: Page[]): Promise<string> {
  let text = '';
  await expect
    .poll(
      async () => {
        const texts = await Promise.all(pages.map(textOf));
        const pending = await Promise.all(pages.map(pendingOf));
        text = texts[0]!;
        return texts.every((t) => t === text) && pending.every((p) => p === 0);
      },
      { message: 'pages did not converge', timeout: 10_000 },
    )
    .toBe(true);
  return text;
}
