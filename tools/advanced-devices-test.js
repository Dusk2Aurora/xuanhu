const assert = require('node:assert/strict');
const E = require('../prototype/engine');
const FINANCE = require('../prototype/finance');
const CASEGEN = require('../prototype/generator');
const SUB = require('../prototype/substances');
const PE_INTERVENTION = require('../prototype/pe-intervention');

const identity = { name: '测试患者', sex: '男', age: 45, weight: 70, height: 172 };
const scenario = (init = {}, tags = []) => ({ id: 'advanced-device-test', goals: [], tags, init: { ...CASEGEN.BASE, ...init } });
const bed = (init, tags) => E.create(scenario(init, tags), identity);
const act = (S, id, enable = true) => assert.deepEqual(E.advancedDeviceAction(S, id, enable), { ok: true });
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-7, `${actual} ≈ ${expected}`);

// 低于 3 L/min 的 VA 回路仍可在个体床位提供充分灌注。
{
  const S = bed({ rhythm: 'pea', vol: 3.45 });
  act(S, 'vaEcmo');
  for (let i = 0; i < 5100; i++) E.tick(S, 0.2);
  assert.ok(S.co < 3 && S.map >= 45 && S.do2 >= S.do2Crit);
  assert.ok(S.asystoleInsult < 0.1 && S.arrestMyocardialBurden === 0);
  assert.ok(E.give(S, 'epi', 1, '静推') > 0);
  run(S, 90);
  assert.equal(S.rhythm, 'sinus');
}

{
  const draw = Math.random;
  try {
    const weak = bed({ rhythm: 'vf', contractility: 0.1 });
    act(weak, 'vaEcmo');
    Math.random = () => 0;
    E.ACTIONS.defib.apply(weak);
    run(weak, E.defibChargeRemaining(weak));
    E.ACTIONS.defib.apply(weak);
    assert.equal(weak.arrestMyocardialBurden, 0);
    assert.equal(weak.rhythm, 'pea');
    assert.match(weak.events.at(-1).text ?? weak.log.at(-1)[1], /维持 VA-ECMO/);

    for (const [joules, seconds] of [[120, 5], [150, 7], [200, 10]]) {
      const S = bed({ rhythm: 'pulseless_vt' });
      act(S, 'vaEcmo');
      assert.equal(S.defibEnergy, 200);
      assert.ok(E.setDefibEnergy(S, joules));
      assert.equal(E.setDefibEnergy(S, 333), false);
      assert.equal(roundTrip(S).defibEnergy, joules);
      Math.random = () => 0.85;
      assert.equal(E.defibChargeRemaining(S), seconds);
      E.ACTIONS.defib.apply(S);
      assert.equal(S.lastDefibrillationAt, undefined);
      assert.equal(S.defibChargeStartedAt, 0);
      run(S, seconds - 1);
      E.ACTIONS.defib.apply(S);
      assert.equal(S.lastDefibrillationAt, undefined);
      assert.equal(E.defibChargeRemaining(S), 1);
      assert.equal(E.defibChargeRemaining(roundTrip(S)), 1);
      run(S, 1);
      assert.equal(E.defibChargeRemaining(S), 0);
      E.ACTIONS.defib.apply(S);
      assert.equal(S.lastDefibrillationAt, seconds);
      assert.equal(E.defibChargeRemaining(S), seconds);
      assert.ok(S.log.at(-1)[1].includes(joules + ' J'));
      assert.equal(E.hasPulse(S), joules === 200);
      if (!E.hasPulse(S)) {
        assert.match(S.log.at(-1)[1], /维持 VA-ECMO/);
        E.setDefibEnergy(S, 200);
        E.ACTIONS.defib.apply(S);
        assert.match(S.log.at(-1)[1], /重新充电/);
        assert.equal(E.defibChargeRemaining(S), 10);
        run(S, 10);
        Math.random = () => 0.99;
        E.ACTIONS.defib.apply(S);
        assert.equal(S.lastDefibrillationAt, seconds + 10);
        assert.equal(S.rhythm, 'pulseless_vt');
      }
    }
  } finally { Math.random = draw; }
}

function run(S, seconds) {
  for (let i = 0; i < seconds; i++) E.tick(S, 1);
  assert.equal(S.death, null);
}

function restore(S, saved) {
  const loaded = Object.assign(E.create(S.cas, identity), saved);
  E.restorePatient(loaded);
  E.restoreCardiorespiratory(loaded, saved);
  E.restoreDischargeObservation(loaded, saved);
  return loaded;
}

function roundTrip(S) {
  return restore(S, JSON.parse(JSON.stringify({ ...S, cas: undefined })));
}

{
  const first = bed();
  const second = bed();
  act(first, 'vaEcmo');
  act(first, 'crrt');
  act(first, 'eeg');
  assert.equal(E.advancedDeviceAction(first, 'vaEcmo', true).ok, false);
  assert.equal(E.advancedDeviceAction(first, 'vvEcmo', true).ok, false);
  act(second, 'vvEcmo');
  act(second, 'crrt');
  assert.equal(first.cost, 49100);
  assert.equal(second.cost, 48500);
  assert.equal(E.advancedDevice(first, 'vvEcmo').active, false);
  assert.equal(E.advancedDevice(second, 'eeg').active, false);

  for (let i = 0; i < 50; i++) E.tick(first, 0.2);
  E.tick(second, 10);
  for (const S of [first, second]) {
    close(E.advancedDevice(S, 'crrt').seconds, 10);
    close(E.advancedDevice(S, 'crrt').cost, 3500 + 450 / 360);
  }
  const { cas, ...state } = first;
  const saved = JSON.parse(JSON.stringify(state));
  const loaded = restore(first, saved);
  assert.deepEqual(E.advancedDevice(loaded, 'vaEcmo'), E.advancedDevice(first, 'vaEcmo'));
  assert.equal(loaded.cost, first.cost, '恢复进行中的器械无需再次收取启动费');
  assert.equal(E.advancedDeviceAction(loaded, 'vvEcmo', true).ok, false);
  act(loaded, 'vaEcmo', false);
  act(loaded, 'vvEcmo');
  run(loaded, 50);
  assert.equal(E.advancedDevice(first, 'vaEcmo').active, true);
  assert.equal(E.advancedDevice(second, 'vvEcmo').seconds, 10);
  close(E.advancedDevice(loaded, 'vaEcmo').cost, 45000 + 2000 / 360);
  close(E.advancedDevice(loaded, 'vvEcmo').cost, 45000 + 2000 * 50 / 3600);
  close(E.advancedDeviceCost(loaded), 94100 + (2000 + 450 + 120) / 60);
  close(E.advancedDeviceCost(loaded), loaded.cost);
  close(loaded.deviceSetupCost, 94100);
  close(loaded.deviceRunningCost, (2000 + 450 + 120) / 60);
  const billing = FINANCE.costSummary(loaded);
  assert.equal(billing.selfPayOnly, 90033.33);
  assert.equal(billing.partialUpfront, 1232.85);

  delete saved.advancedCare;
  for (const key of ['deviceCost', 'deviceSetupCost', 'deviceRunningCost', 'coverageCost']) delete saved[key];
  saved.cost = 200;
  const legacy = restore(first, saved);
  assert.equal(E.advancedDeviceCost(legacy), 0);
  assert.equal(legacy.cost, 200);
  assert.deepEqual(E.advancedDischargeBlockers(legacy), []);
  act(legacy, 'crrt');
  assert.equal(legacy.cost, 3700);
}

{
  const fields = { contractility: 0.34, rr: 8, vdvt: 0.66, pao2: 45, paco2: 67, shuntSrc: { other: 0.32 } };
  const control = bed(fields);
  const va = bed(fields);
  const vv = bed(fields);
  act(va, 'vaEcmo');
  act(vv, 'vvEcmo');
  for (const S of [control, va, vv]) run(S, 120);
  assert.ok(E.bp(va).map > E.bp(control).map + 20 && va.co > control.co + 1.5);
  close(vv.co, control.co);
  assert.equal(E.bp(vv).map, E.bp(control).map);
  for (const S of [va, vv]) {
    assert.ok(S.spo2 > control.spo2 + 15 && S.paco2 < control.paco2);
    assert.equal(S.contractility, fields.contractility);
    assert.equal(S.shuntSrc.other, fields.shuntSrc.other);
  }
  act(va, 'vaEcmo', false);
  act(vv, 'vvEcmo', false);
  assert.ok(E.bp(va).map < 65, '撤除后马上看到原有循环问题');
  assert.ok(vv.spo2 < 90, '撤除后马上看到原有氧合问题');
  assert.equal(E.dischargeCheck(va).circulationObservation.phase, 'unstable');

  const stable = bed();
  act(stable, 'vaEcmo');
  run(stable, 60);
  act(stable, 'vaEcmo', false);
  assert.match(E.dischargeCheck(stable).reasons.join('；'), /撤除 ECMO 后/);
  run(stable, 301);
  assert.equal(E.dischargeCheck(stable).circulationObservation.phase, 'observing');
  run(stable, 600);
  assert.equal(E.dischargeCheck(stable).ok, true);
}

{
  const S = bed({ contractility: 0.34, rr: 8, vdvt: 0.66, pao2: 45, paco2: 67, shuntSrc: { other: 0.32 } });
  const trialAction = (patient, operation) => E.advancedDeviceAction(patient, 'vaEcmo', operation);
  const device = patient => E.advancedDevice(patient, 'vaEcmo');
  assert.equal(trialAction(S, 'trial').ok, false);
  act(S, 'vaEcmo');
  E.tick(S, 10);
  const before = E.snapshot(S);
  const baseline = E.vaEcmoReadings(S);
  assert.deepEqual(trialAction(S, 'trial'), { ok: true });
  assert.equal(trialAction(S, 'trial').ok, false);
  assert.equal(E.advancedDeviceAction(S, 'vvEcmo', true).ok, false);
  assert.equal(device(S).active, true);
  assert.deepEqual(device(S).trial, { startedAt: S.t, baseline });
  assert.ok(S.map < before.map && S.spo2 < before.spo2 && S.do2 < before.do2);
  const log = (patient, name) => {
    const entry = patient.log.at(-1);
    assert.match(entry[1], new RegExp(`VA-ECMO ${name}.*操作前.*血氧.*心率.*末梢灌注.*操作后.*血氧.*心率.*末梢灌注`));
    assert.equal(entry[3], patient.t);
    assert.equal(entry[5], true);
  };
  log(S, '开始试撤');
  const loaded = restore(S, JSON.parse(JSON.stringify({ ...S, cas: undefined })));
  assert.deepEqual(device(loaded), device(S));
  assert.equal(E.vaEcmoReadings(loaded), E.vaEcmoReadings(S));
  E.tick(loaded, 20);
  assert.equal(loaded.t - device(loaded).trial.startedAt, 20);
  assert.equal(device(loaded).seconds, 30);
  close(device(loaded).cost, 45000 + 2000 * 30 / 3600);
  const low = E.snapshot(loaded);
  assert.deepEqual(trialAction(loaded, 'restore'), { ok: true });
  log(loaded, '结束试撤，恢复原支持');
  assert.equal(trialAction(loaded, 'restore').ok, false);
  assert.equal(device(loaded).trial, undefined);
  assert.equal(device(loaded).startedAt, device(S).startedAt);
  assert.equal(loaded.deviceSetupCost, 45000);
  assert.ok(loaded.map > low.map && loaded.spo2 > low.spo2);
  assert.deepEqual(trialAction(loaded, 'trial'), { ok: true });
  act(loaded, 'vaEcmo', false);
  log(loaded, '试撤后确认停机');
  assert.equal(device(loaded).trial, undefined);
  assert.equal(device(loaded).stoppedAt, loaded.t);
  E.tick(loaded, 10);
  close(device(loaded).cost, 45000 + 2000 * 30 / 3600);
}

{
  const id = 'vvEcmo';
  const S = bed({ contractility: 0.34, rr: 8, vdvt: 0.66, pao2: 45, paco2: 67, shuntSrc: { other: 0.32 } });
  act(S, id);
  run(S, 20);
  const { spo2, co } = S;
  assert.match(E.advancedDeviceReadings(S, id), /PaCO₂ 待查/);
  S.diagnosticReports.push({ sampledAt: 7, reportedAt: 15, values: { paco2: 65 } });
  const baseline = E.advancedDeviceReadings(S, id);
  assert.match(baseline, /PaCO₂ 65 mmHg（采样 00:00:07）/);
  act(S, id, 'trial');
  assert.ok(S.spo2 < spo2);
  close(S.co, co);
  const loaded = roundTrip(S);
  assert.deepEqual(E.advancedDevice(loaded, id).trial, { startedAt: S.t, baseline });
  run(loaded, 20);
  assert.match(E.advancedDeviceReadings(loaded, id), /PaCO₂ 65 mmHg（采样 00:00:07）/);
  const low = loaded.spo2;
  act(loaded, id, 'restore');
  assert.ok(loaded.spo2 > low);
  assert.equal(loaded.deviceSetupCost, 45000);
  act(loaded, id, 'trial');
  act(loaded, id, false);
  assert.equal(E.advancedDevice(loaded, id).active, false);
  assert.match(loaded.log.at(-1)[1], /VV-ECMO 试撤后确认停机.*操作前.*血氧.*操作后.*血氧/);
}

{
  const fields = { renalFactor: 0.2, cr: 310, bun: 19, k: 6.6, hco3: 16, interstitium: 13, vol: 5.3, lungWater: 0.4 };
  const control = bed(fields);
  const treated = bed(fields);
  act(treated, 'crrt');
  E.ACTIONS.dialysis.apply(treated);
  assert.equal(treated.dialysisUntil, -1);
  const intermittent = bed(fields);
  E.ACTIONS.dialysis.apply(intermittent);
  assert.equal(E.advancedDeviceAction(intermittent, 'crrt', true).ok, false);
  assert.equal(intermittent.cost, 0);
  for (const S of [control, treated, intermittent]) run(S, 30 * 60);
  assert.ok(treated.k < control.k - 0.5 && treated.hco3 > control.hco3 + 1);
  assert.ok(treated.cr < control.cr - 20 && treated.bun < control.bun - 1);
  assert.ok(intermittent.cr < treated.cr && intermittent.bun < treated.bun);
  assert.ok(intermittent.hco3 > control.hco3 + 1 && intermittent.hco3 < 24);
  assert.ok(intermittent.vol < treated.vol && treated.vol < control.vol);
  for (const S of [intermittent, treated]) close(S.renalFactor, fields.renalFactor);
  assert.deepEqual(E.advancedDischargeBlockers(treated), ['仍在使用 CRRT，撤除后需重新评估']);
  act(treated, 'crrt', false);
  assert.match(E.dischargeCheck(treated).reasons.join('；'), /CRRT 撤除后需连续留观 30/);

  const stable = bed();
  act(stable, 'crrt');
  run(stable, 60);
  act(stable, 'crrt', false);
  assert.equal(E.dischargeCheck(stable).ok, false);
  run(stable, 30 * 60 + 1);
  assert.equal(E.dischargeCheck(stable).ok, true);
}

{
  for (const na of [122, 154]) {
    const fields = { na, cl: 119, ca: 0.95, vol: 4, lungWater: 0.4 };
    const control = bed(fields);
    const intermittent = bed(fields);
    const continuous = bed(fields);
    E.ACTIONS.dialysis.apply(intermittent);
    act(continuous, 'crrt');
    for (const S of [control, intermittent, continuous]) E.tick(S, 60);
    for (const S of [intermittent, continuous]) {
      close(S.vol, control.vol);
      close(S.uo, control.uo);
      close(S.gfr, control.gfr);
      close(S.na - control.na, Math.sign(140 - na) * 6 / (24 * 60));
      assert.ok(S.cl < control.cl && S.ca > control.ca);
    }
    assert.ok(intermittent.cl < continuous.cl && continuous.ca < intermittent.ca);
  }
}

{
  const id = 'crrt';
  const fields = {
    renalFactor: 0.2, cr: 310, bun: 19, k: 6.6, hco3: 16, interstitium: 13, vol: 5.3, lungWater: 0.4,
    na: 129, cl: 92, ca: 1.6,
  };
  const control = bed(fields);
  const paused = bed(fields);
  act(paused, id);
  assert.match(E.advancedDeviceReadings(paused, id), /血钾 待查.*肌酐 待查/);
  act(paused, id, 'trial');
  for (const S of [control, paused]) run(S, 120);
  for (const field of ['k', 'cr', 'bun', 'hco3', 'vol', 'na', 'cl', 'ca']) close(paused[field], control[field]);
  assert.match(E.advancedDischargeBlockers(paused).join(), /CRRT/);
  assert.equal(E.advancedDevice(paused, id).seconds, 120);
  close(paused.deviceRunningCost, 15);
  const loaded = roundTrip(paused);
  assert.deepEqual(E.advancedDevice(loaded, id), E.advancedDevice(paused, id));
  act(loaded, id, 'restore');
  for (const S of [control, loaded]) run(S, 120);
  assert.ok(loaded.k < control.k && loaded.cr < control.cr && loaded.vol < control.vol && loaded.hco3 > control.hco3);
  assert.ok(loaded.na > control.na && loaded.cl > control.cl && loaded.ca < control.ca);
  assert.equal(loaded.deviceSetupCost, 3500);
  act(loaded, id, 'trial');
  act(loaded, id, false);
  assert.equal(E.advancedDevice(loaded, id).stoppedAt, loaded.t);
  assert.match(loaded.log.at(-1)[1], /CRRT 试撤后确认停机.*操作前 净化暂停.*操作后 净化已停止/);
}

{
  const spec = { ...CASEGEN.generate(2, 43, ['liverFailure']), prehospitalAccess: { type: 'piv' } };
  const S = E.create(spec, identity);
  const other = E.create(spec, identity);
  const status = E.getTpeStatus;
  assert.equal(status(S).status, 'idle');
  assert.match(E.startTpe(S).reason, /中心静脉/);
  assert.equal(S.cost, 0);
  assert.equal(E.startAccess(S, 'cvc').ok, true);
  run(S, 179);
  assert.equal(status(S).canStart, false, '置管进行中尚未建立中心通路');
  run(S, 1);
  assert.equal(E.accessState(S).lines[0].type, 'cvc');
  assert.equal(status(S).canStart, true);

  const healthy = E.create({ ...scenario(), prehospitalAccess: { type: 'cvc' } }, identity);
  assert.equal(status(healthy).canStart, false);
  assert.equal(E.startTpe(healthy).ok, false);
  assert.equal(healthy.cost, 0);
  const intermittent = roundTrip(S);
  E.ACTIONS.dialysis.apply(intermittent);
  assert.match(E.startTpe(intermittent).reason, /透析/);
  const continuous = roundTrip(S);
  act(continuous, 'crrt');
  assert.match(E.startTpe(continuous).reason, /CRRT/);

  const baselineCost = S.cost;
  const volume = S.vol;
  const initialCalcium = S.ca;
  const nativeCoag = S.coag;
  act(S, 'tpe');
  assert.equal(status(S).status, 'running');
  assert.equal(status(S).durationMinutes, 240);
  assert.equal(status(S).elapsedMinutes, 0);
  assert.equal(S.cost - baselineCost, 12000);
  assert.equal(E.advancedDeviceCost(S), 12000);
  assert.equal(FINANCE.costSummary(S).partialUpfront, 3600);
  assert.equal(S.vol, volume, '置换开机时保持等容');
  close(E.coagulation(S), nativeCoag);
  assert.equal(E.startTpe(S).ok, false);
  assert.match(E.startAccess(S, 'piv').reason, /占用中心静脉通路/);
  assert.equal(E.advancedDeviceAction(S, 'crrt', true).ok, false);
  E.ACTIONS.dialysis.apply(S);
  assert.equal(S.dialysisUntil, -1);

  run(S, 15 * 60);
  assert.equal(status(S).elapsedMinutes, 15);
  assert.ok(E.coagulation(S) > S.coag);
  assert.equal(status(other).status, 'idle');
  assert.equal(other.cost, 0);
  close(E.coagulation(other), other.coag);
  assert.equal(E.pauseTpe(S).ok, true);
  assert.equal(status(S).status, 'paused');
  assert.equal(E.accessOptions(S).find(option => option.type === 'io').enabled, false);
  const beforePause = S.plasmaFactorSupport;
  const calciumBeforePause = S.ca;
  assert.ok(calciumBeforePause < initialCalcium);
  const loaded = roundTrip(S);
  assert.deepEqual(status(loaded), status(S));
  close(loaded.plasmaFactorSupport, beforePause);
  assert.equal(loaded.cost, S.cost);
  run(loaded, 10 * 60);
  assert.equal(status(loaded).elapsedMinutes, 15);
  assert.ok(loaded.plasmaFactorSupport < beforePause, '暂停期间已送达的供体因子衰减');
  close(loaded.ca, calciumBeforePause);
  assert.equal(E.advancedDeviceAction(loaded, 'crrt', true).ok, false);
  E.ACTIONS.dialysis.apply(loaded);
  assert.equal(loaded.dialysisUntil, -1);

  assert.equal(E.resumeTpe(loaded).ok, true);
  run(loaded, 10 * 60);
  assert.equal(status(loaded).elapsedMinutes, 25);
  assert.ok(loaded.plasmaFactorSupport > beforePause);
  assert.ok(loaded.ca < calciumBeforePause);
  assert.equal(E.stopTpe(loaded).ok, true);
  const stopped = roundTrip(loaded);
  assert.equal(status(stopped).status, 'stopped');
  assert.equal(status(stopped).elapsedMinutes, 25);
  assert.equal(E.resumeTpe(stopped).ok, false);
  assert.equal(stopped.cost - baselineCost, 12000);
  assert.equal(status(stopped).baseline.t, 180);
  assert.equal(status(stopped).endReadings.t, stopped.t);
  assert.equal(E.accessOptions(stopped).find(option => option.type === 'io').enabled, true);
  act(stopped, 'crrt');
  act(stopped, 'crrt', false);
  const nextCourseCost = stopped.cost;
  assert.equal(E.startTpe(stopped).ok, true);
  assert.equal(status(stopped).elapsedMinutes, 0);
  assert.equal(stopped.cost - nextCourseCost, 12000);
  assert.equal(status(other).status, 'idle');
}

{
  const spec = { ...CASEGEN.generate(2, 43, ['liverFailure']), prehospitalAccess: { type: 'cvc' } };
  const S = E.create(spec, identity);
  const control = E.create(spec, identity);
  act(S, 'tpe');
  const initialLiverInjury = S.hepatotox;
  const preExchangeReportAt = E.orderTest(S, 'liver');
  for (let i = 0; i < 30 * 6; i++) {
    for (const patient of [S, control]) {
      E.tick(patient, 10);
      CASEGEN.step(patient, 10, E);
    }
  }
  assert.ok(S.hepatotox > initialLiverInjury, '原发肝损病程继续进展');
  close(S.hepatotox, control.hepatotox);
  close(S.hbvInjuryDrive, control.hbvInjuryDrive);
  close(S.coag, control.coag);
  assert.ok(E.coagulation(S) > E.coagulation(control));
  assert.ok(S.tpeBurdenRelief > 0);
  E.pollTests(S);
  const initialReport = E.reports(S, 'liver').at(-1);
  assert.equal(initialReport.sampledAt, 0);
  assert.equal(initialReport.reportedAt, preExchangeReportAt);
  const followUpSample = S.t;
  const followUpAt = E.orderTest(S, 'liver');
  const sampledCoag = Number(E.coagulation(S).toFixed(2));
  run(S, followUpAt - S.t);
  E.pollTests(S);
  const followUp = E.reports(S, 'liver').at(-1);
  assert.equal(followUp.sampledAt, followUpSample);
  assert.equal(followUp.reportedAt, followUpAt);
  assert.equal(followUp.values.coag, sampledCoag);
  assert.ok(followUp.values.coag > initialReport.values.coag);

  // Let the physiology engine run with a fixed liver injury while checking the four-hour timer.
  const endsAt = 240 * 60;
  while (S.t < endsAt - 0.5) E.tick(S, Math.min(10, endsAt - 0.5 - S.t));
  assert.equal(E.getTpeStatus(S).status, 'running');
  const split = roundTrip(S);
  E.tick(S, 1.25);
  E.tick(split, 0.5);
  assert.equal(E.getTpeStatus(split).status, 'completed');
  E.tick(split, 0.75);
  assert.equal(S.death, null);
  for (const patient of [S, split]) {
    const completed = E.getTpeStatus(patient);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.elapsedMinutes, 240);
    assert.equal(completed.remainingMinutes, 0);
    assert.equal(E.advancedDevice(patient, 'tpe').stoppedAt, endsAt);
    const completions = patient.log.filter(([, message]) => /血浆置换.*完成/.test(message));
    assert.deepEqual(completions.map(entry => entry[3]), [endsAt]);
    assert.equal(E.advancedDeviceCost(patient), 12000);
  }
  close(S.plasmaFactorSupport, split.plasmaFactorSupport);
  close(S.tpeBurdenRelief, split.tpeBurdenRelief);
  close(S.ca, split.ca);
  const completed = roundTrip(S);
  const supportAtEnd = completed.plasmaFactorSupport;
  E.tick(completed, 60);
  assert.equal(E.getTpeStatus(completed).elapsedMinutes, 240);
  assert.ok(completed.plasmaFactorSupport < supportAtEnd);
  assert.equal(E.advancedDeviceCost(completed), 12000);
}

{
  const spec = { ...CASEGEN.generate(2, 43, ['liverFailure']), prehospitalAccess: { type: 'cvc' } };
  const S = E.create(spec, identity);
  S.hepatotox = 0.96;
  S.coag = 0.25;
  S._liverMin = 29.5;
  act(S, 'tpe');
  assert.equal(S._liverMin, 29.5);
  E.tick(S, 29);
  assert.ok(E.coagulation(S) > S.coag);
  assert.equal(S.death, null);
  E.tick(S, 2);
  assert.equal(S.criticalCondition?.id, 'liver');
  assert.equal(S.criticalCondition?.phase, 'warning');
  assert.equal(S.criticalCondition.deadline, null);
  run(S, 130);
  assert.ok(S._liverMin > 30 && S.map >= 65 && S.sao2 >= 0.9);
  assert.equal(S.running, true);
  assert.equal(E.advancedDevice(S, 'tpe').active, true);
  assert.equal(E.advancedDeviceCost(S), 12000);
}

{
  const scenarios = ['highK', 'aki', 'bph'];
  const advance = (S, minutes) => {
    for (let step = 0; step < minutes * 6; step++) {
      E.tick(S, 10);
      CASEGEN.step(S, 10, E);
    }
    assert.equal(S.death, null);
  };
  for (const id of scenarios) {
    const spec = CASEGEN.generate(2, 43, [id]);
    const control = E.create(spec, identity);
    const intermittent = E.create(spec, identity);
    const continuous = E.create(spec, identity);
    E.ACTIONS.dialysis.apply(intermittent);
    act(continuous, 'crrt');
    for (const S of [control, intermittent, continuous]) advance(S, 30);
    assert.ok(intermittent.k < continuous.k && continuous.k < control.k - 0.5, id);
    if (id === 'highK') {
      const expectedEnd = intermittent.dialysisUntil;
      E.ACTIONS.dialysis.apply(intermittent);
      assert.equal(intermittent.dialysisUntil, expectedEnd);
      assert.match(intermittent.log.at(-1)[1], /预计还需 150 分钟/);
      advance(intermittent, 150);
      const postDialysis = intermittent.k;
      assert.ok(postDialysis < 5.5);
      advance(intermittent, 30);
      assert.ok(intermittent.k > postDialysis + 0.2);
      assert.equal(intermittent.log.filter(([, text]) => text.includes('血液透析已结束')).length, 1);
    }
  }
}

{
  const fields = { renalFactor: 0.25, hco3: 16, cr: 310, bun: 19, na: 128, cl: 113, ca: 1.5 };
  const control = bed(fields);
  const intermittent = bed(fields);
  const continuous = bed(fields);
  const advanceTo = (S, minutes) => {
    while (S.t < minutes * 60) E.tick(S, Math.min(10, minutes * 60 - S.t));
    assert.equal(S.death, null);
  };
  for (const S of [control, intermittent, continuous]) advanceTo(S, 215);
  E.ACTIONS.dialysis.apply(intermittent);
  act(continuous, 'crrt');
  for (const S of [control, intermittent, continuous]) advanceTo(S, 395);
  for (const S of [intermittent, continuous]) {
    assert.ok(S.hco3 > control.hco3 + 6 && S.hco3 <= 24);
  }
  act(continuous, 'crrt', false);

  for (const S of [control, intermittent, continuous]) advanceTo(S, 443);
  E.ACTIONS.dialysis.apply(intermittent);
  act(continuous, 'crrt');
  advanceTo(intermittent, 533);
  const loaded = roundTrip(intermittent);
  assert.equal(loaded.dialysisUntil, 623 * 60);
  for (const S of [control, intermittent, continuous, loaded]) advanceTo(S, 623);
  assert.ok(intermittent.hco3 > control.hco3 + 6 && intermittent.hco3 <= 24);
  assert.ok(intermittent.ph < 7.45 && Math.abs(intermittent.hco3 - continuous.hco3) < 1);
  for (const field of ['hco3', 'ph', 'k', 'cr', 'bun', 'na', 'cl', 'ca']) close(loaded[field], intermittent[field]);
  for (const S of [intermittent, loaded]) {
    assert.deepEqual(S.log.filter(([, text]) => text.includes('血液透析已结束')).map(entry => entry[3]),
      [395 * 60, 623 * 60]);
  }
}

{
  const spec = CASEGEN.generate(7, 43, ['dabigatranBleed']);
  const make = () => {
    const S = E.create(spec, identity);
    E.setBleedingRate(S, 'bleed', 0);
    return S;
  };
  const control = make();
  const intermittent = make();
  const continuous = make();
  const paused = make();
  E.ACTIONS.dialysis.apply(intermittent);
  act(continuous, 'crrt');
  act(paused, 'crrt');
  act(paused, 'crrt', 'trial');
  const patients = [control, intermittent, continuous, paused];
  for (const S of patients) {
    for (let i = 0; i < 180; i++) {
      E.tick(S, 10);
      CASEGEN.step(S, 10, E);
    }
    assert.equal(S.death, null);
    E.orderTest(S, 'coag');
  }
  close(paused.dabigatranLoad, control.dabigatranLoad);
  close(intermittent.dabigatranLoad / control.dabigatranLoad, Math.exp(-Math.LN2 * 30 / 240));
  close(continuous.dabigatranLoad / control.dabigatranLoad, Math.exp(-Math.LN2 * 30 / 3600));
  assert.ok(intermittent.coag > continuous.coag && continuous.coag > control.coag);
  for (const S of patients) {
    run(S, E.TESTS.coag.min * 60);
    E.pollTests(S);
  }
  const thrombinTime = S => E.reports(S, 'coag').at(-1).values.thrombinTime;
  assert.equal(thrombinTime(paused), thrombinTime(control));
  assert.ok(thrombinTime(intermittent) < thrombinTime(continuous) && thrombinTime(continuous) < thrombinTime(control));
}

{
  const S = bed({ cl: 118, ca: 0.95 });
  const retention = Math.exp(-Math.LN2 * (20 / 60) / 90);
  S.dialysisUntil = 20;
  E.tick(S, 30);
  close(S.cl, 103 + (118 - 103) * retention);
  close(S.ca, 1.2 + (0.95 - 1.2) * retention);
  E.tick(S, 30);
  close(S.cl, 103 + (118 - 103) * retention);
  close(S.ca, 1.2 + (0.95 - 1.2) * retention);
}

{
  const stopped = bed({ cl: 118 }, ['aki']);
  const ongoing = bed({ cl: 118 }, ['aki']);
  for (const S of [stopped, ongoing]) {
    E.ACTIONS.dialysis.apply(S);
    S.cost += E.ACTIONS.dialysis.cost;
    E.tick(S, 60);
  }
  const scheduledEnd = stopped.dialysisUntil;
  const stoppedAt = stopped.t;
  assert.equal(E.stopDialysis(stopped), true);
  assert.equal(stopped.dialysisUntil, stoppedAt);
  assert.equal(stopped.cost, 1800);
  const entry = stopped.log.at(-1);
  assert.match(entry[1], /血液透析已提前终止.*复查电解质、酸碱及肾功能.*血钾反跳/);
  assert.equal(entry[3], stoppedAt);
  assert.equal(E.stopDialysis(stopped), false);
  assert.equal(stopped.log.at(-1), entry);

  const loaded = roundTrip(stopped);
  assert.equal(loaded.dialysisUntil, stoppedAt);
  assert.equal(E.dialysisStartBlocker(loaded), '');
  const review = E.dischargeCheck(loaded);
  assert.match(review.reasons.join('；'), /透析后需连续留观 30/);
  assert.equal(review.observationEndsAt, stoppedAt + 30 * 60);
  const chloride = loaded.cl;
  E.tick(loaded, 60);
  E.tick(ongoing, 60);
  close(loaded.cl, chloride);
  assert.ok(ongoing.cl < loaded.cl);
  assert.equal(E.dischargeCheck(loaded).observationEndsAt, stoppedAt + 30 * 60);
  while (loaded.t < scheduledEnd) E.tick(loaded, 60);
  assert.equal(loaded.log.filter(([, message]) => message.includes('血液透析已结束')).length, 0);
  act(loaded, 'crrt');

  const immediate = bed({}, ['aki']);
  E.ACTIONS.dialysis.apply(immediate);
  assert.equal(E.stopDialysis(immediate), true);
  assert.match(E.dischargeCheck(roundTrip(immediate)).reasons.join('；'), /透析后需连续留观 30/);

  const other = bed();
  E.ACTIONS.dialysis.apply(other);
  assert.equal(E.stopDialysis(other), true);
  assert.equal(E.dischargeCheck(other).observationEndsAt, null);
}

{
  const S = bed({ renalFactor: 0.2, cr: 310, k: 4.5, hco3: 19, kProd: 0.16 });
  act(S, 'crrt');
  act(S, 'crrt', 'trial');
  const sampledAt = S.t;
  E.orderTest(S, 'bmp');
  run(S, 35 * 60);
  E.pollTests(S);
  const report = E.reports(S, 'bmp').at(-1);
  assert.equal(report.sampledAt, sampledAt);
  assert.equal(report.reportedAt, sampledAt + 35 * 60);
  assert.equal(report.values.k, 4.5);
  assert.ok(S.k > report.values.k + 0.3);
  assert.match(E.advancedDeviceReadings(S, 'crrt'), /净化暂停.*血钾 4.5 mmol\/L（采样 00:00:00）/);
  E.orderTest(S, 'poct_abg');
  run(S, 2 * 60);
  E.pollTests(S);
  const potassium = E.knownResults(S).k;
  assert.equal(potassium.sampledAt, report.reportedAt);
  assert.ok(potassium.value > report.values.k);
  assert.match(E.advancedDeviceReadings(S, 'crrt'), /血钾 \d\.\d mmol\/L（采样 00:35:00）/);
}

{
  const observed = bed({ seizure: 0.12 }, ['seizure']);
  const unobserved = bed({ seizure: 0.12 }, ['seizure']);
  assert.equal(E.convulsionSigns(observed), null, '查体无可见抽动');
  act(observed, 'eeg');
  assert.equal(E.eegReading(observed).status, 'collecting');
  for (const S of [observed, unobserved]) run(S, 60);
  assert.equal(E.eegReading(observed).status, 'seizure');
  assert.equal(E.eegReading(unobserved).status, 'off');
  assert.equal(observed.seizure, unobserved.seizure);
  assert.equal(observed.gcs, unobserved.gcs);
  observed.seizure = 0;
  run(observed, 1);
  assert.equal(E.eegReading(observed).lastSeizureAt, 60);
  assert.equal(E.eegReading(observed).status, 'normal');
  assert.equal(E.dischargeCheck(observed).ok, true, '单独监测可随出院结束');
  E.endCase(observed, 'discharge');
  assert.equal(observed.discharged, true);
  assert.equal(E.advancedDevice(observed, 'eeg').active, false);
  assert.equal(E.advancedDevice(observed, 'eeg').stoppedAt, 61);
}

{
  const id = 'eeg';
  const S = bed();
  act(S, id);
  run(S, 20);
  act(S, id, 'trial');
  assert.equal(E.eegReading(S).status, 'paused');
  S.seizure = 0.12;
  run(S, 70);
  assert.equal(E.eegReading(S).lastSeizureAt, null);
  const loaded = roundTrip(S);
  assert.deepEqual(E.eegReading(loaded), E.eegReading(S));
  loaded.seizure = 0;
  act(loaded, id, 'restore');
  run(loaded, 39);
  assert.equal(E.eegReading(loaded).status, 'collecting');
  run(loaded, 1);
  assert.equal(E.eegReading(loaded).status, 'normal');
  assert.equal(loaded.deviceSetupCost, 600);
  close(loaded.deviceRunningCost, 120 * 130 / 3600);
  act(loaded, id, 'trial');
  loaded.seizure = 0.12;
  act(loaded, id, false);
  assert.equal(E.eegReading(loaded).lastSeizureAt, null);
  assert.match(loaded.log.at(-1)[1], /试撤后确认停机.*操作前 试撤中.*操作后 已停止监测/);
}

{
  const S = bed({ temp: 34 });
  S.roscAt = S.t;
  S.gcs = 8;
  act(S, 'ttm');
  S.temp = 34.12;
  E.tick(S, 120);
  close(S.log.find(entry => entry[1].includes('进入维持阶段'))[3], 30);
  S.temp = 36.4625;
  act(S, 'ttm', false);
  const split = roundTrip(S);
  E.tick(S, 120);
  E.tick(split, 30);
  E.tick(split, 90);
  close(S.advancedCare.ttm.stoppedAt, 150);
  close(S.deviceRunningCost, 250 * 150 / 3600);
  close(S.deviceRunningCost, split.deviceRunningCost);
  assert.ok(S.temp > 36.5);
  close(S.temp, split.temp);
}

{
  const id = 'ttm';
  const S = bed({ temp: 34 });
  S.roscAt = S.t;
  S.gcs = 8;
  act(S, id);
  act(S, id, 'trial');
  run(S, 20);
  assert.ok(S.temp > 34, '试撤时体温按患者自身变化');
  close(S.deviceRunningCost, 250 * 20 / 3600);
  const loaded = roundTrip(S);
  assert.deepEqual(E.advancedDevice(loaded, id), E.advancedDevice(S, id));
  const warmed = loaded.temp;
  act(loaded, id, 'restore');
  assert.equal(E.advancedDevice(loaded, id).target, 34);
  run(loaded, 1);
  assert.ok(loaded.temp < warmed);
  assert.equal(loaded.deviceSetupCost, 1800);
  act(loaded, id, 'trial');
  act(loaded, id, false);
  assert.equal(E.advancedDevice(loaded, id).trial, undefined);
  assert.equal(E.advancedDevice(loaded, id).phase, 'rewarming');
  assert.match(loaded.log.at(-1)[1], /亚低温治疗 试撤后开始受控复温.*操作前 控温暂停.*操作后 受控复温中/);
  assert.equal(E.advancedDeviceAction(loaded, id, 'trial').ok, false);
}

{
  const id = 'aorticBypass';
  const S = E.create(CASEGEN.generate(7, 101, ['aorticDissection']), identity);
  E.orderTest(S, 'aorta_cta');
  E.give(S, 'labetalol');
  run(S, S.tests.aorta_cta.readyAt);
  E.pollTests(S);
  act(S, id);
  for (let i = 0; i < 1200 && !E.aorticBypassReady(S); i++) E.tick(S, 1);
  assert.equal(E.aorticBypassReady(S), true);
  act(S, id, 'trial');
  assert.match(E.advancedDeviceReadings(S, id), /控温暂停.*核心体温.*末梢灌注/);
  assert.equal(E.aorticBypassReady(S), false);
  assert.equal(E.advancedDevice(S, id).stableSeconds, 0);
  E.ACTIONS.aortic_replacement.apply(S);
  assert.equal(S.aorticSurgeryStartedAt, undefined);
  run(S, 10);
  const loaded = roundTrip(S);
  assert.deepEqual(E.advancedDevice(loaded, id), E.advancedDevice(S, id));
  act(loaded, id, 'restore');
  assert.equal(E.aorticBypassReady(loaded), false);
  for (let i = 0; i < 300 && !E.aorticBypassReady(loaded); i++) E.tick(loaded, 1);
  assert.equal(E.aorticBypassReady(loaded), true);
  E.ACTIONS.aortic_replacement.apply(loaded);
  assert.ok(Number.isFinite(loaded.aorticSurgeryStartedAt));
  assert.equal(E.advancedDeviceAction(loaded, id, 'trial').ok, false);
  assert.equal(E.advancedDeviceAction(loaded, id, false).ok, false);
  assert.equal(loaded.deviceSetupCost, 2400);
}

{
  const S = bed();
  act(S, 'vaEcmo');
  act(S, 'crrt');
  E.endCase(S, 'discharge', '测试');
  assert.equal(S.discharged, false);
  assert.equal(S.running, true);
  const outcome = E.signDischarge(S);
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.majorReasons.join('；'), /VA-ECMO.*CRRT/);
  assert.equal(S.discharged, false);
  assert.equal(S.running, false);
  assert.equal(E.advancedDevice(S, 'vaEcmo').active, false);
  const failedCost = S.cost;
  E.tick(S, 3600);
  assert.equal(S.cost, failedCost);

  const terminal = bed();
  act(terminal, 'vvEcmo');
  terminal.rhythm = 'asystole';
  terminal.asystoleInsult = 4.1;
  E.tick(terminal, 0.2);
  assert.equal(terminal.death, null);
  const deadline = terminal.arrestStartedAt + 90;
  while (terminal.t < deadline && terminal.running) E.tick(terminal, Math.min(10, deadline - terminal.t));
  assert.equal(terminal.death?.reason, '心脏骤停，复苏失败');
  close(terminal.death.t, deadline);
  close(terminal.cost, 45000 + 2000 * deadline / 3600);
  assert.equal(E.advancedDevice(terminal, 'vvEcmo').stoppedAt, deadline);
  const deathCost = terminal.cost;
  E.tick(terminal, 3600);
  assert.equal(terminal.cost, deathCost);
}

{
  const makeArrest = () => bed({ rhythm: 'asystole', asystoleInsult: 4.1 });
  const briefSupport = makeArrest();
  run(briefSupport, 70);
  act(briefSupport, 'vaEcmo');
  run(briefSupport, 15);
  const resumed = roundTrip(briefSupport);
  act(resumed, 'vaEcmo', false);
  run(resumed, 19);
  assert.equal(resumed.arrestPerfusionRelapsedAt, null, '短暂充分灌注不产生复发事件');
  E.tick(resumed, 1);
  assert.equal(resumed.death?.t, 105, '短暂有效灌注暂停原有抢救窗口，撤机后继续计时');
  assert.equal(resumed.arrestStartedAt, 0);

  const lastingSupport = makeArrest();
  run(lastingSupport, 70);
  act(lastingSupport, 'vaEcmo');
  run(lastingSupport, 120);
  assert.equal(E.hasPulse(lastingSupport), false, '体外循环持续时仍无自主循环');
  const saved = JSON.parse(JSON.stringify({ ...lastingSupport, cas: undefined }));
  const legacySave = structuredClone(saved);
  delete legacySave.arrestLowPerfusionSeconds;
  delete legacySave.arrestStablePerfusionSeconds;
  for (const S of [restore(lastingSupport, saved), restore(lastingSupport, legacySave)]) {
    act(S, 'vaEcmo', false);
    run(S, 1);
    assert.equal(S.arrestPerfusionRelapsedAt, 191);
    const next = roundTrip(S);
    assert.equal(next.arrestPerfusionRelapsedAt, 191, '读档保留灌注复发时间');
    run(S, 88);
    E.tick(S, 1);
    assert.equal(S.death?.t, 280, '持续充分灌注后撤机，保留完整抢救窗口');
    assert.equal(S.arrestStartedAt, 0);
    assert.deepEqual(S.events.filter(event => event.id === 'arrest-perfusion-relapsed').map(event => event.t), [191]);
    assert.ok(S.log.some(([, message]) => message === '循环灌注再次下降，请立即复评中央脉搏和循环支持。'));
  }

  act(lastingSupport, 'vaEcmo', false);
  const justWithdrawn = roundTrip(lastingSupport);
  run(justWithdrawn, 1);
  assert.equal(justWithdrawn.arrestPerfusionRelapsedAt, 191, '撤机后首拍前存档仍能记录低灌注复发');
  const justWithdrawnSave = JSON.parse(JSON.stringify({ ...lastingSupport, cas: undefined }));
  delete justWithdrawnSave.arrestLowPerfusionSeconds;
  delete justWithdrawnSave.arrestStablePerfusionSeconds;
  const legacyJustWithdrawn = restore(lastingSupport, justWithdrawnSave);
  run(legacyJustWithdrawn, 1);
  assert.equal(legacyJustWithdrawn.arrestPerfusionRelapsedAt, 191, '撤机前的稳定趋势可让旧档在首拍识别复发');
  run(lastingSupport, 8);
  const legacyAfterWithdrawal = JSON.parse(JSON.stringify({ ...lastingSupport, cas: undefined }));
  delete legacyAfterWithdrawal.arrestLowPerfusionSeconds;
  delete legacyAfterWithdrawal.arrestStablePerfusionSeconds;
  delete legacyAfterWithdrawal.arrestPerfusionRelapsedAt;
  const afterWithdrawal = restore(lastingSupport, legacyAfterWithdrawal);
  const sparseHistory = restore(lastingSupport, { ...structuredClone(legacyAfterWithdrawal), history: [] });
  close(afterWithdrawal.arrestLowPerfusionSeconds, 8);
  run(afterWithdrawal, 81);
  E.tick(afterWithdrawal, 1);
  assert.equal(afterWithdrawal.death?.t, 280, '撤机后保存的旧档仅计算撤机后的低灌注时间');

  run(sparseHistory, 89);
  assert.equal(sparseHistory.arrestLowPerfusionSeconds, 89, '趋势缺失的旧档保留完整抢救窗口');

  const temporaryRecovery = JSON.parse(JSON.stringify({ ...briefSupport, cas: undefined }));
  delete temporaryRecovery.arrestLowPerfusionSeconds;
  delete temporaryRecovery.arrestStablePerfusionSeconds;
  const migratedBriefSupport = restore(briefSupport, temporaryRecovery);
  assert.equal(migratedBriefSupport.arrestLowPerfusionSeconds, 59, '短暂充分灌注保留首个低灌注样本至启动支持的时长');

  const shockable = bed({ rhythm: 'pulseless_vt' });
  act(shockable, 'vaEcmo');
  E.ACTIONS.defib.apply(shockable);
  run(shockable, 35);
  act(shockable, 'vaEcmo', false);
  run(shockable, 1);
  assert.equal(shockable.arrestPerfusionRelapsedAt, 36);
  const random = Math.random;
  try {
    Math.random = () => 0;
    E.ACTIONS.defib.apply(shockable);
  } finally { Math.random = random; }
  assert.equal(shockable.rhythm, 'sinus');
  assert.equal(shockable.arrestPerfusionRelapsedAt, null, '恢复自主循环后清空复发时间');
}

{
  const toxic = bed({ tca: 0.8 });
  run(toxic, 60);
  const onset = toxic.events.find(event => event.id === 'vf').t;
  assert.equal(toxic.arrestStartedAt, onset);
  const saved = JSON.parse(JSON.stringify({ ...toxic, cas: undefined }));
  const unknownCause = { ...saved, arrestUnderlyingCause: null };
  assert.equal(restore(toxic, unknownCause).arrestUnderlyingCause, null, '新版保留发作时未确认的病因');
  delete unknownCause.arrestStartedAt;
  delete unknownCause.arrestLowPerfusionSeconds;
  delete unknownCause.arrestStablePerfusionSeconds;
  unknownCause._vfMin = 0;
  const legacy = restore(toxic, unknownCause);
  assert.equal(legacy.arrestStartedAt, onset, '旧档优先使用本次室颤的现场记录');
  const missingCause = structuredClone(unknownCause);
  delete missingCause.arrestUnderlyingCause;
  for (const [S, cause] of [[toxic, '三环类抗抑郁药过量'], [legacy, undefined], [restore(toxic, missingCause), undefined]]) {
    while (S.running && S.t < 600) E.tick(S, 1);
    assert.equal(S.death?.reason, '心脏骤停，复苏失败');
    assert.equal(S.death.underlyingCause, cause, '保留发作时记录的病因，旧档无病因记录时维持未知');
  }

  const admittedInArrest = bed({ rhythm: 'pulseless_vt', ventricularRate: 190 });
  act(admittedInArrest, 'vaEcmo');
  run(admittedInArrest, 30);
  assert.ok(admittedInArrest._vfMin * 60 < admittedInArrest.t);
  const admittedSave = JSON.parse(JSON.stringify({ ...admittedInArrest, cas: undefined }));
  delete admittedSave.arrestStartedAt;
  assert.equal(restore(admittedInArrest, admittedSave).arrestStartedAt, 0, '入院即骤停的旧档从初始病例恢复起点');
}

{
  const S = bed();
  FINANCE.initInsurance(S, '异地自费');
  S.ins.oopCap = 10000;
  S.insuranceActive = true;
  for (const [cost, points] of [[4000, 0], [5000, 0], [7500, 7.5], [10000, 15], [15000, 22.5], [20000, 30], [80000, 30]]) {
    S.cost = cost;
    assert.equal(E.scoreBreakdown(S).costAssessment.points, points);
  }
  S.insuranceActive = false;
  assert.equal(E.finalScore(S), 100, '关闭医保后即使保留了参保资料也免扣');
  S.insuranceActive = true;
  const exploration = E.create({ ...scenario(), exploration: true }, identity);
  Object.assign(exploration, { insuranceActive: true, ins: S.ins, cost: 30000 });
  assert.equal(E.finalScore(exploration), 100, '探索用药与检查可自由试验');
  S.cost = 10000;
  assert.equal(E.finalScore({ ...S, discharged: true }), 85, '用满预算实际扣 15 分，即使及时出院');
  FINANCE.initInsurance(S, '职工医保');
  const assessed = E.scoreBreakdown(S).costAssessment;
  assert.equal(assessed.selfPay, FINANCE.costSummary(S).selfPay);
  assert.equal(assessed.points, 0, '以报销后的实际自付计算');
  act(S, 'vaEcmo');
  const fab = SUB.byId('digoxinFab');
  assert.ok(E.give(S, fab.id) > 0);
  assert.equal(S.rescueDrugCost, fab.cost);
  assert.equal(E.finalScore(S), 70, '昂贵设备和药物按实际自付计入预算');

  S.clot = 0.5;
  S.hematoma = 0.2;
  S.diagnosticReports.push({ type: 'ctpa', rows: [{ label: '肺动脉', flag: '异常' }] });
  assert.deepEqual(PE_INTERVENTION.start(S), { ok: true });
  assert.equal(S.cost, 10000 + 45000 + fab.cost + PE_INTERVENTION.cost);
  assert.equal(E.finalScore(S), 70, '超过两倍预算仍封顶扣 30 分');
  S.penalties = 1;
  S.penaltyReasons = [{ label: '缺乏用药指征', count: 1 }];
  assert.equal(E.finalScore(S), 64, '评分仍执行失当用药的带教扣分');
}

console.log('高级设备：逐床状态、计费、病理效应、血浆置换、撤除评估、脑电与旧档通过');
