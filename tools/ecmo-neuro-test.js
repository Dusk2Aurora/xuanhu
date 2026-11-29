const assert = require('node:assert/strict');
const E = require('../prototype/engine');
const G = require('../prototype/generator');

const identity = { name: '测试患者', sex: '男', age: 45, weight: 70, height: 172 };
const centralFailure = '中枢衰竭（深昏迷伴自主呼吸受抑）';

function makeArrest(init = {}) {
  const cas = { id: 'ecmo-neuro-test', goals: [], tags: [], init: { ...G.BASE, rhythm: 'asystole', asystoleInsult: 4.1, ...init } };
  return E.create(cas, identity);
}

function changeVa(S, operation = true) {
  assert.deepEqual(E.advancedDeviceAction(S, 'vaEcmo', operation), { ok: true });
}

function advance(S, seconds) {
  const end = S.t + seconds;
  while (S.running && S.t < end) E.tick(S, Math.min(10, end - S.t));
}

function roundTrip(S) {
  const saved = JSON.parse(JSON.stringify({ ...S, cas: undefined }));
  const loaded = Object.assign(E.create(S.cas, identity), saved);
  E.restorePatient(loaded, saved);
  E.restoreCardiorespiratory(loaded, saved);
  return loaded;
}

{
  const S = makeArrest();
  changeVa(S);
  advance(S, 360);
  assert.equal(E.hasPulse(S), false);
  assert.equal(S.gcs, 3);
  assert.equal(S.spontaneousRr, 0);
  assert.equal(S.criticalCourses.icp, undefined);
  assert.equal(S.death, null, '充分灌注时，骤停本身的昏迷和自主呼吸停止不会打开中枢窗口');
}

{
  const S = makeArrest({ icp: 2.2, hematoma: 0.7 });
  S.insult.icp = 22;
  advance(S, 90);
  assert.equal(S.criticalCourses.icp, undefined);
  assert.equal(S.death?.reason, '心脏骤停，复苏失败');
}

{
  const S = makeArrest({ icp: 2.2, hematoma: 0.7 });
  changeVa(S);
  advance(S, 750);
  assert.ok(S.insult.icp < 22);
  assert.equal(S.criticalCourses.icp, undefined, '先累积足够时长的严重颅内损伤');
  advance(S, 60);
  assert.equal(S.criticalCondition?.id, 'icp');
  assert.equal(S.criticalCondition?.phase, 'critical');
  assert.equal(S.arrestLowPerfusionSeconds, 0);

  const originalDeadline = S.criticalCondition.deadline;
  const loaded = roundTrip(S);
  changeVa(loaded, 'trial');
  advance(loaded, 10);
  assert.equal(loaded.criticalCourses.icp.deadline, originalDeadline + 10, '低流量时暂停已保存的中枢窗口');
  assert.equal(loaded.criticalCondition, null);
  changeVa(loaded, 'restore');

  for (const [bed, deadline] of [[S, originalDeadline], [loaded, originalDeadline + 10]]) {
    advance(bed, deadline - bed.t - 1);
    assert.equal(bed.death, null);
    assert.equal(bed.criticalCondition?.deadline, deadline);
    E.tick(bed, 1);
    assert.equal(bed.death?.t, deadline);
    assert.equal(bed.death?.reason, centralFailure);
    assert.equal(bed.death?.underlyingCause, '颅内血肿');
  }
}

{
  const S = makeArrest({ icp: 1.66, hematoma: 0.52 });
  changeVa(S);
  const ctReadyAt = E.orderTest(S, 'cthead');
  advance(S, ctReadyAt - S.t);
  E.pollTests(S);
  S.insult.icp = 22;
  E.tick(S, 1);
  assert.equal(S.criticalCondition?.id, 'icp');
  const deadline = S.criticalCondition.deadline;

  assert.ok(E.craniotomyAssessment(S).ok);
  E.ACTIONS.craniotomy.apply(S);
  assert.equal(S.hematoma, 0);
  assert.ok(S.icp < 1.2);
  advance(S, 40);
  assert.equal(S.criticalCourses.icp.deadline, null);
  advance(S, deadline + 1 - S.t);
  assert.equal(S.criticalCondition, null);
  assert.equal(S.death, null, '解除颅压后，原中枢窗口失效');
}

for (const [sodium, expectedCause] of [[140, undefined], [112, '重度低钠血症']]) {
  const S = makeArrest({ icp: 2.2, na: sodium });
  S.insult.icp = 22;
  changeVa(S);
  E.tick(S, 1);
  assert.equal(S.criticalCondition?.id, 'icp');
  advance(S, S.criticalCondition.deadline - S.t);
  assert.equal(S.death?.reason, centralFailure);
  assert.equal(S.death?.underlyingCause, expectedCause, '持续严重颅压可触发中枢衰竭，并按已有证据归因');
}

console.log('VA-ECMO 骤停期间的独立中枢窗口、灌注不足、病因纠正、死亡归因与读档通过');
