const assert = require('node:assert/strict');
const E = require('../prototype/engine');
const FINANCE = require('../prototype/finance');
const G = require('../prototype/generator');

const scenario = { id: 'iabp-discharge-test', goals: [], tags: [], init: { ...G.BASE } };
const identity = { name: '测试患者', sex: '男', age: 45, weight: 70, height: 172 };
const bed = () => E.create(scenario, identity);
const device = S => E.advancedDevice(S, 'iabp');
const action = (S, operation) => E.advancedDeviceAction(S, 'iabp', operation);
const perform = (S, operation) => assert.deepEqual(action(S, operation), { ok: true });
const reason = /主动脉内球囊反搏（IABP）球囊仍在位，取出后需重新评估/;

function reload(S) {
  const saved = JSON.parse(JSON.stringify({ ...S, cas: undefined }));
  const loaded = Object.assign(bed(), saved);
  E.restorePatient(loaded, saved);
  E.restoreCardiorespiratory(loaded, saved);
  E.restoreDischargeObservation(loaded, saved);
  return loaded;
}

{
  const S = bed();
  FINANCE.initInsurance(S, '职工医保');
  perform(S, true);
  assert.equal(action(S, true).ok, false);
  assert.equal(S.deviceSetupCost, 12000);
  E.tick(S, 24);
  assert.equal(S.deviceRunningCost, 2);
  perform(S, 'trial');

  const loaded = reload(S);
  assert.equal(device(loaded).active, true);
  assert.equal(device(loaded).trial.startedAt, 24);
  assert.deepEqual(device(loaded).trial, device(S).trial);
  E.tick(loaded, 36);
  assert.equal(device(loaded).seconds, 60);
  assert.equal(device(loaded).cost, 12005);
  assert.equal(loaded.deviceRunningCost, 5);
  assert.equal(loaded.deviceSetupCost, 12000);
  const { total, selfPayOnly, partialUpfront, eligible } = FINANCE.costSummary(loaded);
  assert.deepEqual({ total, selfPayOnly, partialUpfront, eligible },
    { total: 12005, selfPayOnly: 0, partialUpfront: 3601.50, eligible: 8403.50 });
  perform(loaded, 'restore');
  assert.equal(device(loaded).trial, undefined);
  assert.equal(loaded.deviceSetupCost, 12000);
  perform(loaded, false);
  E.tick(loaded, 60);
  assert.equal(E.advancedDeviceCost(loaded), 12005);
  assert.equal(device(S).active, true, '读档后操作独立');
}

for (const inTrial of [false, true]) {
  const S = bed();
  assert.equal(E.dischargeCheck(S).ok, true);
  perform(S, true);
  if (inTrial) perform(S, 'trial');
  assert.match(E.dischargeCheck(S).majorReasons.join('、'), reason);
  E.endCase(S, 'discharge', '测试普通出院');
  assert.equal(S.running, true);
  const outcome = E.signDischarge(S);
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.majorReasons.join('、'), reason);
  assert.equal(E.finalScore(S), 0);
  assert.equal(S.discharged, false);
  assert.equal(S.running, false);
  assert.equal(device(S).active, false);
}

{
  const S = bed();
  perform(S, true);
  perform(S, 'trial');
  perform(S, false);
  const assessment = E.dischargeCheck(S);
  assert.equal(device(S).active, false);
  assert.equal(device(S).trial, undefined);
  assert.deepEqual(assessment.majorReasons, []);
  assert.equal(assessment.circulationObservation.phase, 'observing');
  assert.equal(assessment.circulationObservation.remainingSeconds, 900);
  assert.ok(!S.hadOxygenSupport);
  for (let seconds = 0; seconds < 900; seconds++) E.tick(S, 1);
  assert.equal(E.signDischarge(S).status, 'normal');
}

console.log('IABP 计费、试撤存档及出院判定通过');
