const assert = require('node:assert/strict');
const { launchBrowser, gameUrl, enterWard, openOperationGroup } = require('./browser');

async function main() {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ offline: true, viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      const raf = window.requestAnimationFrame.bind(window);
      let frameTime = 0;
      window.requestAnimationFrame = callback => {
        if (callback.name !== 'loop') return raf(callback);
        window.advanceWardFrame = () => callback(frameTime += 500);
        return 0;
      };
    });

    const rows = page.locator('#sheetList');
    const detail = page.locator('#detail');
    const contents = detail.locator('#dKv');
    const bedside = page.locator('#infusionPanel');
    const liveBars = () => bedside.locator('progress[value]').evaluateAll(bars => bars.map(bar => bar.position));
    const choose = name => rows.getByText(name, { exact: true }).click();
    const closeSheet = () => page.locator('#sheetClose').click();
    const closeDetail = async () => {
      await detail.locator('#detailX').click();
      if (await page.locator('#sheet.on').isVisible()) await closeSheet();
    };
    const menu = async name => { await page.locator('#btnMenu').click(); await choose(name); };
    const openLog = async () => {
      await menu('查看操作日志');
      await page.locator('#detail.on[data-view="operation-log"]').waitFor();
    };
    const openInfusions = async () => {
      await menu('当前输液与泵药');
      await page.locator('#detail.on[data-view="infusions"]').waitFor();
    };
    const selectDrug = async (name, id) => {
      await page.locator('#btnDrug').click();
      await page.getByRole('searchbox', { name: '搜索全库' }).fill(name);
      await page.locator(`#drugList [data-id="${id}"]`).click();
    };
    const give = async (name, id) => {
      await selectDrug(name, id);
      await page.locator('#dGo').click();
      await closeSheet();
    };

    await page.goto(gameUrl);
    // This seed has a hidden QT trait and no acute coronary occlusion.
    const [source, topic, lung, testGroup, glucose, procedure] = await page.evaluate(() => {
      const game = window.__LIFE_GAME;
      const spec = window.CASEGEN.generateVersion(6, 11, 5);
      game.startCase({ ...spec, prehospitalAccess: { type: 'cvc', side: 'right' } }, true);
      const { S, E } = game;
      const chart = window.INTAKE.view(S);
      for (const source of chart.sources.filter(item => item.available)) {
        for (const topic of chart.topics) {
          const probe = { ...S, intake: structuredClone(S.intake) };
          if (window.INTAKE.ask(probe, source.id, topic.id).status !== 'learned') continue;
          const glucose = E.TESTS.glucose;
          return [source.label, topic.label, E.EXAMS.lungs.name,
            E.TEST_GROUPS.find(group => group.id === glucose.group).name, glucose.name, E.ACTIONS.pci.name];
        }
      }
      throw new Error('测试病例缺少可询问的新病史');
    });
    await page.locator('#admissionIntro').click();
    await page.locator('#btnAdmission').click();
    await page.locator('#historySources').click();
    await choose(source);
    await choose(topic);
    await closeDetail();

    await give('胺碘酮', 'amiodarone');
    await openOperationGroup(page, 'procedures');
    await choose(procedure);
    await closeSheet();
    await page.locator('#btnBody').click();
    await choose('床旁查体');
    await choose(lung);
    await closeDetail();
    await page.locator('#btnBody').click();
    await choose(testGroup);
    await choose(glucose);
    await closeSheet();

    await openLog();
    assert.ok((await contents.innerText()).includes(`开出 ${glucose}`));
    await page.evaluate(() => {
      const { S } = window.__LIFE_GAME;
      S.t = S.tests.glucose.readyAt;
      window.advanceWardFrame();
      window.advanceWardFrame();
    });
    const log = await contents.innerText();
    const expected = [`${glucose} 结果已出`, `开出 ${glucose}`, lung, procedure, '给予 胺碘酮', `${source} · 补录${topic}`];
    const positions = expected.map(message => log.indexOf(message));
    assert.ok(positions.every((index, i) => index >= 0 && (i === 0 || index > positions[i - 1])), log);
    assert.deepEqual(await page.evaluate(() => {
      const { S } = window.__LIFE_GAME;
      return ['长 QT 体质', '无急性冠脉闭塞证据'].map(text => S.log.some(entry => entry[1].includes(text)));
    }), [true, true]);
    assert.doesNotMatch(log, /血钾|\bpH\b|长 QT|无急性冠脉闭塞证据|带教点评/);
    await closeDetail();

    await give('左乙拉西坦', 'levetiracetam');
    await give('去甲肾上腺素', 'norepi');
    await page.evaluate(() => { window.__LIFE_GAME.S.t += 120; });
    await give('左乙拉西坦', 'levetiracetam');
    await page.evaluate(() => { window.__LIFE_GAME.S.t += 60; });
    const time = () => page.evaluate(() => window.__LIFE_GAME.S.t);
    const pauseStarted = await time();
    await page.locator('#pause').click();
    await openInfusions();
    const active = contents.locator('.infusion-section').first();
    const pump = detail.getByRole('button', { name: '调速或停用', exact: true });
    assert.match(await active.innerText(), /去甲肾上腺素.*8 μg\/min/s);
    assert.doesNotMatch(await active.innerText(), /胺碘酮/);
    const progress = () => detail.locator('progress').evaluateAll(bars => bars.map(bar => bar.position));
    const initialProgress = await progress();
    const elapsedFractions = [1 / 15, 3 / 15];
    assert.deepEqual([...initialProgress].sort((a, b) => a - b), elapsedFractions);
    assert.deepEqual(await liveBars(), initialProgress);
    assert.match(await bedside.innerText(), /去甲肾上腺素.*持续泵入.*8 μg\/min/s);
    await page.evaluate(() => {
      window.advanceWardFrame();
      window.advanceWardFrame();
    });
    assert.equal(await time(), pauseStarted);
    assert.deepEqual(await progress(), initialProgress);
    await page.reload();
    await enterWard(page);
    assert.equal(await time(), pauseStarted);
    assert.deepEqual(await liveBars(), initialProgress);
    await bedside.getByRole('button', { name: '详情' }).click();
    assert.deepEqual(await progress(), initialProgress);

    const timed = detail.locator('button[data-infusion-id="levetiracetam"]');
    await timed.nth(initialProgress.indexOf(elapsedFractions[1])).click();
    assert.deepEqual(await progress(), [elapsedFractions[1]]);
    await detail.getByRole('button', { name: '停止输注', exact: true }).click();
    await page.locator('#detail.on[data-view="infusions"]').waitFor();
    assert.equal(await timed.count(), 1);
    assert.deepEqual(await progress(), [elapsedFractions[0]]);
    assert.deepEqual(await liveBars(), [elapsedFractions[0]]);
    await pump.click();
    await page.getByRole('button', { name: '停止泵入', exact: true }).click();
    await page.locator('#detail.on[data-view="infusions"]').waitFor();
    assert.equal(await pump.count(), 0);
    assert.match(await contents.innerText(), /去甲肾上腺素.*已停泵/s);
    assert.equal(await timed.count(), 1);
    await page.evaluate(() => {
      const { S } = window.__LIFE_GAME;
      const active = S.given.filter(order => order.id === 'levetiracetam').at(-1);
      S.t = active.t + active.infusionMinutes * 60 - 0.1;
      window.advanceWardFrame();
      window.advanceWardFrame();
    });
    assert.equal(await timed.count(), 0);
    assert.equal(await bedside.isVisible(), false);
    assert.match(await contents.innerText(), /左乙拉西坦.*已完成/s);
    await closeDetail();
    await openLog();
    const stops = await contents.innerText();
    assert.match(stops, /左乙拉西坦.*静滴完成/);
    assert.match(stops, /停止泵入 去甲肾上腺素/);
    assert.match(stops, /停止.*左乙拉西坦|左乙拉西坦.*停止/);
    await closeDetail();

    await give('去甲肾上腺素', 'norepi');
    await menu('病房床位');
    await choose('开一个新病例（占用空床）');
    await page.locator('#admissionIntro').click();
    assert.equal(await bedside.isVisible(), false);
    await openLog();
    assert.doesNotMatch(await contents.innerText(), /左乙拉西坦|去甲肾上腺素|胺碘酮/);
    await closeDetail();
    await openInfusions();
    assert.doesNotMatch(await contents.innerText(), /去甲肾上腺素/);
    await closeDetail();
    await menu('病房床位');
    await choose('床位 1');
    await openInfusions();
    assert.match(await contents.innerText(), /去甲肾上腺素/);
    await closeDetail();

    await selectDrug('普通肝素', 'heparin');
    await rows.getByRole('button', { name: '持续静脉泵入', exact: true }).click();
    assert.match(await rows.locator('#dGo').innerText(), /1200 U\/h/);
    await rows.locator('#dGo').click();
    await closeSheet();
    const advanceHeparin = () => page.evaluate(() => {
      const { S, E } = window.__LIFE_GAME;
      for (let step = 0; step < 6; step++) E.tick(S, 10);
    });
    await advanceHeparin();
    await openInfusions();
    const heparin = detail.locator('button[data-pump-id="heparin"]');
    const heparinRow = heparin.locator('xpath=ancestor::article');
    assert.match(await heparinRow.innerText(), /1200 U\/h.*已泵入 20 U.*¥0\.18/s);
    await heparin.click();
    await rows.locator('#dPlus').click();
    await rows.getByRole('button', { name: /调整 肝素 泵速至 1300 U\/h/ }).click();
    assert.match(await contents.innerText(), /已完成泵入时段.*1200 U\/h.*20 U.*¥0\.18/s);
    await heparin.click();
    await rows.getByRole('button', { name: '暂停泵入', exact: true }).click();
    assert.match(await heparinRow.innerText(), /已暂停.*1300 U\/h.*已泵入 20 U/s);
    assert.match(await bedside.innerText(), /肝素.*已暂停.*1300 U\/h/s);
    await advanceHeparin();
    await heparin.click();
    await rows.getByRole('button', { name: /恢复泵入 肝素.*1300 U\/h/ }).click();
    assert.match(await heparinRow.innerText(), /持续泵入.*1300 U\/h.*已泵入 20 U/s);
    await heparinRow.getByRole('button', { name: '凝血复查', exact: true }).click();
    assert.equal(await rows.getByText('凝血功能', { exact: true }).isVisible(), true);
    await closeSheet();
    await openOperationGroup(page, 'respiratory');
    await choose('氯胺酮镇静镇痛');
    assert.match(await rows.locator('#dGo').innerText(), /氯胺酮 1mg\/kg（共 [\d.]+ mg）/);
    await rows.locator('#dGo').click();
    assert.equal(await rows.getByText('胸腔闭式引流', { exact: true }).isVisible(), true);
    await choose('氯胺酮诱导');
    await rows.locator('#drugBack').click();
    const ketamineOrders = await page.evaluate(() => window.__LIFE_GAME.S.given.filter(o => o.id === 'ketamine'));
    assert.equal(ketamineOrders.length, 1);
    assert.equal(ketamineOrders[0].route, '缓慢静注');
    await closeSheet();

    for (const multiplier of [1, 2]) {
      await selectDrug('生理盐水', 'nacl');
      await rows.locator(`[data-mul="${multiplier}"]`).click();
      assert.match(await rows.locator('#dGo').innerText(), new RegExp('开始静滴.*' + 500 * multiplier + ' mL.*分钟'));
      await rows.locator('#dGo').click();
      await closeSheet();
    }
    const saline = bedside.locator('li').filter({ hasText: '生理盐水' });
    assert.equal(await saline.count(), 2);
    const durations = await saline.locator('progress').evaluateAll(bars => bars.map(bar => bar.max));
    assert.ok(durations[0] > 0);
    assert.equal(durations[1], durations[0] * 2);
    for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
      await page.setViewportSize(viewport);
      const scroll = await page.locator('#infusionList').evaluate(el => {
        el.scrollTop = el.scrollHeight;
        return { extra: el.scrollHeight - el.clientHeight, top: el.scrollTop };
      });
      assert.ok(scroll.extra > 0 && scroll.top > 0, '多项输注在固定区域内滚动');
    }
    const baselineCost = await page.evaluate(() => {
      const game = window.__LIFE_GAME;
      game.startCase(window.CASEGEN.generate(2, 43, ['stemi']), true);
      game.S.stemi = 1;
      return game.S.cost;
    });
    await page.locator('#admissionIntro').click();
    await openOperationGroup(page, 'procedures');
    await choose(procedure);
    const pciState = () => page.evaluate(() => {
      const { S } = window.__LIFE_GAME;
      return [S.cost, S.reperfusionAt, S.stemi, S.actionDeductions || []];
    });
    const first = await pciState();
    assert.equal(first[0], baselineCost + 2600);
    assert.equal(first[2], 0.15);
    await page.reload();
    await enterWard(page);
    await page.evaluate(() => { window.__LIFE_GAME.S.t += 60; });
    await openOperationGroup(page, 'procedures');
    await choose(procedure);
    assert.deepEqual(await pciState(), first);
    assert.deepEqual(errors, []);
    console.log('床旁操作日志、定时输注进度、普通肝素泵药管理、刷新及床位隔离均通过。');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
