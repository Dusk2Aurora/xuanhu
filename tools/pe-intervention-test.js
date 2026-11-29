const assert = require('node:assert/strict');
const substances = require('../prototype/substances');
const G = require('../prototype/generator');
const E = require('../prototype/engine');
const procedure = require('../prototype/pe-intervention');

const bed = E.create(G.generate(3, 101, ['pe', 'tbi']));
const lysisDose = substances.byId('alteplase').dose;
function clone(patient) {
  const copy = Object.assign(E.create(patient.cas), JSON.parse(JSON.stringify({ ...patient, cas: undefined })));
  E.restorePatient(copy);
  return copy;
}
function startLysis(patient, dose = lysisDose) {
  assert.equal(E.give(patient, 'alteplase', dose), dose);
  return patient.pk.at(-1);
}
function reportCtpa(patient) {
  patient.t = E.orderTest(patient, 'ctpa');
  E.pollTests(patient);
  return E.reports(patient, 'ctpa').at(-1);
}
function advance(patient, seconds) {
  for (let elapsed = 0; elapsed < seconds; elapsed += 10) {
    const step = Math.min(10, seconds - elapsed);
    E.tick(patient, step);
    G.step(patient, step, E);
  }
}
assert.equal(procedure.start(bed).ok, false);
E.orderTest(bed, 'ctpa');
assert.equal(procedure.start(bed).ok, false, '检查待回报');
bed.t = bed.tests.ctpa.readyAt;
E.pollTests(bed);
const stable = Object.assign(clone(bed), { map: 85, hematoma: 0, bleedingSites: {}, pumps: {} });
const stableLysis = startLysis(stable);
assert.equal(procedure.start(stable).ok, false, '稳定患者刚开始溶栓，应先观察反应');
// 正常的压力读数也可能来自循环支持。只有气体交换支持的 VV-ECMO 单独作对照。
for (const [support, eligible] of [['dobutamine', true], ['vaEcmo', true], ['vvEcmo', false]]) {
  const patient = clone(stable);
  if (support === 'dobutamine') assert.ok(E.give(patient, support, 5, '泵入'));
  else assert.ok(E.advancedDeviceAction(patient, support, true).ok);
  patient.map = 85;
  const before = patient.cost;
  assert.equal(procedure.start(patient).ok, eligible, support);
  assert.equal(patient.cost - before, eligible ? procedure.cost : 0);
  assert.equal(procedure.start(patient).ok, false);
  assert.equal(patient.cost - before, eligible ? procedure.cost : 0);
}
stable.t += (stableLysis.infusionMinutes + 15) * 60;
assert.equal(procedure.start(stable).ok, false, '旧造影未反映溶栓后血栓负荷');
reportCtpa(stable);
assert.equal(procedure.start(stable).ok, true, '复评仍有显著残余血栓');
bed.map = 60;
assert.ok(E.reports(bed, 'ctpa').at(-1).rows.some(row => row.flag === '异常'));
const before = bed.cost;
assert.equal(procedure.start(bed).ok, true);
assert.equal(procedure.start(bed).ok, false);
assert.equal(bed.cost, before + procedure.cost);
assert.ok(E.dischargeCheck(bed).majorReasons.includes('肺动脉导管取栓进行中'));
const died = clone(bed);
died.t += 60;
const clotAtDeath = died.clot;
E.endCase(died, 'death', '测试介入中死亡');
assert.equal(died.peIntervention.completedAt, died.death.t);
assert.equal(procedure.status(died), '介入中止');
assert.equal(procedure.active(died), false);
assert.equal(procedure.canRequest(died), false);
assert.equal(procedure.start(died).ok, false);
assert.equal(died.cost, bed.cost);
assert.equal(procedure.billedCost(died), procedure.cost);
died.t = died.peIntervention.dueAt;
procedure.advance(died);
assert.equal(died.clot, clotAtDeath);
assert.equal(died.log.filter(row => row[1]?.includes('导管取栓中止')).length, 1);

const oldDeath = clone(bed);
oldDeath.running = false;
oldDeath.death = { t: oldDeath.t + 60 };
E.restorePatient(oldDeath);
assert.equal(oldDeath.peIntervention.completedAt, oldDeath.death.t);
assert.equal(procedure.status(oldDeath), '介入中止');

const restored = clone(bed);
advance(restored, procedure.duration - 1);
assert.equal(procedure.active(restored), true);
const beforeCompletion = restored.clot;
advance(restored, 1);
assert.equal(procedure.status(restored), '已完成');
assert.ok(restored.clot < beforeCompletion / 2);
assert.equal(procedure.start(restored).ok, false);
advance(restored, 10);
assert.equal(restored.log.filter(row => row[1]?.includes('导管取栓完成')).length, 1);
assert.equal(restored.cost, before + procedure.cost);
assert.equal(procedure.active(bed), true, '读档后操作独立');

restored.t = E.orderTest(restored, 'cthead');
E.pollTests(restored);
E.ACTIONS.craniotomy.apply(restored);
assert.equal(restored.cranied, true);
const withoutAnticoagulation = seconds => {
  restored.t += seconds;
  G.step(restored, seconds, E);
};
withoutAnticoagulation(20 * 60);
assert.ok(restored.clot > 0.25 && restored.clot < 0.50);
assert.equal(procedure.canRequest(restored), false, '仅少量残留或回升不触发再次会诊');

withoutAnticoagulation(65 * 60);
assert.ok(restored.clot >= 0.50);
assert.equal(procedure.canRequest(restored), true);
assert.match(procedure.start(restored).reason, /复查 CT/);
E.orderTest(restored, 'ctpa');
assert.match(procedure.start(restored).reason, /复查 CT/, '等待新采样回报');
restored.t = restored.tests.ctpa.readyAt;
E.pollTests(restored);
const newReport = E.reports(restored, 'ctpa').at(-1);
assert.ok(newReport.sampledAt > restored.peIntervention.completedAt);
assert.ok(newReport.values.pulmonaryClotBurden >= 0.50);
restored.map = 85;
assert.match(procedure.start(restored).reason, /循环不稳/, '开颅术后出血风险仍需结合循环指征');

const recurrence = Object.assign(clone(restored), { map: 60, cranied: false, hematoma: 0, bleedingSites: {} });
for (const [dose, stopEarly, expected] of [[1, false, false], [lysisDose * 2, true, false], [lysisDose, false, true]]) {
  const patient = clone(recurrence);
  const order = startLysis(patient, dose);
  if (stopEarly) {
    patient.t = order.t + order.infusionMinutes * 30;
    assert.equal(E.stopInfusion(patient, order), true);
    assert.equal(E.infusionProgress(patient, order).deliveredDose, lysisDose);
  }
  patient.t = order.t + order.infusionMinutes * 60;
  reportCtpa(patient);
  assert.match(procedure.start(patient).reason, /完成溶栓后复查/, '应按采样时间判断复评时机');
  patient.t = Math.max(patient.t, order.t + (order.infusionMinutes + 15) * 60);
  reportCtpa(patient);
  assert.equal(procedure.start(patient).ok, expected, '只有输完整个有效剂量疗程并复查后可再次取栓');
}
for (const [dose, expected] of [[1, false], [lysisDose, true]]) {
  const patient = clone(recurrence);
  patient.given.push({ id: 'alteplase', d: dose, t: patient.t, route: '静滴' });
  patient.t += 15 * 60;
  reportCtpa(patient);
  assert.equal(procedure.start(patient).ok, expected, '兼容旧档足量静滴记录');
}

E.give(restored, 'dobutamine', 5, '泵入');
assert.equal(E.pumpRate(restored, 'dobutamine'), 5);
const repeated = clone(restored);
const beforeRepeat = repeated.cost;
assert.equal(procedure.start(repeated).ok, true, '在强心支持下维持血压仍需评估循环');
assert.equal(repeated.peIntervention.previousSuccessAt, restored.peIntervention.completedAt);
assert.equal(repeated.cost, beforeRepeat + procedure.cost);
assert.equal(procedure.start(repeated).ok, false);
// 基础病因在骤停发生时记录，之后的治疗、转心静止和读档都不改写这段病史。
const fatalPe = E.create(G.generate(7, 43, ['pe']));
advance(fatalPe, 20 * 60);
assert.equal(fatalPe.rhythm, 'pea');
assert.equal(fatalPe.arrestUnderlyingCause, '急性肺栓塞');
const legacyPe = clone(fatalPe);
legacyPe.arrestUnderlyingCause = legacyPe.arrestMechanism;
delete legacyPe.arrestMechanism;
const legacyResume = clone(legacyPe);
E.restoreCardiorespiratory(legacyResume, legacyPe);
assert.equal(legacyResume.arrestMechanism, '循环衰竭（持续严重低灌注）');
assert.equal(legacyResume.arrestUnderlyingCause, null);
const resumedPe = clone(fatalPe);
E.restoreCardiorespiratory(resumedPe, fatalPe);
advance(resumedPe, 6 * 60);
assert.equal(resumedPe.death?.reason, '心脏骤停，复苏失败');
assert.equal(resumedPe.death.mechanism, '循环衰竭（持续严重低灌注）');
assert.equal(resumedPe.death.underlyingCause, '急性肺栓塞');

const clearedPe = E.create({ id: 'after-pe', tags: ['pe'], init: { ...G.BASE, clot: 0.12, pvr: 2.94, vol: 1.9 } });
for (let minute = 0; minute < 15 && !E.isArrest(clearedPe); minute++) {
  for (let i = 0; i < 6 && !E.isArrest(clearedPe); i++) E.tick(clearedPe, 10);
}
assert.equal(clearedPe.rhythm, 'pea');
assert.equal(clearedPe.arrestUnderlyingCause, '低血容量性休克');

console.log('介入证据、模拟时钟、收费、读档及复发后再次介入验证通过');
