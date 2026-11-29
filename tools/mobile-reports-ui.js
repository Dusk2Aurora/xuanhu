const assert = require('node:assert/strict');
const { launchBrowser, gameUrl, enterWard } = require('./browser');

async function tapVisibleClose(page, selector) {
  const button = page.locator(selector);
  const reachable = await button.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  });
  assert.ok(reachable, selector + ' must stay reachable without scrolling back');
  await button.tap();
}

async function main() {
  const browser = await launchBrowser();
  try {
    for (const width of [320, 345, 360, 390, 412]) {
      const page = await browser.newPage({ viewport: { width, height: 800 }, isMobile: true, hasTouch: true });
      await page.goto(gameUrl);
      await page.locator('[data-act="releases"]').tap();
      await page.locator('#sheetList').evaluate(el => { el.scrollTop = el.scrollHeight; });
      await tapVisibleClose(page, '#sheetClose');
      await enterWard(page);
      await page.evaluate(() => {
        const { S, E } = window.__LIFE_GAME;
        for (let i = 0; i < 50; i++) {
          S.t = E.orderTest(S, ['coag', 'bmp', 'cbc', 'abg', 'ecg'][i % 5]);
          E.pollTests(S);
        }
      });
      await page.locator('#btnBlood').tap();
      const group = page.locator('#dKv > dt', { hasText: '凝血功能' })
        .locator('xpath=following-sibling::dd[1]').locator('details').first();
      await group.locator('summary').tap();
      const lines = await group.locator('dd').first().evaluate(el => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return range.getClientRects().length;
      });
      assert.equal(lines, 1, width + ' px timestamp');
      const distance = await page.locator('#detail .card').evaluate(el => {
        el.scrollTop = el.scrollHeight;
        return el.scrollTop;
      });
      assert.ok(distance > 0);
      await tapVisibleClose(page, '#detailX');
      assert.equal(await page.locator('#detail').isVisible(), false);
      await page.close();
    }
    console.log('Mobile report layout and scrolled dialog close buttons passed at five widths.');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
