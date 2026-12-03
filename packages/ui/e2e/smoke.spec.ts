import { test, expect, type Page } from '@playwright/test';
import { writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const examples = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'docs',
  'examples',
);

// Three engines share one server and one preferences file; each test starts from the defaults.
const PREFS = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '.superpowers',
  'e2e-config',
  'preferences.json',
);
test.beforeEach(() => rmSync(PREFS, { force: true }));

/** Console noise that is not ours: Excalidraw's font-subsetting worker on Firefox, GitHub fetches. */
const IGNORED = [
  /raw\.githubusercontent\.com/,
  /subsetting/,
  /document is not defined/,
  /Can't find variable: document/,
  // Headless Linux engines in CI have no GPU: three.js can't get a WebGL context there,
  // and each engine words it its own way. The pane shows that in place (checked in the
  // live panes test).
  /Error creating WebGL context/,
  /WebGL context could not be created/,
  // A test that goes to the next page while leaf is asking its server's /healthz cuts the
  // request off, and WebKit logs that as an error. The request is to leaf's own origin, so
  // these words can't be a real cross-origin refusal.
  /\/healthz due to access control checks/,
];
function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  const keep = (text: string) => !IGNORED.some((re) => re.test(text));
  page.on('console', (m) => m.type() === 'error' && keep(m.text()) && errors.push(m.text()));
  page.on('pageerror', (e) => keep(e.message) && errors.push(e.message));
  return errors;
}

test('examples render without console errors', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('leaf');
  const files = page.getByRole('navigation', { name: 'Files' });
  await expect(files).toBeVisible();
  await expect(files).not.toContainText('ignored.md');
  await expect(files).toContainText('README.md');
  for (const f of [
    'markdown.md',
    'animations.md',
    'animations/updraft.md',
    'animations/seedfall.md',
    'charts.md',
    'maps.md',
    'realtime.md',
    'notebooks.md',
  ]) {
    await page.goto('/' + f);
    // The page's own document: a notebook's cells and a deck's slides hold documents
    // and headings of their own.
    const doc = page.locator('article.leaf-doc').first();
    await expect(doc).toBeVisible();
    await expect(doc.locator(':scope > h1')).toHaveCount(1);
    // Let fonts and lazy chunks finish, so leaving doesn't abort them into console errors.
    await page.waitForLoadState('networkidle');
  }
  await page.goto('/markdown.md');
  await expect(page.locator('.leaf-codeblock pre.shiki').first()).toBeVisible();
  await page.goto('/files/script.py');
  await expect(page.locator('.cm-editor')).toBeVisible();
  await page.goto('/files/blob.bin');
  await expect(page.getByRole('link', { name: /download/i })).toBeVisible();
  await page.goto('/files/photo.jpg');
  await expect(page.locator('img.leaf-image')).toBeVisible();
  await page.goto('/files/logo.svg');
  await expect(page.locator('img.leaf-image')).toBeVisible();
  expect(errors).toEqual([]);
});

test('outline, numbering, anchors, palette', async ({ page }) => {
  await page.goto('/markdown.md');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  // Turn numbering on only if it's off, whatever an earlier test left saved.
  const numbering = page.getByRole('button', { name: 'Number headings' });
  if ((await numbering.getAttribute('aria-pressed')) !== 'true') await numbering.click();
  await expect(page.locator('article h2').first()).toContainText('1.');
  const outline = page.getByRole('navigation', { name: 'Outline' });
  await expect(outline).toContainText('3. Tables');
  await outline.getByRole('link', { name: /Tables/ }).click();
  await expect(page).toHaveURL(/#tables$/);
  await page.keyboard.press('ControlOrMeta+K');
  await page.getByRole('combobox', { name: 'Go to' }).fill('grand');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#grandchild$/);
});

test('table headers sort, and their edges drag to set a column width', async ({ page }) => {
  await page.goto('/markdown.md');
  const table = page.locator('article table').filter({ hasText: 'Spellcrafter Wand' });
  const level = table.getByRole('columnheader', { name: 'Level' });
  const levels = () => table.locator('tbody tr td:first-child').allTextContents();
  await expect(table).toBeVisible();
  // The widths measured below are the text's: wait for the page's fonts, which on a busy
  // machine can land mid-test and lay the table out again.
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await expect.poll(levels).toEqual(['21', '9', '13']);
  await level.click();
  await expect.poll(levels).toEqual(['9', '13', '21']);
  await level.click();
  await expect.poll(levels).toEqual(['21', '13', '9']);
  await level.click();
  await expect.poll(levels).toEqual(['21', '9', '13']);

  const zone = table.getByRole('columnheader', { name: 'Zone' });
  const width = async (th: typeof level) => (await th.boundingBox())!.width;
  const [levelWas, zoneWas, tableWas] = [
    await width(level),
    await width(zone),
    (await table.boundingBox())!.width,
  ];
  const edge = async () => {
    const box = (await level.locator('.leaf-col-grip').boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const from = await edge();
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 60, from.y, { steps: 4 });
  await page.mouse.move(from.x + 120, from.y, { steps: 4 });
  await page.mouse.up();
  // The dragged column grew by the drag, its neighbours kept their widths, the table grew with it
  // (scrolling inside its own box, not the page), and the drag was not taken for a click to sort.
  expect(await width(level)).toBeCloseTo(levelWas + 120, 0);
  expect(await width(zone)).toBeCloseTo(zoneWas, 0);
  expect((await table.boundingBox())!.width).toBeCloseTo(tableWas + 120, 0);
  await expect.poll(levels).toEqual(['21', '9', '13']);
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(
    false,
  );

  // Dragged in past its narrowest and let go over the header: still not a click to sort.
  const at = await edge();
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await page.mouse.move(at.x - 400, at.y, { steps: 4 });
  await page.mouse.up();
  expect(await width(level)).toBeCloseTo(60, 0);
  await expect.poll(levels).toEqual(['21', '9', '13']);

  // A click on the edge puts the column back; with every column back the table is its own again.
  const to = await edge();
  await page.mouse.click(to.x, to.y);
  expect(await width(level)).toBeCloseTo(levelWas, 0);
  await expect(table).not.toHaveAttribute('data-sized');

  // A double-click fits a column to its longest line: a squeezed one opens until nothing wraps.
  const item = table.getByRole('columnheader', { name: 'Item' });
  const rowHeight = async () => (await table.locator('tbody tr').first().boundingBox())!.height;
  const [itemWas, rowWas] = [await width(item), await rowHeight()];
  const grip = (await item.locator('.leaf-col-grip').boundingBox())!;
  const mid = { x: grip.x + grip.width / 2, y: grip.y + grip.height / 2 };
  await page.mouse.move(mid.x, mid.y);
  await page.mouse.down();
  await page.mouse.move(mid.x - 110, mid.y, { steps: 4 });
  await page.mouse.up();
  expect(await rowHeight()).toBeGreaterThan(rowWas);
  await page.mouse.dblclick(mid.x - 110, mid.y);
  expect(await width(item)).toBeCloseTo(itemWas, 0);
  expect(await rowHeight()).toBeCloseTo(rowWas, 0);
});

test('gutter click and shift-click select lines and set the hash', async ({ page }) => {
  await page.goto('/files/script.py');
  const gutter = page.locator('.cm-lineNumbers .cm-gutterElement');
  await gutter.filter({ hasText: /^3$/ }).click();
  await expect(page).toHaveURL(/#L3$/);
  await gutter.filter({ hasText: /^6$/ }).click({ modifiers: ['Shift'] });
  await expect(page).toHaveURL(/#L3-L6$/);
  await page.reload();
  await expect(page.locator('.cm-selectionBackground').first()).toBeVisible();
});

test('a mouse selection in code lights its line numbers too', async ({ page }) => {
  await page.goto('/files/script.py');
  const lines = page.locator('.cm-line');
  const a = (await lines.nth(2).boundingBox())!;
  const z = (await lines.nth(4).boundingBox())!;
  await page.mouse.move(a.x + 20, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(z.x + 40, z.y + z.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect(page.locator('.cm-selectedLineGutter')).toHaveText(['3', '4', '5']);
});

test('diagrams render, zoom into the Stage, and sticky ink survives navigation', async ({
  page,
}) => {
  const errors = collectErrors(page);
  await page.goto('/diagrams.md');
  const frames = page.locator('.leaf-frame[data-viewer="mermaid"]');
  await expect(frames.first().locator('.leaf-diagram svg')).toBeVisible({ timeout: 15000 });
  await expect(page.locator('.leaf-diagram-error')).toHaveCount(1);
  await expect(
    page.locator('.leaf-frame[data-viewer="plantuml"] .leaf-block-hint').first(),
  ).toBeVisible();
  await expect(page.locator('.leaf-frame[data-viewer="excalidraw"] .leaf-diagram svg')).toBeVisible(
    {
      timeout: 15000,
    },
  );

  await frames.first().hover();
  await frames.first().getByRole('button', { name: 'Open zoomed view' }).click();
  const stage = page.getByRole('dialog', { name: 'Zoomed view' });
  await expect(stage).toBeVisible();
  await expect(stage.locator('.leaf-diagram svg').first()).toBeVisible();
  const layer = stage.getByTestId('stage-layer');
  await stage.getByRole('button', { name: 'Zoom in' }).click();
  await expect(layer).not.toHaveCSS('transform', 'none');

  await stage.getByRole('button', { name: 'Pencil' }).click();
  await stage.getByRole('button', { name: 'Green' }).click();
  await stage.getByRole('button', { name: 'Sticky ink' }).click();
  const box = (await stage.getByTestId('stage-viewport').boundingBox())!;
  await page.mouse.move(box.x + 200, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(box.x + 260, box.y + 240, { steps: 5 });
  await page.mouse.move(box.x + 320, box.y + 300, { steps: 5 });
  await page.mouse.up();
  await expect(stage.locator('path.leaf-ink')).toHaveCount(1);
  await expect(stage.locator('path.leaf-ink-fade')).toHaveCount(0);

  await page.keyboard.press('Escape');
  await expect(stage).toBeHidden();
  // Navigate within the app (a reload would end the session and its ink on purpose).
  const files = page.getByRole('navigation', { name: 'Files' });
  await files.getByRole('button', { name: 'markdown.md' }).click();
  await expect(page).toHaveURL(/markdown\.md$/);
  await files.getByRole('button', { name: 'diagrams.md' }).click();
  await expect(page).toHaveURL(/diagrams\.md$/);
  await expect(frames.first().locator('.leaf-diagram svg')).toBeVisible({ timeout: 15000 });
  await frames.first().hover();
  await frames.first().getByRole('button', { name: 'Open zoomed view' }).click();
  await expect(stage.locator('path.leaf-ink')).toHaveCount(1);
  await page.keyboard.press('Escape');
  expect(errors).toEqual([]);
});

test('diagram files open ready to pan, zoom, and draw, inside the window', async ({ page }) => {
  for (const file of ['/diagrams/flow.mmd', '/diagrams/sketch.excalidraw']) {
    await page.goto(file);
    const view = page.getByTestId('stage-viewport');
    await expect(view.locator('.leaf-diagram svg')).toBeVisible({ timeout: 15000 });
    const tools = page.getByRole('toolbar', { name: 'File tools' });
    await expect(tools.getByRole('button', { name: 'Hand' })).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'Zoomed view' })).toHaveCount(0);
  }
});

test('live update', async ({ page }, info) => {
  // A file of this browser's own: the browsers run at once, on the same folder.
  const name = `live-${info.project.name}.md`;
  const live = join(examples, name);
  writeFileSync(live, '# Live\n\nBefore.\n');
  try {
    await page.goto(`/${name}`);
    await expect(page.getByText('Before.')).toBeVisible();
    appendFileSync(live, '\n## Added later\n\nAfter.\n');
    await expect(page.getByText('After.')).toBeVisible({ timeout: 5000 });
    await expect(page.getByRole('navigation', { name: 'Outline' })).toContainText('Added later');
  } finally {
    rmSync(live, { force: true });
  }
});

test('themes and text size are sticky', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'Appearance and settings' }).click();
  await page.getByRole('menuitemradio', { name: 'Card' }).click();
  // Start from 100%, so a size an earlier run left behind doesn't count.
  await page.getByRole('button', { name: 'Reset text size' }).click();
  await expect(page.getByRole('button', { name: 'Reset text size' })).toHaveText('100%');
  await page.getByRole('button', { name: 'Larger text' }).click();
  await page.getByRole('button', { name: 'Larger text' }).click();
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'card');
  await expect(page.getByRole('button', { name: 'Reset text size' })).toHaveText('120%');
});

test('the sidebars push the document aside, down to the smallest window', async ({ page }) => {
  // 1100 is the width a torn-off tab opens at, 640 the smallest the app's window gets.
  for (const width of [1100, 900, 640]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/README.md');
    await expect(page.locator('article h1').first()).toBeVisible();
    const tree = (await page.locator('.leaf-tree').boundingBox())!;
    const doc = (await page.locator('.leaf-doc-col').boundingBox())!;
    const outline = (await page.locator('.leaf-outline').boundingBox())!;
    expect(doc.x, `files over the document at ${width}`).toBeGreaterThanOrEqual(
      tree.x + tree.width - 1,
    );
    expect(doc.x + doc.width, `outline over the document at ${width}`).toBeLessThanOrEqual(
      outline.x + 1,
    );
    expect(doc.width).toBeGreaterThan(0);
  }
});

test('the sidebars slide out and in, and the document moves with the files', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  // Every slide that starts, from before the page's own scripts run.
  await page.addInitScript(() => {
    const slid: string[] = ((window as unknown as { slid: string[] }).slid = []);
    document.addEventListener(
      'animationstart',
      (e) => /^leaf-(slide|pushed|pulled)-/.test(e.animationName) && slid.push(e.animationName),
      true,
    );
  });
  const slid = () => page.evaluate(() => (window as unknown as { slid: string[] }).slid);
  await page.goto('/README.md');
  await expect(page.locator('article h1').first()).toBeVisible();
  const tree = page.locator('.leaf-tree');
  const outline = page.locator('.leaf-outline');
  const doc = page.locator('.leaf-doc-col');
  // Nothing slides as the page loads: not when the files arrive, and not when a file with no
  // outline takes the outline away.
  await expect(tree).toHaveAttribute('data-state', 'open');
  await expect(outline).toHaveAttribute('data-state', 'open');
  expect(await slid()).toEqual([]);
  await page.goto('/files/script.py');
  await expect(page.locator('.cm-line').first()).toBeVisible();
  await expect(outline).toHaveCount(0);
  expect(await slid()).toEqual([]);
  await page.goto('/README.md');
  await expect(page.locator('article h1').first()).toBeVisible();
  await expect(outline).toHaveAttribute('data-state', 'open');
  const sliding = (el: typeof doc) =>
    el.evaluate((e) => e.getAnimations().map((a) => (a as CSSAnimation).animationName));
  const docked = (await doc.boundingBox())!;

  // Out: each sidebar stays for its slide, then is gone and the document has its room.
  await page.getByRole('button', { name: 'Toggle files' }).click();
  await expect(tree).toHaveAttribute('data-state', 'closing');
  expect(await sliding(tree)).toEqual(['leaf-slide-from-left']);
  expect(await sliding(doc)).toEqual(['leaf-pulled-left']);
  await expect(tree).toHaveCount(0);
  await page.getByRole('button', { name: 'Toggle outline' }).click();
  await expect(outline).toHaveAttribute('data-state', 'closing');
  expect(await sliding(outline)).toEqual(['leaf-slide-from-right']);
  expect(await sliding(doc)).toEqual([]);
  await expect(outline).toHaveCount(0);
  const alone = (await doc.boundingBox())!;
  expect(alone.x).toBeLessThan(1);
  expect(alone.width).toBeGreaterThan(1099);

  // In: the same, the other way, ending where it began.
  await page.getByRole('button', { name: 'Toggle files' }).click();
  await expect(tree).toHaveAttribute('data-state', 'opening');
  expect(await sliding(tree)).toEqual(['leaf-slide-from-left']);
  expect(await sliding(doc)).toEqual(['leaf-pushed-right']);
  await expect(tree).toHaveAttribute('data-state', 'open');
  await page.getByRole('button', { name: 'Toggle outline' }).click();
  await expect(outline).toHaveAttribute('data-state', 'opening');
  await expect(outline).toHaveAttribute('data-state', 'open');
  await expect.poll(async () => (await doc.boundingBox())!).toEqual(docked);
});

test('the document grows with the window', async ({ page }) => {
  // A phone: the sidebars float over the page and the document takes the whole width.
  // A short document: the column must not shrink to its content.
  await page.setViewportSize({ width: 500, height: 800 });
  await page.goto('/files/nested/deep/deeper/leaf.md');
  await expect(page.locator('article h1').first()).toBeVisible();
  const narrow = (await page.locator('.leaf-doc-col').boundingBox())!;
  expect(narrow.x).toBeLessThan(1);
  expect(narrow.width).toBeGreaterThan(490);
  // Wide, sidebars docked: the text fills the column instead of stopping at a fixed measure.
  await page.setViewportSize({ width: 2200, height: 900 });
  await page.goto('/README.md');
  await expect(page.locator('article h1').first()).toBeVisible();
  const col = (await page.locator('.leaf-doc-col').boundingBox())!;
  const text = (await page.locator('.leaf-main-inner').boundingBox())!;
  expect(col.width).toBeGreaterThan(1500);
  expect(text.width).toBeGreaterThan(col.width - 120);
});

test('live panes run, pause, and show their errors', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('/animations.md');
  const panes = page.locator('.leaf-live');
  await expect(panes.first()).toBeVisible();
  const torus = page.locator('.leaf-live[data-kind="three"]').first();
  await expect(async () => torus.scrollIntoViewIfNeeded({ timeout: 1000 })).toPass();
  // three.js needs WebGL; a headless engine without it must say so in the pane.
  // Without WebGL a pane may never start; it says so after 12 seconds.
  await expect(torus).toHaveAttribute('data-state', /running|error/, { timeout: 20000 });
  if ((await torus.getAttribute('data-state')) === 'error')
    await expect(torus.getByRole('alert')).toContainText(/WebGL/i);
  const sine = page.locator('.leaf-live[data-kind="canvas"]').first();
  await expect(async () => sine.scrollIntoViewIfNeeded({ timeout: 1000 })).toPass();
  // The pane's code loads lazily with the first live block and its frame boots after that,
  // so it gets the same 20 s as the three.js pane; Linux WebKit is the slow end of that.
  await expect(sine).toHaveAttribute('data-state', 'running', { timeout: 20000 });
  // It moves: the picture changes from one moment to the next.
  const picture = () =>
    page
      .frameLocator('.leaf-live[data-kind="canvas"] iframe')
      .first()
      .locator('canvas')
      .evaluate((c: HTMLCanvasElement) => c.toDataURL());
  const before = await picture();
  await expect.poll(picture, { timeout: 3000 }).not.toBe(before);
  await sine.hover();
  await sine.getByRole('button', { name: 'Pause' }).click();
  await expect(sine).toHaveAttribute('data-state', 'paused');
  const broken = page.locator('.leaf-live').last();
  await expect(async () => broken.scrollIntoViewIfNeeded({ timeout: 1000 })).toPass();
  await expect(broken).toHaveAttribute('data-state', 'error');
  await expect(broken.getByRole('alert')).toContainText('line 3');
  await expect(broken.getByRole('alert')).toContainText('undefinedThing');
  expect(errors).toEqual([]);
});

test('charts and maps draw, in documents and as files of their own', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('/charts.md');
  await expect(page.locator('.leaf-chart canvas').first()).toBeVisible();
  // The one that names a missing column says so.
  await expect(page.getByRole('alert')).toContainText('profit');
  await page.goto('/maps.md');
  const logs = page.locator('.leaf-map').first();
  await expect(logs.locator('.leaf-map-land path').first()).toBeAttached({ timeout: 15000 });
  await expect(logs.locator('circle.leaf-map-feature')).toHaveCount(240);
  await expect(logs.getByRole('list', { name: 'Legend' })).toContainText('500');
  await page.goto('/charts/revenue.chart');
  const chart = page.locator('.leaf-chart canvas');
  await expect(chart).toBeVisible();
  // It grows to fill the view once laid out; measured as soon as it shows, it may not yet.
  await expect
    .poll(async () => (await chart.boundingBox())?.height ?? 0, { timeout: 5000 })
    .toBeGreaterThan(300);
  await page.goto('/maps/offices.geojson');
  await expect(page.locator('.leaf-map-feature')).toHaveCount(5, { timeout: 15000 });
  // Drawn where it can be seen, not just present: the map fills the view.
  const mapBox = (await page.locator('.leaf-map svg').boundingBox())!;
  expect(mapBox.height).toBeGreaterThan(300);
  await page.goto('/maps/datacenters.topojson');
  await expect(page.locator('circle.leaf-map-feature').first()).toBeVisible({ timeout: 15000 });
  await page.goto('/animations/knot.three');
  const pane = page.locator('.leaf-live');
  await expect(pane).toHaveAttribute('data-state', /running|error/, { timeout: 20000 });
  expect((await pane.boundingBox())!.height).toBeGreaterThan(300);
  // A game that is a file of its own: it runs, takes a click and a key, and keeps running.
  await page.goto('/animations/lanternfall.sketch');
  await expect(pane).toHaveAttribute('data-state', 'running', { timeout: 20000 });
  const board = (await pane.locator('iframe').boundingBox())!;
  expect(board.height).toBeGreaterThan(300);
  await page.mouse.click(board.x + board.width / 2, board.y + board.height / 2);
  await page.keyboard.press('Space');
  await page.waitForTimeout(1500);
  await expect(pane).toHaveAttribute('data-state', 'running');
  expect(errors).toEqual([]);
});

test('draw blocks and .draw files have the Stage tools, undo, and copy with the ink', async ({
  page,
}) => {
  const scribble = async (x: number, y: number) => {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 60, y + 30, { steps: 6 });
    await page.mouse.move(x + 120, y, { steps: 6 });
    await page.mouse.up();
  };
  await page.goto('/diagrams.md');
  const block = page.locator('.leaf-draw-block').first();
  const area = block.getByTestId('stage-viewport');
  // The diagrams above it change the page's height as they finish drawing: measure the
  // block once it is on screen and holding still.
  let box = { x: 0, y: 0, width: 0, height: 0 };
  await expect(async () => {
    await area.scrollIntoViewIfNeeded();
    const before = (await area.boundingBox())!;
    await page.waitForTimeout(300);
    box = (await area.boundingBox())!;
    expect(box.y).toBe(before.y);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height);
  }).toPass({ timeout: 15000 });
  const tools = block.getByRole('toolbar', { name: 'Stage tools' });
  // On the sheet, the pencil is ready.
  await page.mouse.move(box.x + 30, box.y + 30);
  await expect(tools.getByRole('button', { name: 'Pencil' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await scribble(box.x + 60, box.y + 60);
  await scribble(box.x + 60, box.y + 140);
  const inks = block.locator('path.leaf-ink');
  await expect(inks).toHaveCount(2);
  await tools.getByRole('button', { name: 'Undo' }).click();
  await expect(inks).toHaveCount(1);
  for (const name of ['Hand', 'Large brush', 'Sticky ink', 'Copy as image', 'Download SVG'])
    await expect(tools.getByRole('button', { name })).toBeAttached();

  await page.goto('/diagrams/whiteboard.draw');
  const board = page.getByTestId('stage-viewport');
  const b = (await board.boundingBox())!;
  await scribble(b.x + b.width / 3, b.y + b.height / 2);
  await expect(board.locator('path.leaf-ink')).toHaveCount(1);
  const fileTools = page.getByRole('toolbar', { name: 'File tools' });
  await expect(fileTools.getByRole('button', { name: 'Show source' })).toHaveCount(0);
  // Download SVG carries the sheet and the ink.
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    fileTools.getByRole('button', { name: 'Download SVG' }).click(),
  ]);
  const svg = await (await import('node:fs/promises')).readFile((await download.path())!, 'utf8');
  expect(svg).toContain('<rect');
  expect(svg).toMatch(/<path d="M[\d.]+ [\d.]+ L/);
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await expect(board.locator('path.leaf-ink')).toHaveCount(0);
});

test('a deck in a document has the deck tools', async ({ page }) => {
  await page.goto('/slides.md');
  const deck = page.locator('.leaf-deck[data-mode="mini"]');
  await expect(deck.getByRole('status', { name: 'Slide' })).toHaveText('1 / 3', { timeout: 15000 });
  await deck.getByRole('button', { name: 'Notes' }).click();
  await expect(deck.getByRole('region', { name: 'Speaker notes' })).toContainText('hidden');
  await deck.getByRole('button', { name: 'Present' }).click();
  await expect(page.locator('.leaf-deck[data-presenting]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.leaf-deck[data-presenting]')).toHaveCount(0);
});

test('a marp file opens as slides, steps with the keys, and presents', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('/slides/marp.md');
  const count = page.getByRole('status', { name: 'Slide' });
  await expect(count).toHaveText('1 / 5', { timeout: 15000 });
  await page.keyboard.press('ArrowRight');
  await expect(count).toHaveText('2 / 5');
  // Slide text isn't selectable: a drag or a double-click on a slide selects nothing.
  const select = await page
    .locator('.leaf-deck-slides')
    .evaluate((host) => getComputedStyle(host.shadowRoot!.querySelector('section h1')!).userSelect);
  const webkitSelect = await page
    .locator('.leaf-deck-slides')
    .evaluate(
      (host) =>
        (
          getComputedStyle(host.shadowRoot!.querySelector('section h1')!) as unknown as Record<
            string,
            string
          >
        ).webkitUserSelect,
    );
  expect([select, webkitSelect]).toContain('none');
  // The cursor says which way a click goes: the left third back, the rest forward.
  const slides = page.locator('.leaf-deck-slides');
  const sb = (await slides.boundingBox())!;
  await page.mouse.move(sb.x + sb.width * 0.1, sb.y + sb.height / 2);
  await expect(slides).toHaveAttribute('data-dir', 'back');
  expect(await slides.evaluate((el) => getComputedStyle(el).cursor)).toContain('url(');
  await page.mouse.move(sb.x + sb.width * 0.8, sb.y + sb.height / 2);
  await expect(slides).toHaveAttribute('data-dir', 'next');
  await page.getByRole('button', { name: 'Present' }).click();
  await expect(page.locator('.leaf-deck[data-presenting]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.leaf-deck[data-presenting]')).toHaveCount(0);
  const tools = page.getByRole('toolbar', { name: 'File tools' });
  await tools.getByRole('button', { name: 'Read as a document' }).click();
  await expect(page.getByRole('heading', { name: 'Writing a deck' })).toBeVisible();
  expect(errors).toEqual([]);
});
