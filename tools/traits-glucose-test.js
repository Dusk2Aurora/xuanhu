'use strict';

const assert = require('node:assert/strict');
require('../prototype/substances.js');
const T = require('../prototype/traits.js');
const G = require('../prototype/generator.js');
const E = require('../prototype/engine.js');

const identity = { name: '测试患者', sex: '男', age: 45, weight: 70, height: 172 };

function bed(id, traits = []) {
  return E.create({ ...G.generate(1, 101, [id]), traits: traits.map(T.byId) }, identity);
}

function advance(S, minutes) {
  const end = S.t + minutes * 60;
  while (S.running && S.t < end) {
    const dt = Math.min(10, end - S.t);
    E.tick(S, dt);
    G.step(S, dt, E);
  }
  assert.equal(S.t, end, S.death?.reason);
}

/* 实际给药触发体质反应后，气体交换、脉氧和氧输送一起变化。 */
for (const [trait, drug, effect] of [
  ['pcn_allergy', 'ceftriaxone', 'anaphyl'],
  ['asthma_hx', 'labetalol', 'bronchospasm'],
]) {
  const control = bed('sepsis');
  const reacted = bed('sepsis', [trait]);
  for (const S of [control, reacted]) {
    assert.ok(E.give(S, drug));
    advance(S, 2);
  }
  assert.ok(reacted[effect] > 0);
  assert.ok(reacted.spo2 < control.spo2 - 3);
  assert.ok(reacted.pao2 < control.pao2 - 10);
  assert.ok(reacted.do2 < control.do2);
}

/* 同一过敏体质对照口服青霉素、三种静脉 β-内酰胺与糖肽类。 */
for (const id of ['amoxicillin', 'ceftriaxone', 'meropenem', 'piperacillin', 'vancomycin']) {
  const S = bed('sepsis', ['pcn_allergy']);
  assert.ok(E.give(S, id));
  advance(S, 0.5);
  assert.equal((S.anaphyl || 0) > 0, id !== 'vancomycin', id);
}

/* 对照两种体质各自的反应，在同一患者上交换其顺序。 */
for (const route of ['口服', '静滴']) {
  function exposed(traits) {
    const S = bed('sepsis', traits);
    assert.ok(E.give(S, 'levofloxacin', 500, route));
    advance(S, 0.5);
    return S;
  }
  const qt = exposed(['long_qt']).qtRisk;
  const warnings = S => S.log.filter(entry => entry[2] === 'warn' && entry[1].includes('G6PD')).length;
  assert.equal(warnings(exposed(['g6pd'])), 1);
  for (const traits of [['long_qt', 'g6pd'], ['g6pd', 'long_qt']]) {
    const S = exposed(traits);
    assert.equal(S.qtRisk, qt);
    assert.equal(warnings(S), 1);
    assert.equal(S.hemolysis || 0, 0);
  }
}

/* 规范剂量不会自动确诊溶血；解热药过量按已有 24 小时暴露窗口告警。 */
for (const id of ['aspirin', 'vitamin_k', 'furosemide', 'acetaminophen']) {
  const S = bed('sepsis', ['g6pd']);
  const control = bed('sepsis');
  for (const patient of [S, control]) {
    assert.ok(E.give(patient, id));
    advance(patient, 2);
  }
  assert.equal(S.hemolysis || 0, 0, id);
  assert.equal(S.rbcMass, control.rbcMass, id);
}

{
  const S = bed('sepsis', ['g6pd']);
  const warnings = () => S.log.filter(entry => entry[2] === 'warn' && entry[1].includes('G6PD')).length;
  assert.ok(E.give(S, 'acetaminophen', 5000));
  assert.equal(warnings(), 0);
  assert.ok(E.give(S, 'paracetamol', 5000));
  assert.equal(warnings(), 1);
  assert.equal(S.hemolysis || 0, 0);
  S.t += 86400;
  assert.ok(E.give(S, 'acetaminophen', 500));
  assert.equal(warnings(), 1);
}

/* 保留旧档中已发生的急性溶血，推进同一时长时红细胞损失与分步无关。 */
{
  const patient = bed('sepsis', ['g6pd']);
  patient.hemolysis = 0.6;
  const saved = JSON.parse(JSON.stringify(patient));
  const restored = { ...saved, cas: patient.cas };
  E.restorePatient(restored);
  T.tick(patient, 720);
  for (let i = 0; i < 12; i++) T.tick(restored, 60);
  assert.ok(Math.abs(restored.hemolysis - 0.3) < 1e-10);
  assert.ok(restored.rbcMass < saved.rbcMass);
  assert.ok(Math.abs(patient.rbcMass - restored.rbcMass) < 1e-8);
}

/* 给药引起的循环骤停只记录一次，也不能把心静止变成可除颤节律。 */
{
  const S = bed('sepsis', ['long_qt']);
  const give = () => assert.ok(E.give(S, 'levofloxacin', 500, '口服'));
  give();
  assert.equal(S.rhythm, 'sinus');
  give();
  assert.equal(S.rhythm, 'vf');
  assert.equal(S.events.filter(e => e.id === 'vf').length, 1);
  assert.equal(S.arrests, 1);
  assert.equal(S.co, 0);
  S._vfMin = 2;
  give();
  assert.equal(S._vfMin, 2);
  S.rhythm = 'asystole';
  give();
  assert.equal(S.rhythm, 'asystole');
  assert.equal(S.arrests, 1);
  assert.equal(S.events.filter(e => e.id === 'vf').length, 1);
}

/* 静滴首剂触发室颤时，同一拍须保留停搏后的生命体征。 */
{
  const S = bed('sepsis', ['long_qt']);
  assert.equal(E.give(S, 'levofloxacin', 500, '口服'), 500);
  assert.equal(E.give(S, 'levofloxacin', 500, '静滴'), 500);
  assert.equal(S.rhythm, 'sinus');
  E.tick(S, 1);
  assert.equal(S.rhythm, 'vf');
  assert.equal(S.arrests, 1);
  assert.equal(S.events.find(e => e.id === 'vf')?.t, S.t);
  assert.deepEqual([S.hr, S.sv, S.co, S.rr, S.spontaneousRr, S.gcs], [0, 0, 0, 0, 0, 3]);
  assert.equal(S._vfMin, 0);
  E.tick(S, 1);
  assert.ok(S._vfMin > 0);
}

/* 过敏负荷随肾上腺素剂量有序下降，开单即停的输注没有作用。 */
{
  function allergy() {
    const S = bed('sepsis', ['pcn_allergy']);
    assert.ok(E.give(S, 'ceftriaxone'));
    advance(S, 0.5);
    return S;
  }
  const [control, tiny, small, full] = [0, 0.01, 0.1, 1].map(dose => {
    const S = allergy();
    if (dose) assert.equal(E.give(S, 'epi', dose, '静推'), dose);
    advance(S, 5);
    return S;
  });
  assert.ok(control.anaphyl > tiny.anaphyl && tiny.anaphyl > small.anaphyl && small.anaphyl > full.anaphyl);
  assert.ok(full.spo2 > small.spo2);
  advance(full, 7);
  assert.equal(full.anaphyl, 0);

  const stopped = allergy();
  assert.equal(E.give(stopped, 'epi', 1, '泵入'), 1);
  assert.ok(E.stopInfusion(stopped, stopped.pk.at(-1)));
  advance(stopped, 5);
  assert.equal(stopped.anaphyl, control.anaphyl);
}

/* 体质对各药的时程独立计算，读档后仍与肾功能因素叠加。 */
{
  const control = bed('sepsis', ['ckd']);
  const slow = bed('sepsis', ['ckd', 'slow_cyp']);
  for (const S of [control, slow]) assert.ok(E.give(S, 'diazepam'));
  assert.ok(slow.pk.at(-1).dur > control.pk.at(-1).dur);
  control.t = slow.t = 180 * 60;
  assert.ok(E.benzodiazepineExposure(slow).load > E.benzodiazepineExposure(control).load);
  const restored = { ...JSON.parse(JSON.stringify(slow)), cas: slow.cas };
  E.restorePatient(restored);
  for (const id of ['diazepam', 'lorazepam', 'clopidogrel']) {
    for (const S of [control, restored]) assert.ok(E.give(S, id));
    const reference = control.pk.at(-1).dur;
    const actual = restored.pk.at(-1).dur;
    if (id === 'diazepam') assert.equal(actual, slow.pk[0].dur);
    else assert.equal(actual, reference);
  }
  assert.equal(restored.clopidogrelResist, true);
}

/* 隔离病例内这一路糖输出，其他病程与生理进展保持一致。 */
{
  const control = bed('hhs');
  const hhs = bed('hhs');
  control.glucoseIn = 0;
  for (const oldProduction of [0, 0.05]) {
    const restored = { ...JSON.parse(JSON.stringify(hhs)), cas: hhs.cas, glucoseIn: oldProduction };
    E.restorePatient(restored);
    E.tick(restored, 10);
    const newBed = bed('hhs');
    E.tick(newBed, 10);
    assert.equal(restored.glu, newBed.glu);
  }
  advance(control, 30);
  advance(hhs, 30);
  assert.ok(hhs.glu > control.glu + 0.1);
}

console.log('过敏低氧、肾上腺素剂量、CYP2C19 慢代谢与高渗病例糖输出验证通过');
