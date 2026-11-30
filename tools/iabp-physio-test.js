const assert = require('node:assert/strict');
const E = require('../prototype/engine');
const { BASE } = require('../prototype/generator');

const identity = { name: '测试患者', sex: '男', age: 45, weight: 70, height: 172 };
const weakHeart = { contractility: 0.49, vol: 4.4, svr: 25, hr: 95 };
const bed = (init = {}, tags = []) => E.create({ id: 'iabp-test', goals: [], tags, init: { ...BASE, ...init } }, identity);
const act = (S, enable = true) => assert.deepEqual(E.advancedDeviceAction(S, 'iabp', enable), { ok: true });
const status = S => E.advancedDevice(S, 'iabp');
const readings = S => E.advancedDeviceReadings(S, 'iabp');
const circulation = S => [S.co, S.map, S.do2];

// Compare the immediate effects at the same point in the underlying disease course.
{
  const S = bed(weakHeart);
  const { co, do2, map, sv, svr } = S;
  act(S);
  const full = S.co - co;
  const assisted = status(S);
  assert.equal(assisted.ratio, '1:1');
  assert.equal(assisted.synchronized, true);
  assert.ok(full > 0 && full < 1 && S.map > map && S.do2 > do2);
  assert.equal(S.sv, sv);
  assert.equal(S.svr, svr);
  const peak = Math.round(10 * (E.bp(S).dia + assisted.diastolicAugmentation)) / 10;
  assert.ok(readings(S).includes(`反搏增强压 ${peak} mmHg（辅助搏动舒张峰压）`));

  act(S, 'trial');
  assert.equal(status(S).ratio, '1:2');
  assert.equal(status(S).assistedFraction, 0.5);
  assert.ok(Math.abs((S.co - co) - full / 2) < 1e-7);
  assert.equal(status(S).diastolicAugmentation, assisted.diastolicAugmentation);
  assert.match(S.log.at(-1)[1], /操作前.*1:1.*操作后.*1:2/);

  const saved = JSON.parse(JSON.stringify({ ...S, cas: undefined }));
  const loaded = Object.assign(bed(weakHeart), saved);
  E.restorePatient(loaded);
  E.restoreCardiorespiratory(loaded, saved);
  E.restoreDischargeObservation(loaded, saved);
  assert.deepEqual(status(loaded), status(S));
  assert.deepEqual(circulation(loaded), circulation(S));

  act(loaded, 'restore');
  assert.equal(status(loaded).ratio, '1:1');
  assert.ok(Math.abs(loaded.co - co - full) < 1e-7);
  act(loaded, false);
  assert.deepEqual(circulation(loaded), [co, map, do2]);
  assert.equal(status(loaded).ratio, null);
}

{
  const response = changes => {
    const S = bed({ ...weakHeart, ...changes });
    const baseline = S.co;
    act(S);
    return { gain: S.co - baseline, ...status(S) };
  };
  const reference = response({});
  for (const changes of [{ vol: 2.3 }, { hr: 175 }, { contractility: 0.23 }]) {
    const result = response(changes);
    assert.ok(result.gain < reference.gain);
    assert.ok(result.diastolicAugmentation < reference.diastolicAugmentation);
  }
  const lowAfterload = response({ svr: 12 });
  assert.ok(lowAfterload.gain < reference.gain);
  assert.ok(lowAfterload.systolicUnloading < reference.systolicUnloading);
}

// Arrest and CPR supply no native beat to synchronize against. VA-ECMO can run alongside IABP.
{
  const S = bed({ rhythm: 'pea' });
  const control = bed({ rhythm: 'pea' });
  act(S);
  assert.deepEqual(circulation(S), circulation(control));
  assert.equal(status(S).synchronized, false);
  assert.match(readings(S), /等待自主搏动同步/);
  assert.doesNotMatch(readings(S), /反搏增强压/);
  E.ACTIONS.cpr.apply(S);
  E.ACTIONS.cpr.apply(control);
  assert.deepEqual(circulation(S), circulation(control));
  for (const patient of [S, control]) {
    assert.deepEqual(E.advancedDeviceAction(patient, 'vaEcmo', true), { ok: true });
  }
  assert.ok(S.co > 0);
  assert.deepEqual(circulation(S), circulation(control));
  assert.equal(status(S).assistedFraction, 0);
}

// Keep the chosen ratio through ventricular fibrillation and restart synchrony on real defibrillation.
{
  const S = bed({ contractility: 0.64 });
  assert.deepEqual(E.advancedDeviceAction(S, 'vaEcmo', true), { ok: true });
  act(S);
  act(S, 'trial');
  E.triggerVf(S);
  assert.equal(status(S).synchronized, false);
  assert.equal(status(S).ratio, '1:2');
  const random = Math.random;
  try {
    Math.random = () => 0;
    E.ACTIONS.defib.apply(S);
    const chargeTime = E.defibChargeRemaining(S);
    for (let i = 0; i < chargeTime; i++) E.tick(S, 1);
    E.ACTIONS.defib.apply(S);
  } finally {
    Math.random = random;
  }
  assert.equal(E.hasPulse(S), true);
  assert.equal(status(S).synchronized, true);
  assert.equal(status(S).ratio, '1:2');
  const on = S.co;
  act(S, false);
  assert.ok(S.co < on && E.advancedDevice(S, 'vaEcmo').active);
}

for (const [tag, evidence, repaired] of [
  ['aorticDissection', 'ascendingAortaDissection', 'aorticSurgeryCompletedAt'],
  ['aorticDissectionB', 'descendingAortaDissection', 'tevarCompletedAt'],
]) {
  const S = bed({ aorticDissectionLoad: 0.6 }, [tag]);
  assert.equal(E.iabpStartBlocker(S), '');
  S.diagnosticReports.push({ type: 'aorta_cta', values: { [evidence]: 1 } });
  const reason = E.iabpStartBlocker(S);
  assert.match(reason, /夹层/);
  assert.deepEqual(E.advancedDeviceAction(S, 'iabp', true), { ok: false, reason });
  assert.equal(status(S).active, false);
  assert.equal(S.cost, 0);
  S[repaired] = S.t;
  assert.equal(E.iabpStartBlocker(S), '');
}

{
  const S = bed();
  act(S);
  act(S, 'trial');
  assert.equal(E.dischargeCheck(S).circulationObservation.phase, 'active');
  assert.equal(S.circulationStableSince, null);
  assert.ok(!S.hadOxygenSupport);
  act(S, false);
  assert.equal(S.circulationStableSince, S.t);
  assert.equal(E.dischargeCheck(S).circulationObservation.remainingSeconds, 15 * 60);
}

console.log('IABP physiology OK');
