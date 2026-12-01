const assert = require('node:assert/strict');
const E = require('../prototype/engine');
const G = require('../prototype/generator');

const identity = { name: '测试患者', sex: '男', age: 45, weight: 70, height: 172 };
const scenario = { id: 'arrest-burden-test', tags: ['tca'], goals: [], init: { ...G.BASE, tca: 0.8 } };

function run(S, seconds) {
  for (let i = 0; i < seconds; i++) E.tick(S, 1);
  assert.equal(S.death, null);
}

function waitForVf(S) {
  const deadline = S.t + 120;
  while (E.hasPulse(S) && S.t < deadline) run(S, 1);
  assert.equal(S.rhythm, 'vf');
}

function startCase() {
  const S = E.create(scenario, identity);
  waitForVf(S);
  E.ACTIONS.intubate.apply(S);
  assert.ok(S.vent);
  E.ACTIONS.defib.apply(S);
  return S;
}

function shock(S, draw = 0) {
  assert.equal(E.defibChargeRemaining(S), 0);
  const random = Math.random;
  try {
    Math.random = () => draw;
    E.ACTIONS.defib.apply(S);
  } finally {
    Math.random = random;
  }
}

function roundTrip(S, dropBurden = false) {
  const { cas, ...state } = S;
  const saved = JSON.parse(JSON.stringify(state));
  if (dropBurden) delete saved.arrestMyocardialBurden;
  const loaded = Object.assign(E.create(cas, identity), saved);
  E.restorePatient(loaded, saved);
  E.restoreCardiorespiratory(loaded, saved);
  return loaded;
}

function startEcmo(S) {
  assert.deepEqual(E.advancedDeviceAction(S, 'vaEcmo', true), { ok: true });
}

{
  const early = startCase();
  const delayed = roundTrip(early);
  run(early, 30);
  run(delayed, 75);
  assert.ok(delayed.arrestMyocardialBurden > 2 * early.arrestMyocardialBurden, '无灌注时间越长，损伤越大');
  shock(early);
  shock(delayed);
  assert.ok(early.sv > delayed.sv, '电复律后机械恢复随累计低灌注而减弱');
}

{
  const untreated = startCase();
  const corrected = roundTrip(untreated);
  for (let i = 0; i < 3; i++) assert.ok(E.give(corrected, 'bicarb', 150, '静推') > 0);
  assert.ok(corrected.tca <= 0.45);
  for (const S of [untreated, corrected]) {
    run(S, 75);
    shock(S);
    assert.equal(S.rhythm, 'sinus');
  }
  assert.equal(untreated.arrestMyocardialBurden, corrected.arrestMyocardialBurden);
  waitForVf(untreated);
  run(corrected, 360);
  assert.equal(corrected.rhythm, 'sinus');
  assert.equal(corrected.arrests, 1, '及时控制三环类毒性后持续恢复自主循环');
  assert.ok(corrected.arrestMyocardialBurden < untreated.arrestMyocardialBurden / 2);
}

{
  const unsupported = startCase();
  const compressed = roundTrip(unsupported);
  const ecmo = roundTrip(unsupported);
  startEcmo(ecmo);

  for (let round = 0; round < 4; round++) {
    for (const S of [unsupported, compressed, ecmo]) {
      if (round > 0) waitForVf(S);
      if (S === compressed) E.ACTIONS.cpr.apply(S);
      run(S, 75);
    }
    assert.ok(unsupported.arrestMyocardialBurden > compressed.arrestMyocardialBurden);
    assert.ok(compressed.arrestMyocardialBurden > ecmo.arrestMyocardialBurden);

    if (round === 0) {
      const firstAttempt = roundTrip(unsupported);
      shock(firstAttempt, 0.30);
      assert.equal(firstAttempt.rhythm, 'sinus');
    }
    if (round === 2) {
      const thirdAttempt = roundTrip(unsupported);
      shock(thirdAttempt, 0.30);
      assert.equal(thirdAttempt.rhythm, 'vf', '相同低灌注时长和随机值下，既往损伤降低除颤成功率');
      const rescued = roundTrip(unsupported);
      const burden = rescued.arrestMyocardialBurden;
      startEcmo(rescued);
      run(rescued, 240);
      assert.equal(rescued.rhythm, 'vf', '充分体外灌注延缓室颤恶化');
      assert.ok(rescued.arrestMyocardialBurden < 0.65 * burden);
      shock(rescued);
      assert.equal(rescued.rhythm, 'sinus', '充分体外灌注后机械恢复改善');
    }

    const burdenBeforeShock = unsupported.arrestMyocardialBurden;
    const arrestedAt = unsupported.arrestStartedAt;
    for (const S of [unsupported, compressed, ecmo]) shock(S);
    assert.equal(compressed.rhythm, 'sinus');
    assert.equal(ecmo.rhythm, 'sinus');
    assert.equal(unsupported.arrestMyocardialBurden, burdenBeforeShock, '电击当下保留已有低灌注损伤');

    if (round === 0) {
      run(unsupported, 5);
      assert.ok(unsupported.arrestMyocardialBurden > 0.98 * burdenBeforeShock, '短暂自主循环只消退少量损伤');
      const loaded = roundTrip(unsupported);
      assert.equal(loaded.arrestMyocardialBurden, unsupported.arrestMyocardialBurden);
      assert.equal(loaded.arrestMyocardialRecoveryMinutes, unsupported.arrestMyocardialRecoveryMinutes);
      const legacy = roundTrip(unsupported, true);
      assert.equal(legacy.arrestMyocardialBurden, 0);
      run(legacy, 1);
      assert.equal(legacy.rhythm, 'sinus');
      const continued = structuredClone(unsupported);
      waitForVf(loaded);
      waitForVf(continued);
      assert.equal(loaded.t, continued.t);
      assert.equal(loaded.arrestMyocardialBurden, continued.arrestMyocardialBurden);
    }

    if (round < 3) {
      assert.equal(unsupported.rhythm, 'sinus');
      assert.ok(unsupported.sv < compressed.sv);
    } else {
      assert.equal(unsupported.rhythm, 'pea');
      assert.equal(E.hasPulse(unsupported), false);
      assert.equal(unsupported.arrestStartedAt, arrestedAt);
      assert.equal(unsupported.arrestUnderlyingCause, '三环类抗抑郁药过量');
      assert.equal(unsupported.arrestMechanism, '自主每搏输出严重不足');
      assert.equal(unsupported.events.at(-1).id, 'pea');
      assert.equal(unsupported.death, null);
    }
  }
  assert.equal(unsupported.arrests, compressed.arrests);
  assert.equal(unsupported.arrests, ecmo.arrests);
  assert.equal(unsupported.arrests, 4, '同次数电击后的循环结局取决于实际灌注');
}

{
  const atEnd = startCase();
  const acrossEnd = roundTrip(atEnd);
  for (const S of [atEnd, acrossEnd]) E.ACTIONS.cpr.apply(S);
  E.tick(atEnd, 120);
  const supportedBurden = atEnd.arrestMyocardialBurden;
  assert.ok(supportedBurden > 0 && supportedBurden < 1.5);
  assert.equal(atEnd.cprUntil, null);
  assert.equal(atEnd.map, 0);
  E.tick(atEnd, 30);
  E.tick(acrossEnd, 150);
  assert.ok(Math.abs(atEnd.arrestMyocardialBurden - supportedBurden - 0.5) < 1e-7);
  assert.ok(Math.abs(atEnd.arrestMyocardialBurden - acrossEnd.arrestMyocardialBurden) < 1e-7);
}

{
  // 复现三环类生成病例的长程审查，遇到室颤即在允许的间隔内除颤。
  const random = Math.random;
  try {
    const cas = G.generateVersion(7, 41, 12, ['tca']);
    for (let seed = 1; seed <= 5; seed++) {
      let draw = seed;
      Math.random = () => (draw = (Math.imul(1664525, draw) + 1013904223) >>> 0) / 4294967296;
      const S = E.create(cas, cas.patient);
      while (S.running && S.t < 2 * 3600) {
        E.tick(S, 1);
        if (!S.running) break;
        G.step(S, 1, E);
        if (S.rhythm === 'vf' && (!Number.isFinite(E.defibChargeStart(S)) || E.defibChargeRemaining(S) === 0)) {
          E.ACTIONS.defib.apply(S);
        }
      }
      const arrestRhythms = S.events.filter(event => ['vf', 'pea', 'asystole'].includes(event.id)).map(event => event.id);
      assert.ok(S.arrests > 1 && Number.isFinite(S.lastDefibrillationAt), `随机种子 ${seed} 经多轮室颤和放电`);
      // 种子 3 的最后一次室颤持续至心静止，其余种子先出现无脉电活动。
      assert.deepEqual(arrestRhythms.slice(-2), [seed === 3 ? 'vf' : 'pea', 'asystole'], `随机种子 ${seed} 的终末节律`);
      assert.equal(S.death?.underlyingCause, '三环类抗抑郁药过量');
    }
  } finally {
    Math.random = random;
  }
}

console.log('反复室颤后的低灌注累积、病因处理、循环支持、除颤与读档通过');
