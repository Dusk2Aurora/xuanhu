/* Exercise the fixed teaching case through discharge and persistent records. */
const assert = require('node:assert/strict');
const { launchBrowser, gameUrl, enterWard } = require('./browser');

async function main() {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
    await page.goto(gameUrl);
    const lobby = page.locator('#lobby');
    const beds = lobby.locator('[data-bed]');
    assert.equal(await lobby.isVisible(), true);
    assert.equal(await beds.count(), 0);
    assert.match(await lobby.locator('[data-new]').innerText(), /0 \/ 4 张床在用/);
    assert.deepEqual(await page.evaluate(() => {
      const game = window.__LIFE_GAME;
      return [game.beds.length, game.S, localStorage.getItem('life.save')];
    }), [0, null, null]);
    await lobby.locator('[data-act="tutorial"]').click();
    assert.match(await page.locator('#sheet.on #sheetTitle').textContent(), /教程/);
    await page.locator('#sheetClose').click();
    assert.equal(await beds.count(), 0);
    await page.reload();
    assert.equal(await beds.count(), 0);
    await enterWard(page, { admit: true });
    const patientId = () => page.evaluate(() => window.__LIFE_GAME.S?._wardRecordId);
    const admittedId = await patientId();
    assert.ok(admittedId);
    await page.evaluate(() => {
      const save = JSON.parse(localStorage.getItem('life.save'));
      delete save.wardRevision;
      delete save.resetEpoch;
      localStorage.setItem('life.save', JSON.stringify(save));
    });
    await page.reload();
    assert.equal(await beds.count(), 1);
    assert.equal(await patientId(), admittedId);
    await enterWard(page);
    await page.locator('#btnMenu').click();
    const rows = page.locator('#sheetList .drow');
    await rows.filter({ hasText: '切换病例' }).click();
    /* 病名已匿名化：教学病例按序号列出，第 1 个是高钾血症 */
    await rows.filter({ hasText: '教学病例 1' }).click();
    const admissionCode = await page.evaluate(() => window.SHARE.make(window.__LIFE_GAME.S));
    const assessment = await page.evaluate(() => {
      const { S, E } = window.__LIFE_GAME;
      if (S.caseId !== 'hyperkalemia') throw Error('未能切换至固定病例');
      const { attempt } = E.startAccess(S, 'piv');
      E.tick(S, attempt.seconds);
      E.orderMedication(S, 'calcium', 10);
      E.orderMedication(S, 'insulin', 10);
      E.orderMedication(S, 'dextrose50', 25);
      for (let i = 0; i < 480 && S.running && !E.dischargeCheck(S).ok; i++) {
        if (S.k > 5.5 && S.t > 300) E.ACTIONS.dialysis.apply(S);
        E.tick(S, 30);
      }
      if (!E.accessState(S).available) throw Error('出院评估时应仍留有外周通路');
      return E.dischargeCheck(S);
    });
    assert.equal(assessment.ok, true, assessment.reasons.join('、'));
    const warning = page.locator('#sevOk');
    if (await warning.isVisible()) await warning.click();
    await page.locator('#btnMenu').click();
    await rows.filter({ hasText: '办理出院' }).click();
    await page.waitForFunction(() => window.__LIFE_GAME.beds.length === 0);
    await page.getByText('分享本例', { exact: true }).click();
    const shareCode = await page.getByLabel('本例分享码').inputValue();
    assert.match(shareCode, /^HX2-/);
    assert.equal(shareCode, admissionCode);
    await page.getByText('接诊病历', { exact: true }).click();
    assert.match(await page.locator('.case-review-body details[open]').filter({ hasText: '接诊病历' }).innerText(), /接诊首测/);
    await page.reload();
    const { records, entries } = await page.evaluate(() => ({
      records: JSON.parse(localStorage.getItem('life.records') || '[]'),
      entries: JSON.parse(localStorage.getItem('life.handbook') || '{}').entries || [],
    }));
    assert.equal(records.length, 1, '一次出院应写入一份病历');
    assert.equal(records[0].结局, '出院');
    assert.equal(records[0].结局说明, undefined);
    assert.ok(records[0].入院记录.chief.sourceLabel);
    assert.ok(Number.isFinite(records[0].入院记录.vitals.hr));
    assert.ok(entries.some(e => e.cured > 0), '手册应保存治愈记录');
    await page.locator('#lobby [data-act="records"]').click();
    await rows.first().click();
    await page.getByText('分享本例', { exact: true }).click();
    assert.equal(await page.getByLabel('本例分享码').inputValue(), shareCode);
    await page.locator('#detailX').click();
    await page.locator('#sheetClose').click();
    await page.locator('#lobby [data-act="consult"]').click();
    await page.locator('#cIn').fill(shareCode.slice(0, -1));
    await page.locator('#cParse').click();
    assert.match(await page.locator('#cPreview').innerText(), /截断/);
    assert.equal(await page.locator('#cTake').count(), 0);
    await page.locator('#cIn').fill(shareCode);
    await page.locator('#cParse').click();
    const preview = await page.locator('#cPreview').innerText();
    assert.ok(preview.includes(records[0].患者));
    assert.doesNotMatch(preview, /高钾|出院|评分|用时|处置/);
    await page.locator('#cTake').click();
    const resumed = await page.evaluate(() => {
      const { S } = window.__LIFE_GAME;
      return [S.caseId, S.patient.name, S.running, S.given?.length || 0];
    });
    assert.deepEqual(resumed, ['hyperkalemia', records[0].患者, true, 0]);
    // 真实的无脉性室速开局，经除颤与五分钟留观后沿用普通出院判定。
    await page.evaluate(() => window.__LIFE_GAME.startCase(window.CASEGEN.generate(7, 67), true, 7));
    await page.locator('#admissionIntro').click();
    const recovered = await page.evaluate(() => {
      const { E, S } = window.__LIFE_GAME;
      if (S.rhythm !== 'pulseless_vt') throw Error('病例应以无脉性室速入床');
      E.ACTIONS.cpr.apply(S);
      E.ACTIONS.defib.apply(S);
      while (S.running && E.defibChargeRemaining(S) > 0) {
        E.tick(S, 1);
        window.CASEGEN.step(S, 1, E);
      }
      const random = Math.random;
      try {
        Math.random = () => 0;
        E.ACTIONS.defib.apply(S);
      } finally { Math.random = random; }
      E.orderTest(S, 'cxr');
      for (let i = 0; i < 302; i++) {
        E.tick(S, 1);
        window.CASEGEN.step(S, 1, E);
      }
      return Number.isFinite(S.roscAt) && E.dischargeCheck(S).ok && !S.tests.cxr.done;
    });
    assert.ok(recovered);
    if (await warning.isVisible()) await warning.click();
    await page.locator('#btnMenu').click();
    await rows.filter({ hasText: '办理出院' }).click();
    await page.locator('#detail.on').getByText('复苏成功，转入监护', { exact: true }).waitFor();
    const record = await page.evaluate(() => JSON.parse(localStorage.getItem('life.records'))[0]);
    assert.equal(record.结局, '出院');
    assert.equal(record.结局说明, '复苏成功，转入监护');
    assert.deepEqual(errors, []);
    console.log('高钾教学病例通过：办理出院，刷新后保留一份病历和手册记录。');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
