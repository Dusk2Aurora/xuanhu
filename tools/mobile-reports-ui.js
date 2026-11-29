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
    const bedside = await browser.newPage({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true });
    await bedside.addInitScript(() => localStorage.setItem('life.realism', '1'));
    await bedside.goto(gameUrl);
    await enterWard(bedside, { admit: true });
    for (const [width, height] of [[320, 568], [701, 360], [740, 360], [768, 1024], [812, 375]]) {
      await bedside.setViewportSize({ width, height });
      for (const selector of ['#pname', '#pmeta', '#clock', '#btnAdmission', '#conditionWait', '#budgetChip']) {
        const visible = await bedside.locator(selector).evaluate(el => {
          const box = el.getBoundingClientRect();
          return box.width > 0 && box.left >= 0 && box.right <= document.documentElement.clientWidth + 1
            && el.scrollWidth <= el.clientWidth + 1;
        });
        assert.ok(visible, width + '×' + height + ' ' + selector + ' must fit the bedside header');
      }
    }
    await bedside.close();

    for (const width of [320, 345, 360, 390, 412]) {
      const page = await browser.newPage({ viewport: { width, height: 800 }, isMobile: true, hasTouch: true });
      await page.goto(gameUrl);
      await page.locator('[data-act="releases"]').tap();
      await page.locator('#sheet').evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
      const releasesScroll = await page.locator('#sheetList').evaluate(el => {
        el.scrollTop = el.scrollHeight;
        return el.scrollTop;
      });
      assert.ok(releasesScroll > 0, width + ' px release history scrolls');
      await tapVisibleClose(page, '#sheetClose');
      await enterWard(page, { admit: true });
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

      const summaries = page.locator('#dKv summary');
      const summaryCount = await summaries.count();
      await summaries.last().focus();
      for (let i = 1; i < summaryCount; i++) {
        await page.keyboard.press('Shift+Tab');
        const visible = await page.evaluate(() => {
          const focused = document.activeElement;
          if (!focused.matches('#dKv summary')) return false;
          const rect = focused.getBoundingClientRect();
          return focused.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
        });
        assert.ok(visible, width + ' px report focus remains below the heading');
      }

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
