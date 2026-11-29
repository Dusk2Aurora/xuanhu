const assert = require('node:assert/strict');
const { enterWard, gameUrl, launchBrowser } = require('./browser');

async function withWard(browser, scenario, { caseId = 'review-test', glucose = 5.3 } = {}) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.addInitScript(() => {
      const nativeFrame = window.requestAnimationFrame.bind(window);
      let simulationFrame, timestamp = 1000;
      // Keep the game's clock deterministic while leaving browser animation frames available.
      window.requestAnimationFrame = callback => {
        if (callback.name !== 'loop') return nativeFrame(callback);
        simulationFrame = callback;
        return 0;
      };
      window.advanceSimulation = (milliseconds = 250) => simulationFrame(timestamp += milliseconds);
    });
    await page.goto(gameUrl);
    await enterWard(page, { admit: true });
    await page.evaluate(({ caseId, glucose }) => {
      const game = window.__LIFE_GAME;
      const patient = (name, glu, id = 'review-test') => game.E.create({
        id, name: '病情复评测试病例', tags: [], goals: [],
        patient: { name, sex: '女', age: 40, height: 165, weight: 60 },
        init: { ...window.CASEGEN.BASE, glu },
      });
      Object.assign(game.S, patient('测试甲', glucose, caseId));
      game.beds.push({ S: patient('测试乙', 5.3) });
      window.advanceSimulation(0);
    }, { caseId, glucose });
    await scenario(page);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

async function state(page) {
  return page.evaluate(() => {
    const game = window.__LIFE_GAME;
    return {
      speedLabel: document.querySelector('#ff').textContent,
      pauseLabel: document.querySelector('#pause').textContent,
      selectedSpeed: document.querySelector('#speed [data-s][aria-pressed="true"]')?.dataset.s,
      toast: document.querySelector('#toast').textContent,
      result: document.querySelector('#conditionReviewResult')?.textContent,
      clocks: game.beds.map(bed => bed.S.t),
      reports: game.beds.map(bed => bed.S.tests.cbc?.done),
      reviewLogs: game.beds.map(bed => bed.S.log.map(row => row[1]).filter(message => /病情复评|血糖复评/.test(message))),
    };
  });
}

async function startWaiting(page, selector = '#conditionWait') {
  await page.locator('#speed [data-s="4"]').click();
  await page.locator(selector).click();
  assert.equal((await state(page)).speedLabel, '结束等待');
  assert.equal(await page.locator(selector).innerText(), '结束等待');
}

async function testBedsideMentalSigns(browser) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.addInitScript(() => {
      const nativeFrame = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = callback => callback.name === 'loop' ? 0 : nativeFrame(callback);
    });
    await page.goto(gameUrl);
    const states = page.locator('#states');
    const tag = name => states.getByRole('button', { name, exact: true });
    const admit = async (id, difficulty = 3, replace = true) => {
      await page.evaluate(({ id, difficulty, replace }) => {
        const spec = id === 'exploration' ? id : window.CASEGEN.generate(difficulty, 41, [id]);
        window.__LIFE_GAME.startCase(spec, replace, difficulty);
      }, { id, difficulty, replace });
      const intro = page.locator('#admissionIntro');
      await intro.click();
      await intro.waitFor({ state: 'detached' });
    };
    const change = values => page.evaluate(values => {
      const { S, beds, switchBed } = window.__LIFE_GAME;
      Object.assign(S, values);
      switchBed(beds.find(bed => bed.S !== S).S);
      switchBed(S);
    }, values);

    await admit('exploration');
    for (const difficulty of [3, 6, 7]) {
      await admit('seizure', difficulty, difficulty !== 3);
      assert.match(await tag('抽搐').getAttribute('title'), /持续肢体抽搐/);
      await change({ seizure: 0.12, gcs: 7 });
      assert.equal(await tag('抽搐').count(), 0);
      assert.equal(await tag('昏迷').count(), 1);
      await change({ gcs: 8 });
      assert.match(await states.innerText(), /意识障碍/);
      assert.equal(await tag('昏迷').count(), 0);
      assert.equal(await tag('谵妄').count(), 0);
      await change({ gcs: 15 });
      assert.doesNotMatch(await states.innerText(), /意识障碍|意识减退/);

      await admit(difficulty === 7 ? 'thyroid' : 'heatstroke', difficulty);
      if (difficulty === 7) {
        assert.equal(await tag('谵妄').count(), 0);
        await change({ gcs: 12 });
      }
      assert.equal(await tag('谵妄').count(), 1);
    }
    await page.reload();
    await enterWard(page);
    await tag('谵妄').click();
    assert.match(await page.locator('#detail').innerText(), /注意力难以维持.*定向混乱/);
    await page.locator('#detailX').click();
    await change({ thyroidHeatDrive: 0 });
    assert.equal(await tag('谵妄').count(), 0);

    await admit('exploration');
    assert.doesNotMatch(await states.innerText(), /抽搐|昏迷|谵妄|意识障碍|意识减退/);
    await change({ temp: 41, env: { heat: 1 }, gcs: 12 });
    assert.equal(await tag('谵妄').count(), 1);
    await change({ temp: 37, env: {}, gcs: 15 });
    assert.equal(await tag('谵妄').count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

async function assertReviewFinished(page, reason, { bed = 0, glucoseOnly = false, toastOnly = glucoseOnly } = {}) {
  const stopped = await state(page);
  assert.equal(stopped.speedLabel, '32×');
  assert.equal(stopped.pauseLabel, '暂停');
  assert.equal(stopped.selectedSpeed, '1');
  assert.match(toastOnly ? stopped.toast : stopped.result, reason);
  assert.equal(stopped.reviewLogs.flat().length, 1);
  assert.match(stopped.reviewLogs[bed][0], glucoseOnly ? /血糖复评/ : /病情复评/);
  assert.match(stopped.reviewLogs[bed][0], reason);
  if (!toastOnly) assert.ok(await page.locator('#conditionReviewResult').isVisible());
  const later = await assertClockAdvance(page, stopped, 0.4);
  assert.deepEqual(later.reviewLogs, stopped.reviewLogs);
  assert.equal(later.result, stopped.result);
  return stopped;
}

async function withGlucoseReview(browser, scenario, options = {}) {
  await withWard(browser, async page => {
    await page.locator('#opTitle').selectOption('pancreas');
    assert.match(await page.locator('#glucoseWait').innerText(), /等待血糖变化.*30 分钟/);
    await scenario(page);
  }, { glucose: 16, ...options });
}

async function assertClockAdvance(page, before, expectedSeconds) {
  await page.evaluate(() => window.advanceSimulation(420));
  const after = await state(page);
  for (const [index, seconds] of after.clocks.entries()) {
    const elapsed = seconds - before.clocks[index];
    assert.ok(Math.abs(elapsed - expectedSeconds) < 0.00001,
      `Bed ${index + 1} advanced ${elapsed} seconds, expected ${expectedSeconds}`);
  }
  return after;
}

async function testPause(browser) {
  await withWard(browser, async page => {
    const pause = page.locator('.top #pause');
    const normalSpeed = page.locator('.top #speed [data-s="1"]');
    assert.equal(await pause.innerText(), '暂停');
    const pauseBounds = await pause.boundingBox();
    const normalSpeedBounds = await normalSpeed.boundingBox();
    assert.ok(pauseBounds.x + pauseBounds.width <= normalSpeedBounds.x);

    await page.locator('#speed [data-s="4"]').click();
    await pause.click();
    const stopped = await state(page);
    assert.equal(stopped.pauseLabel, '继续');
    assert.equal(stopped.speedLabel, '32×');
    await assertClockAdvance(page, stopped, 0);

    await page.locator('#btnMenu').click();
    const menu = page.locator('#sheet');
    await menu.waitFor({ state: 'visible' });
    assert.equal(await menu.getByText(/^(?:暂停|继续（已暂停）)$/).count(), 0);
    await page.locator('#sheetClose').click();

    await pause.click();
    const resumed = await state(page);
    assert.equal(resumed.pauseLabel, '暂停');
    assert.equal(resumed.selectedSpeed, '4');
    await assertClockAdvance(page, resumed, 1.6);
  });

  for (const [run, selector] of [[withWard, '#conditionWait'], [withGlucoseReview, '#glucoseWait']]) {
    await run(browser, async page => {
      await startWaiting(page, selector);
      await page.evaluate(() => window.advanceSimulation());
      const waiting = await state(page);
      await page.locator('#pause').click();
      const stopped = await state(page);
      assert.equal(stopped.pauseLabel, '继续');
      assert.equal(stopped.speedLabel, '32×');
      assert.deepEqual(stopped.clocks, waiting.clocks);
      await assertClockAdvance(page, stopped, 0);

      await page.locator('#pause').click();
      const resumed = await state(page);
      assert.equal(resumed.pauseLabel, '暂停');
      assert.equal(resumed.selectedSpeed, '1');
      await assertClockAdvance(page, resumed, 0.4);
    });
  }
}

async function testGlucoseReview(browser) {
  await withGlucoseReview(browser, async page => {
    await startWaiting(page, '#glucoseWait');
    await page.evaluate(() => window.advanceSimulation());
    const waiting = await state(page);
    assert.equal(waiting.speedLabel, '结束等待');
    assert.ok(waiting.clocks.every(seconds => seconds > 1));
    await page.evaluate(() => {
      window.__LIFE_GAME.S.glu = 10.9;
      window.advanceSimulation();
    });
    const stopped = await assertReviewFinished(page, /血糖已进入本病例目标范围/, { glucoseOnly: true });
    assert.match(stopped.toast, /16\.0 → 10\.9 mmol\/L/);
    assert.deepEqual(stopped.clocks, waiting.clocks);
  }, { caseId: 'dka' });

  await withGlucoseReview(browser, async page => {
    await startWaiting(page, '#glucoseWait');
    await page.evaluate(() => {
      window.__LIFE_GAME.S.glu = 17.9;
      window.advanceSimulation(0);
    });
    assert.equal((await state(page)).speedLabel, '结束等待');
    await page.evaluate(() => {
      window.__LIFE_GAME.S.glu = 18;
      window.advanceSimulation();
    });
    const stopped = await assertReviewFinished(page, /血糖进一步偏离本病例目标/, { glucoseOnly: true });
    assert.match(stopped.toast, /16\.0 → 18\.0 mmol\/L/);
  });

  await withGlucoseReview(browser, async page => {
    await startWaiting(page, '#glucoseWait');
    await page.evaluate(() => {
      const { beds } = window.__LIFE_GAME;
      for (const { S } of beds) S.t += 30 * 60 - 0.2;
    });
    assert.equal((await state(page)).speedLabel, '结束等待');
    await page.evaluate(() => window.advanceSimulation());
    const stopped = await assertReviewFinished(page, /已到复评时间，血糖仍未达标/, { glucoseOnly: true });
    assert.match(stopped.toast, /已过 30 分钟/);
    assert.ok(stopped.clocks.every(seconds => Math.abs(seconds - 1800) < 0.00001));
  });

  await withGlucoseReview(browser, async page => {
    await startWaiting(page, '#glucoseWait');
    await page.evaluate(() => {
      const game = window.__LIFE_GAME;
      game.S.glu = 11.9;
      game.beds[1].S.rhythm = 'vf';
      window.advanceSimulation();
    });
    const stopped = await assertReviewFinished(page, /床位 2：室颤/, { bed: 1, toastOnly: true });
    assert.deepEqual(stopped.clocks, [0, 0]);
    assert.doesNotMatch(stopped.toast, /已进入本病例目标/);
  });

  await withGlucoseReview(browser, async page => {
    await page.evaluate(() => { window.__LIFE_GAME.beds[1].S.rhythm = 'vf'; });
    await page.locator('#glucoseWait').click();
    const refused = await state(page);
    assert.equal(refused.speedLabel, '32×');
    assert.match(refused.toast, /床位 2：心室颤动.*请先处理/);
    assert.deepEqual(refused.reviewLogs, [[], []]);
  });

  await withGlucoseReview(browser, async page => {
    await page.evaluate(() => {
      const { beds, E } = window.__LIFE_GAME;
      E.orderTest(beds[1].S, 'cbc');
      beds[1].S.tests.cbc.readyAt = 0.2;
    });
    await startWaiting(page, '#glucoseWait');
    await page.evaluate(() => window.advanceSimulation());
    const stopped = await assertReviewFinished(page, /床位 2 的血常规已回报/, { bed: 1, toastOnly: true });
    assert.deepEqual(stopped.reports, [undefined, true]);
    assert.deepEqual(stopped.clocks, [0.2, 0.2]);
    assert.equal(await page.locator('#glucoseReviewResult').isVisible(), false);
  });

  for (const selector of ['#glucoseWait', '#ff']) {
    await withGlucoseReview(browser, async page => {
      await startWaiting(page, '#glucoseWait');
      await page.locator(selector).click();
      await assertReviewFinished(page, /已手动结束等待/, { glucoseOnly: true });
    });
  }
}

async function testConditionReview(browser) {
  async function openNeuroExam(page) {
    await page.locator('#btnBody').click();
    await page.locator('#sheetList').getByText('床旁查体', { exact: true }).click();
    await page.locator('#sheetList').getByText('意识与抽搐评估', { exact: true }).click();
  }
  await withWard(browser, async page => {
    await startWaiting(page);
    await page.evaluate(() => {
      window.__LIFE_GAME.S.gcs = 9;
      window.advanceSimulation(10);
    });
    assert.match((await state(page)).result, /床位\s*1.*意识障碍/);
    await page.locator('#pause').click();
    const states = page.locator('#states');
    assert.match(await states.innerText(), /意识障碍.*GCS 9/);
    assert.doesNotMatch(await states.innerText(), /生命体征平稳/);
    await page.locator('#toast.on').waitFor({ state: 'detached' });
    assert.match(await states.innerText(), /意识障碍.*GCS 9/);
    await page.evaluate(() => { window.__LIFE_GAME.S.gcs = 15; });
    await openNeuroExam(page);
    assert.doesNotMatch(await states.innerText(), /意识障碍|意识减退/);
  });

  await withWard(browser, async page => {
    await page.evaluate(() => {
      const { S, beds, switchBed } = window.__LIFE_GAME;
      S.intake = { ...S.intake, difficulty: 6 };
      S.admissionVitals = { t: 0, gcs: 15 };
      S.gcs = 9;
      switchBed(beds[1].S);
      switchBed(S);
    });
    await page.locator('#pause').click();
    const states = page.locator('#states');
    assert.match(await states.innerText(), /意识障碍/);
    assert.doesNotMatch(await states.innerText(), /GCS|谵妄/);
    assert.match(await page.locator('[data-v="gcs"]').innerText(), /首测\D*15/);
    await openNeuroExam(page);
    assert.match(await states.innerText(), /意识障碍/);
    assert.match(await page.locator('[data-v="gcs"]').innerText(), /上次\D*9/);
    await page.locator('#detailX').click();
    await page.evaluate(() => {
      const { S, beds, switchBed } = window.__LIFE_GAME;
      S.gcs = 15;
      switchBed(beds[1].S);
      switchBed(S);
    });
    assert.doesNotMatch(await states.innerText(), /GCS|意识障碍/);
    assert.match(await page.locator('[data-v="gcs"]').innerText(), /上次\D*9/);
  });

  await withWard(browser, async page => {
    assert.equal(await page.locator('#opTitle').inputValue(), 'heart');
    assert.equal(await page.locator('.top #conditionWait').innerText(), '等病情变化');
    assert.equal(await page.evaluate(() => {
      const { E, S } = window.__LIFE_GAME;
      return E.glucoseReviewStatus(S).inTarget;
    }), true);
    await startWaiting(page);
    await page.evaluate(() => {
      window.advanceSimulation();
      window.advanceSimulation();
    });
    const waiting = await state(page);
    assert.equal(waiting.speedLabel, '结束等待', waiting.result || waiting.toast);
    assert.ok(waiting.clocks.every(seconds => seconds > 20));
    assert.deepEqual(waiting.reviewLogs, [[], []]);

    await page.evaluate(() => {
      window.__LIFE_GAME.S.gcs = 14;
      window.advanceSimulation(0);
    });
    assert.equal((await state(page)).speedLabel, '结束等待');
    await page.evaluate(() => {
      window.__LIFE_GAME.S.gcs = 13;
      window.advanceSimulation();
    });
    const stopped = await assertReviewFinished(page, /GCS|意识/);
    assert.deepEqual(stopped.clocks, waiting.clocks);
    await page.locator('#toast.on').waitFor({ state: 'detached' });
    assert.ok(await page.locator('#conditionReviewResult').isVisible());
    assert.equal((await state(page)).result, stopped.result);
    await page.locator('#btnLobby').click();
    await page.locator('#lobby [data-bed="1"]').click();
    assert.equal(await page.locator('#conditionReviewResult').isVisible(), false);
    assert.equal((await state(page)).result, '');
  });

  await withWard(browser, async page => {
    await startWaiting(page);
    await page.evaluate(() => {
      window.__LIFE_GAME.beds[1].S.hr += 25;
      window.advanceSimulation();
    });
    const stopped = await assertReviewFinished(page, /床位\s*2.*心率/, { bed: 1, toastOnly: true });
    assert.equal(stopped.result, '');
    assert.deepEqual(stopped.clocks, [0, 0]);

    await page.locator('#btnLobby').click();
    await page.locator('#lobby [data-bed="1"]').click();
    assert.equal(await page.evaluate(() => window.__LIFE_GAME.activeIdx), 1);
    assert.equal(await page.locator('#conditionReviewResult').isVisible(), false);
    assert.equal((await state(page)).result, '');
  });

  await withWard(browser, async page => {
    await startWaiting(page);
    await page.evaluate(() => {
      window.__LIFE_GAME.S.glu = 10.9;
      window.advanceSimulation();
    });
    const stopped = await assertReviewFinished(page, /血糖/);
    assert.match(stopped.result, /10\.9/);
  }, { caseId: 'dka', glucose: 16 });

  await withWard(browser, async page => {
    await startWaiting(page);
    await page.evaluate(() => {
      const { S, beds } = window.__LIFE_GAME;
      S.gcs = 13;
      beds[1].S.rhythm = 'vf';
      window.advanceSimulation();
    });
    const stopped = await assertReviewFinished(page, /床位\s*2.*室颤/, { bed: 1, toastOnly: true });
    assert.deepEqual(stopped.clocks, [0, 0]);
  });

  await withWard(browser, async page => {
    await page.evaluate(() => { window.__LIFE_GAME.beds[1].S.rhythm = 'vf'; });
    await page.locator('#conditionWait').click();
    const refused = await state(page);
    assert.equal(refused.speedLabel, '32×');
    assert.match(refused.toast, /床位\s*2.*心室颤动.*请先处理/);
    assert.deepEqual(refused.reviewLogs, [[], []]);
  });

  await withWard(browser, async page => {
    await page.evaluate(() => {
      const { beds, E } = window.__LIFE_GAME;
      E.orderTest(beds[1].S, 'cbc');
      beds[1].S.tests.cbc.readyAt = 0.2;
    });
    await startWaiting(page);
    await page.evaluate(() => window.advanceSimulation());
    const stopped = await assertReviewFinished(page, /床位\s*2.*血常规.*回报/, { bed: 1, toastOnly: true });
    assert.deepEqual(stopped.reports, [undefined, true]);
    assert.deepEqual(stopped.clocks, [0.2, 0.2]);
    assert.equal(await page.locator('#conditionReviewResult').isVisible(), false);
  });

  for (const selector of ['#conditionWait', '#ff']) {
    await withWard(browser, async page => {
      await startWaiting(page);
      await page.locator(selector).click();
      await assertReviewFinished(page, /手动.*结束/);
    });
  }

  await withWard(browser, async page => {
    await startWaiting(page);
    const limit = 6 * 60 * 60;
    // Set both clocks without changing patient physiology to isolate the time limit.
    await page.evaluate(() => {
      for (const { S } of window.__LIFE_GAME.beds) S.t = 30 * 60;
      window.advanceSimulation(0);
    });
    assert.equal((await state(page)).speedLabel, '结束等待');
    await page.evaluate(seconds => {
      for (const { S } of window.__LIFE_GAME.beds) S.t = seconds - 0.2;
      window.advanceSimulation(0);
    }, limit);
    assert.equal((await state(page)).speedLabel, '结束等待');
    await page.evaluate(() => window.advanceSimulation());
    const stopped = await assertReviewFinished(page, /6\s*(?:个模拟)?小时.*未见明显病情变化/);
    assert.ok(stopped.clocks.every(seconds => Math.abs(seconds - limit) < 0.00001));
  });
}

async function testEmergencyAlerts(browser) {
  const warning = '病情恶化预警：组织氧输送不足，请尽快复评';
  const critical = '病情危急：组织氧输送不足，请立即评估与处置';
  for (const mode of ['speed', 'ward', 'steady']) {
    await withWard(browser, async page => {
      if (mode === 'speed') await page.locator('#ff').click();
      if (mode === 'ward') await startWaiting(page);
      if (mode === 'steady') {
        await page.evaluate(() => window.__LIFE_GAME.S.tags.push('hhs'));
        await page.locator('#btnMenu').click();
        await page.locator('#sheet.on').getByText('稳定期留观快进', { exact: true }).click();
        assert.equal((await state(page)).speedLabel, '结束留观');
      }
      await page.evaluate(message => {
        const { beds, E } = window.__LIFE_GAME;
        const patient = beds[1].S;
        const tick = E.tick;
        window.emergencyFixture = { id: 'dysoxia', phase: 'warning', since: 0.2, message };
        E.tick = (bed, seconds) => {
          tick(bed, seconds);
          if (bed === patient) bed.criticalCondition = window.emergencyFixture;
        };
        window.advanceSimulation(420);
      }, warning);

      const stopped = await state(page);
      assert.deepEqual(stopped.clocks, [0.2, 0.2]);
      assert.equal(stopped.selectedSpeed, '1');
      assert.equal(stopped.pauseLabel, '暂停');
      assert.equal(stopped.speedLabel, '32×');
      assert.ok(stopped.toast.includes('床位 2：' + warning));
      await assertClockAdvance(page, stopped, 0.4);

      if (mode === 'speed') {
        await page.locator('#ff').click();
        const continued = await assertClockAdvance(page, await state(page), 13.4);
        assert.equal(continued.selectedSpeed, '32');
        await page.evaluate(message => {
          window.emergencyFixture = { ...window.emergencyFixture, phase: 'critical', phaseSince: 0.4, message };
          window.advanceSimulation(420);
        }, critical);
        const upgraded = await state(page);
        assert.ok(Math.abs(upgraded.clocks[1] - continued.clocks[1] - 0.2) < 0.00001);
        assert.equal(upgraded.selectedSpeed, '1');
        assert.ok(upgraded.toast.includes('床位 2：' + critical));

        await page.locator('#ff').click();
        await page.evaluate(message => {
          window.emergencyFixture = { ...window.emergencyFixture, phaseSince: 30.4, message };
          window.advanceSimulation(420);
        }, critical);
        const renewed = await state(page);
        assert.ok(Math.abs(renewed.clocks[1] - upgraded.clocks[1] - 0.2) < 0.00001);
        assert.equal(renewed.selectedSpeed, '1');
        assert.ok(renewed.toast.includes('床位 2：' + critical));

        await page.locator('#bedBar').click();
        const bed = page.locator('#sheet.on').getByRole('button', { name: /床位 2/ });
        assert.match(await bed.innerText(), /危急/);
        assert.doesNotMatch(await bed.innerText(), /复查|复测/);
        assert.ok(!(await bed.innerText()).includes('请立即'));
        await bed.click();
        assert.equal(await page.locator('#bedEmergency').isVisible(), false);
        assert.doesNotMatch(await page.locator('#states').innerText(), /复查|复测|生命体征平稳/);
        await page.evaluate(() => {
          const { E, S } = window.__LIFE_GAME;
          const snapshot = E.snapshot;
          E.snapshot = patient => {
            const s = snapshot(patient);
            return patient === S ? { ...s, sys: 78, map: 54 } : s;
          };
          window.advanceSimulation(420);
        });
        assert.equal(await page.locator('#bedEmergency').innerText(), '危急 · 低血压 · 收缩压 78 mmHg');
        await page.evaluate(() => {
          const patient = window.__LIFE_GAME.S;
          patient.diff = 7;
          if (patient.intake) patient.intake.difficulty = 7;
          window.emergencyFixture = { id: 'hypogly', phase: 'warning', since: 31, reason: '持续严重低血糖', message: '持续严重低血糖' };
          window.advanceSimulation(420);
        });
        assert.equal(await page.locator('#bedEmergency').isVisible(), false);
        assert.doesNotMatch(await page.locator('#states').innerText(), /复测|低血糖/);
        assert.match((await state(page)).toast, /复测床旁血糖/);
        await page.evaluate(() => {
          window.emergencyFixture = null;
          window.advanceSimulation(420);
        });
        assert.equal(await page.locator('#bedEmergency').isVisible(), false);
      }
    }, { glucose: mode === 'steady' ? 16 : 5.3 });
  }
}

async function testArrestRhythmChange(browser) {
  await withWard(browser, async page => {
    await page.evaluate(() => {
      window.__LIFE_GAME.beds[1].S.rhythm = 'pea';
      window.advanceSimulation(420);
    });
    assert.match((await state(page)).toast, /床位 2：有组织心电活动，患者无反应，请立即检查中央脉搏/);
    await page.locator('#ff').click();
    await page.evaluate(() => {
      window.__LIFE_GAME.beds[1].S.rhythm = 'vf';
      window.advanceSimulation(420);
    });
    const stopped = await state(page);
    assert.deepEqual(stopped.clocks, [0, 0]);
    assert.equal(stopped.selectedSpeed, '1');
    assert.match(stopped.toast, /床位 2：室颤/);
  });
}

async function testArrestPerfusionRelapse(browser) {
  await withWard(browser, async page => {
    await page.evaluate(() => {
      const { beds, E } = window.__LIFE_GAME;
      const patient = beds[1].S;
      patient.rhythm = 'asystole';
      patient.asystoleInsult = 4.1;
      if (!E.advancedDeviceAction(patient, 'vaEcmo', true).ok) throw Error('VA-ECMO 启动失败');
      window.advanceSimulation();
    });
    assert.match((await state(page)).toast, /床位 2：心静止/);
    await page.locator('#ff').click();
    await page.evaluate(() => {
      for (let i = 0; i < 3; i++) window.advanceSimulation(500);
    });
    const supported = await state(page);
    assert.equal(supported.selectedSpeed, '32');
    await page.evaluate(() => {
      const { beds, E } = window.__LIFE_GAME;
      if (!E.advancedDeviceAction(beds[1].S, 'vaEcmo', false).ok) throw Error('VA-ECMO 停机失败');
      window.advanceSimulation(500);
    });
    const alerted = await state(page);
    assert.match(alerted.toast, /床位 2：灌注再次恶化/);
    assert.equal(alerted.selectedSpeed, '1');
    assert.ok(alerted.clocks.every((t, i) => Math.abs(t - supported.clocks[i] - 0.2) < 1e-7));
    await page.locator('#ff').click();
    const continued = await assertClockAdvance(page, alerted, 13.4);
    assert.equal(continued.selectedSpeed, '32');
  });
}

async function testBackgroundDeaths(browser) {
  await withWard(browser, async page => {
    await page.locator('#ff').click();
    await page.evaluate(() => {
      const { beds, E } = window.__LIFE_GAME;
      const first = beds[1].S;
      const second = E.create('dka', { name: '测试丙' });
      beds.push({ S: second });
      const tick = E.tick;
      E.tick = (bed, seconds) => {
        tick(bed, seconds);
        if (bed === first || bed === second) {
          E.endCase(bed, 'death', '循环衰竭（持续严重低灌注）', { underlyingCause: '心脏压塞' });
        }
      };
      window.advanceSimulation(420);
    });
    const stopped = await state(page);
    assert.deepEqual(stopped.clocks, [0.2]);
    assert.equal(stopped.selectedSpeed, '1');
    assert.match(stopped.toast, /床位 2 · 测试乙 · 死亡/);
    assert.match(stopped.toast, /床位 3 · 测试丙 · 死亡/);

    const records = () => page.evaluate(() => JSON.parse(localStorage.getItem('life.records')));
    const results = await records();
    assert.equal(results.length, 2);
    assert.equal(new Set(results.map(record => record.recordId)).size, 2);
    for (const record of results) {
      assert.equal(record.死因, '循环衰竭（持续严重低灌注）');
      assert.equal(record.基础病因, '心脏压塞');
    }
    await page.reload();
    assert.deepEqual((await state(page)).clocks, [0.2]);
    assert.deepEqual(await records(), results);
  });
}

async function main() {
  const browser = await launchBrowser();
  try {
    await testBedsideMentalSigns(browser);
    await testPause(browser);
    await testGlucoseReview(browser);
    await testConditionReview(browser);
    await testEmergencyAlerts(browser);
    await testArrestRhythmChange(browser);
    await testArrestPerfusionRelapse(browser);
    await testBackgroundDeaths(browser);
    console.log('pause, glucose, condition review, emergency alerts and background death UI passed');
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
