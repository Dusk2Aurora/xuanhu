const assert = require('node:assert/strict');
const { gameUrl, launchBrowser, enterWard, openOperationGroup } = require('./browser');

async function main() {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ offline: true, viewport: { width: 390, height: 844 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(5000);
    await page.addInitScript(() => {
      localStorage.setItem('life.realismRules', JSON.stringify({ insurance: true }));
    });
    await page.goto(gameUrl);
    await enterWard(page, { admit: true });
    const sheet = page.locator('#sheet.on');
    const choose = name => sheet.locator('.drow .nm').filter({ hasText: new RegExp('^' + name + '$') }).click();
    const open = () => openOperationGroup(page, 'advanced');
    const game = () => page.evaluate(() => {
      const { S, E } = window.__LIFE_GAME;
      return { cost: S.deviceCost || 0, setup: S.deviceSetupCost || 0, time: S.t, status: E.advancedDevice(S, 'vaEcmo') };
    });

    await page.locator('#btnOps').click();
    const advancedGroup = sheet.locator('#sheetList > details[data-action-group="advanced"]');
    assert.match(await advancedGroup.locator('summary').textContent(), /^高级支持/);
    assert.equal(await advancedGroup.getAttribute('open'), null);
    assert.equal(await advancedGroup.getByText('VA-ECMO', { exact: true }).isVisible(), false);
    assert.equal(await sheet.locator('[data-action-group="procedures"]').getByText('VA-ECMO', { exact: true }).count(), 0);
    await advancedGroup.locator('summary').click();
    await choose('VA-ECMO');
    const quote = await sheet.innerText();
    assert.match(quote, /45000\.00/);
    assert.match(quote, /47000\.00/);
    assert.match(quote, /预计新增自付 ¥47000\.00/);
    assert.equal((await game()).cost, 0);
    await choose('确认在本床启用');
    assert.equal((await game()).status.active, true);
    await choose('返回高级支持');
    await choose('VV-ECMO');
    await choose('确认在本床启用');
    assert.ok((await game()).cost < 45010, '同床不能同时开两个 ECMO 模式或重复计开机费');
    await choose('返回高级支持');
    await choose('VA-ECMO');
    assert.match(await sheet.locator('#deviceReadings').innerText(), /血压.*血氧.*心率.*末梢灌注/);
    await choose('开始试撤');
    assert.match(await sheet.locator('#deviceTrialBaseline').innerText(), /试撤前 \d+:\d+:\d+.*末梢灌注/);
    assert.match(await sheet.locator('#deviceProgress').innerText(), /试撤中/);
    const started = await game();
    await page.locator('#sheetClose').click();
    await page.locator('#ff').click();
    await page.waitForFunction(time => window.__LIFE_GAME.S.t >= time + 10, started.time);
    await page.locator('#ff').click();
    await open();
    await choose('VA-ECMO');
    const advanced = await game();
    assert.deepEqual(advanced.status.trial, started.status.trial);
    assert.ok(advanced.status.seconds >= started.status.seconds + 10 && advanced.cost > started.cost);
    await choose('恢复原支持');
    const restored = await game();
    assert.equal(restored.setup, 45000);
    assert.equal(restored.status.trial, undefined);
    assert.equal(restored.status.startedAt, started.status.startedAt);
    await choose('开始试撤');
    const pending = (await game()).status.trial;

    await page.locator('#sheetClose').click();
    await page.evaluate(() => {
      window.__LIFE_GAME.startCase(window.CASEGEN.generate(6, 41, ['seizure']), false);
    });
    await page.locator('#admissionIntro').click();
    await open();
    await choose('VA-ECMO');
    await choose('确认在本床启用');
    assert.equal(await page.evaluate(() => window.__LIFE_GAME.beds.filter(b =>
      window.LIFE.advancedDevice(b.S, 'vaEcmo').active).length), 2);
    await choose('开始试撤');
    await choose('确认试撤后停机');
    assert.equal((await game()).status.active, false);
    await choose('返回高级支持');
    await choose('主动脉内球囊反搏（IABP）');
    assert.match(await sheet.innerText(), /12000\.00/);
    assert.match(await sheet.innerText(), /12300\.00/);
    await choose('确认置入球囊');
    assert.match(await sheet.locator('#deviceReadings').innerText(), /1[:：]1/);
    await choose('开始试撤');
    assert.match(await sheet.locator('#deviceTrialBaseline').innerText(), /1[:：]1/);
    assert.match(await sheet.locator('#deviceReadings').innerText(), /1[:：]2/);
    await choose('恢复原支持');
    assert.match(await sheet.locator('#deviceReadings').innerText(), /1[:：]1/);
    await choose('确认取出球囊');
    assert.match(await sheet.locator('#deviceProgress').innerText(), /球囊已取出/);
    for (const [name, restoreLabel, stopLabel] of [
      ['VV-ECMO', '恢复原支持', '确认试撤后停机'],
      ['CRRT', '恢复原支持', '确认试撤后停机'],
      ['持续脑电监测', '恢复脑电采集', '确认试撤后停机'],
      ['亚低温治疗', '恢复原支持', '结束试撤并受控复温'],
    ]) {
      await choose('返回高级支持');
      await choose(name);
      await choose('确认在本床启用');
      const setup = (await game()).setup;
      await choose('开始试撤');
      assert.match(await sheet.locator('#deviceTrialBaseline').innerText(), /试撤前/);
      await choose(restoreLabel);
      await choose('开始试撤');
      await choose(stopLabel);
      assert.equal((await game()).setup, setup);
    }
    await page.locator('#sheetClose').click();
    await page.reload();
    await enterWard(page);
    assert.equal(await page.evaluate(() => window.__LIFE_GAME.beds.filter(b =>
      window.LIFE.advancedDevice(b.S, 'vaEcmo').active).length), 1);
    assert.deepEqual(await page.evaluate(() => window.__LIFE_GAME.beds
      .map(b => window.LIFE.advancedDevice(b.S, 'vaEcmo').trial).find(Boolean)), pending);
    await page.evaluate(() => {
      const game = window.__LIFE_GAME;
      game.startCase(window.CASEGEN.generate(7, 101, ['aorticDissection']), true);
      game.S.t = game.E.orderTest(game.S, 'aorta_cta');
      game.E.pollTests(game.S);
    });
    await page.locator('#admissionIntro').click();
    await open();
    await choose('主动脉内球囊反搏（IABP）');
    const contraindicated = sheet.getByRole('button', { name: /确认置入球囊/ });
    assert.ok(await contraindicated.isDisabled());
    assert.match(await contraindicated.innerText(), /夹层/);
    await choose('返回高级支持');
    await choose('手术室体外循环与控温准备');
    await choose('确认在本床启用');
    await choose('开始试撤');
    assert.match(await sheet.locator('#deviceTrialBaseline').innerText(), /核心体温/);
    await choose('恢复原支持');
    await choose('开始试撤');
    await choose('结束试撤并受控复温');
    await page.locator('#sheetClose').click();
    await page.evaluate(() => {
      const game = window.__LIFE_GAME;
      game.startCase(window.CASEGEN.generateVersion(2, 13, 7, ['heatstroke']), true, 2);
    });
    await page.locator('#admissionIntro').click();
    await open();
    await choose('亚低温治疗');
    const start = sheet.getByRole('button', { name: /确认在本床启用/ });
    assert.ok(await start.isDisabled());
    assert.match(await start.textContent(), /复苏/);
    assert.equal(await sheet.getByText('高热或热射病：前往体温处置', { exact: true }).count(), 0);
    await page.locator('#sheetClose').click();
    await openOperationGroup(page, 'support');
    await choose('体温处置');
    await choose('物理降温');
    assert.equal(await page.evaluate(() => !!window.__LIFE_GAME.S.env.cooling), true);
    assert.equal(await page.evaluate(() => window.__LIFE_GAME.S.deviceSetupCost || 0), 0);

    await page.locator('#sheetClose').click();
    const liverBed = await page.evaluate(() => {
      const game = window.__LIFE_GAME;
      const spec = window.CASEGEN.generate(2, 43, ['liverFailure']);
      game.startCase({ ...spec, prehospitalAccess: { type: 'piv' } }, true);
      return game.activeIdx;
    });
    await page.locator('#admissionIntro').click();
    const openTpe = async () => {
      await open();
      await sheet.getByRole('button', { name: /^治疗性血浆置换/ }).click();
    };
    const startTpe = sheet.getByRole('button', { name: /^确认启动血浆置换/ });
    const tpeProgress = sheet.locator('#tpeProgress');
    const tpeState = () => page.evaluate(() => {
      const { S, E } = window.__LIFE_GAME;
      return { cost: S.deviceCost || 0, ...E.getTpeStatus(S) };
    });
    await openTpe();
    assert.equal(await sheet.getByText('查看本床报告', { exact: true }).count(), 0);
    await page.locator('#sheetClose').click();
    await page.locator('#btnBlood').click();
    await page.locator('#detail.on[data-view="reports"]').waitFor();
    await page.locator('#detailX').click();
    await openTpe();
    assert.match(await sheet.innerText(), /12000\.00/);
    assert.ok(await startTpe.isDisabled());
    await choose('超声引导中心静脉置管');
    await choose('确认更换');
    await page.locator('#accessProgress').waitFor();
    await page.evaluate(() => {
      const { S, E } = window.__LIFE_GAME;
      E.tick(S, E.accessRemaining(S));
    });
    await startTpe.waitFor();
    assert.ok(await startTpe.isEnabled());
    assert.equal((await tpeState()).cost, 0);
    await startTpe.click();
    assert.equal((await tpeState()).status, 'running');
    assert.equal((await tpeState()).cost, 12000);
    assert.match(await sheet.locator('#tpeBedside').innerText(), /置换前.*GCS.*MAP/);
    assert.equal(await tpeProgress.getAttribute('max'), '14400');
    await page.evaluate(() => {
      const { S, E } = window.__LIFE_GAME;
      E.tick(S, 120);
    });
    await page.waitForFunction(() => document.getElementById('tpeProgress').value >= 120);
    await choose('暂停血浆置换');
    assert.match(await sheet.locator('#tpeProgressText').innerText(), /已暂停/);
    const pausedTpe = await tpeState();
    await page.locator('#sheetClose').click();
    await page.evaluate(() => {
      const game = window.__LIFE_GAME;
      const other = game.beds.find(({ S }) => S !== game.S).S;
      game.switchBed(other);
    });
    await openTpe();
    assert.equal((await tpeState()).status, 'idle');
    assert.ok(await startTpe.isDisabled());
    await page.locator('#sheetClose').click();
    await page.evaluate(index => {
      const game = window.__LIFE_GAME;
      game.switchBed(game.beds[index].S);
    }, liverBed);
    await page.reload();
    await enterWard(page);
    await openTpe();
    assert.deepEqual(await tpeState(), pausedTpe);
    await choose('继续血浆置换');
    assert.equal((await tpeState()).status, 'running');
    await choose('确认提前结束');
    assert.match(await sheet.locator('#tpeProgressText').innerText(), /已提前结束/);
    assert.equal((await tpeState()).cost, 12000);
    assert.match(await sheet.locator('#tpeBedside').innerText(), /结束时.*GCS.*MAP/);
    await choose('确认启动新疗程');
    assert.equal((await tpeState()).cost, 24000);
    await page.locator('#sheetClose').click();
    await openOperationGroup(page, 'blood');
    const dialysis = sheet.getByRole('button', { name: /^血液透析/ });
    assert.ok(await dialysis.isDisabled());
    await page.evaluate(() => {
      const { S, E } = window.__LIFE_GAME;
      S.advancedCare.tpe.seconds = E.ADVANCED_DEVICES.tpe.durationSeconds - 1;
      E.tick(S, 1);
    });
    await page.waitForFunction(() => document.querySelector('#sheetTitle').dataset.tpeActive === 'false');
    assert.ok(await dialysis.isEnabled());

    await dialysis.click();
    const plannedEnd = await page.evaluate(() => window.__LIFE_GAME.S.dialysisUntil);
    await dialysis.click();
    await choose('继续透析');
    assert.equal(await page.evaluate(() => window.__LIFE_GAME.S.dialysisUntil), plannedEnd);
    await dialysis.click();
    await choose('确认提前终止');
    assert.equal(await page.evaluate(() => {
      const { S } = window.__LIFE_GAME;
      return S.dialysisUntil <= S.t && S.dialysisUntil >= 0;
    }), true);
    assert.doesNotMatch(await dialysis.innerText(), /提前终止/);

    assert.deepEqual(errors, []);
    console.log('高级设备试撤、暂停、恢复与停机，以及 ECMO 和血浆置换报价、跨床读档通过');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
