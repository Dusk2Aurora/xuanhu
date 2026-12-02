const assert = require('node:assert/strict');
require('../prototype/substances.js');
const E = require('../prototype/engine.js');
const G = require('../prototype/generator.js');
const I = require('../prototype/intake.js');
const SHARE = require('../prototype/share.js');

function discover(S, chart) {
  for (const source of chart.sources.filter(source => source.available)) {
    for (const topic of chart.topics) I.ask(S, source.id, topic.id);
  }
  return I.view(S).known;
}

function clinicalCase({ genVersion, diff, init, ...spec }) {
  const { genVersion: initVersion, diff: initDifficulty, ...clinicalInit } = init;
  return JSON.parse(JSON.stringify({ ...spec, init: clinicalInit }));
}

{
  const ids = new Set(['aorticDissection','aorticDissectionB','mtxDelayed','digoxinTox','warfarinBleed',
    'dabigatranBleed','fibrinogenBleed','thyroid','myxedema','tca','atrialFibrillationRvr','avnrt',
    'completeHeartBlock','monomorphicVt','nstemi','inferiorRvMi']);
  const specialistIds = version => new Set(G.MODULES.filter(m => (m.since ?? 1) <= version &&
    G.minimumDifficulty(m, version) === 7).map(m => m.id));
  assert.deepEqual(specialistIds(13), ids);
  assert.deepEqual(specialistIds(G.VERSION), new Set([...ids, 'amnioticFluidEmbolism']));
  const v9SpecialistIds = new Set(G.MODULES.filter(m => m.since === 9).map(m => m.id));
  const seen = new Set();
  const counts = new Set();
  const biliaryTypes = new Set();
  for (const id of ids) {
    assert.throws(() => G.generate(5, 2, [id]), /难度 7/);
    assert.throws(() => G.generate(6, 2, [id]), /难度 7/);
    assert.throws(() => G.generate(6, 2, ['dka', id]), /难度 7/);
    assert.deepEqual(G.generateVersion(6, 2, 9, [id]).cases, [id]);
    if (!v9SpecialistIds.has(id)) assert.deepEqual(G.generateVersion(5, 2, 8, [id]).cases, [id]);
  }
  for (let difficulty = 1; difficulty < 7; difficulty++) {
    assert.throws(() => G.generate(difficulty, 2, ['amnioticFluidEmbolism']), /难度 7/);
  }
  for (let difficulty = 1; difficulty <= 7; difficulty++) {
    for (let seed = 0; seed < 2048; seed++) {
      const v12 = G.generateVersion(difficulty, seed, 12);
      const oldDifficulty = difficulty < 6 ? difficulty : difficulty - 1;
      const old = G.generateVersion(oldDifficulty, seed, 9);
      const v10 = G.generateVersion(difficulty, seed, 10);
      assert.equal(v12.diff, difficulty);
      assert.equal(v12.init.diff, difficulty);
      if (difficulty < 7) assert.ok(v12.cases.every(id => !ids.has(id)));
      else for (const id of v12.cases.filter(id => ids.has(id))) seen.add(id);
      if (v10.cases.some(id => v9SpecialistIds.has(id))) assert.equal(v10.cases.length, 1);
      assert.deepEqual(v10.cases, old.cases);
      assert.deepEqual(v10.patient, old.patient);
      if (difficulty >= 6) assert.deepEqual(clinicalCase(v10), clinicalCase(old));
      if (difficulty === 7 && v10.cases.some(id => ids.has(id))) {
        assert.equal(v12.cases[0], v10.cases.find(id => ids.has(id)));
        assert.equal(new Set(v12.cases).size, v12.cases.length);
        assert.ok(v12.cases.slice(1).every(id => ['hypogly', 'bph', 'asthma'].includes(id)));
        counts.add(v12.cases.length);
        if (v12.init.rhythm === 'pulseless_vt') assert.equal(v12.cases.length, 1);
      } else if (difficulty === 7 && v10.cases.includes('pancreatitis')) {
        const { biliaryType, bileDuctStoneRemoved, ...init } = v12.init;
        biliaryTypes.add(biliaryType);
        assert.equal(bileDuctStoneRemoved, false);
        assert.ok(!v12.comorbidities.includes('胆石症'));
        assert.deepEqual(clinicalCase({
          ...v12, init, complaint: v10.complaint, comorbidities: v10.comorbidities,
          admission: { ...v12.admission, background: v10.admission.background },
        }), clinicalCase(v10));
      } else {
        assert.deepEqual(clinicalCase(v12), clinicalCase(v10));
      }
    }
  }
  assert.deepEqual(seen, ids);
  assert.deepEqual(counts, new Set([1, 2, 3]));
  assert.deepEqual(biliaryTypes, new Set(['none', 'gallbladder', 'duct']));
}

for (const [id, difficulty] of [['apap', 6], ['tca', 7]]) {
  const statuses = new Set();
  for (let seed = 0; seed < 40; seed++) {
    const original = G.generateVersion(difficulty, seed, 12, [id]);
    const current = G.generateVersion(difficulty, seed, 13, [id]);
    assert.deepEqual(current.cases, original.cases);
    assert.deepEqual(current.patient, original.patient);
    assert.equal(original.init.gastricIngestions, undefined);
    const [ingestion] = current.init.gastricIngestions;
    assert.equal(ingestion.id, id);
    assert.equal(ingestion.route, '口服');
    const history = current.admission.history.find(entry => entry.moduleId === id && entry.section === 'medications');
    assert.equal(history.minutesBefore, ingestion.minutesBefore);

    const bed = E.create(current);
    const status = E.lavageAssessment(bed).status;
    assert.equal(status, ingestion.minutesBefore > 60 ? 'expired' : bed.gcs <= 12 ? 'airway' : 'ready');
    statuses.add(status);
  }
  assert.ok(statuses.has('expired'));
  assert.ok(statuses.has('airway') || statuses.has('ready'));
}

{
  for (const version of [13, G.VERSION]) {
    const original = E.create(G.generateVersion(6, 502, version));
    const parsed = SHARE.parse(SHARE.make(original));
    assert.equal(parsed.data.g, version);
    const rebuilt = SHARE.rebuild(parsed.data, E);
    assert.ok(original.gastricIngestions.some(entry => entry.id === 'apap' && entry.remaining > 0));
    assert.deepEqual(rebuilt.gastricIngestions, original.gastricIngestions);
    assert.deepEqual(rebuilt.cas.admission, original.cas.admission);
  }
}

for (const seed of [66, 76]) {
  const S = E.create(G.generate(7, seed));
  assert.ok(S.tags.includes('hypogly') && S.traits.some(t => t.id === 't2dm'));
  assert.ok(S.glu < 3.9 && S.insulinLoad > 0, '保留胰岛素暴露后的实际低血糖');
  assert.doesNotMatch(I.view(S).chief.text, /到院前大汗、反应变差/);
}

for (const module of G.MODULES) {
  for (const seed of [1, 42, 170, 457]) {
    let previousCount = Infinity;
    for (let difficulty = G.minimumDifficulty(module); difficulty <= 7; difficulty++) {
      const S = E.create(G.generate(difficulty, seed, [module.id]));
      const chart = I.view(S);
      assert.equal(chart.difficulty, difficulty);
      assert.equal(chart.chief.section, 'chief');
      assert.ok(chart.chief.text && !chart.chief.text.includes('；'), module.id);
      assert.ok(chart.chief.source !== 'patient' || S.gcs >= 13, module.id);
      assert.ok(chart.known.length <= previousCount, `${module.id}, level ${difficulty}`);
      previousCount = chart.known.length;
      if (difficulty >= 6) {
        assert.equal(chart.known.length, 0);
        const known = discover(S, chart);
        assert.ok(known.length > 0, `${module.id} must have a source for more information`);
        assert.equal(known.length, new Set(known.map(fact => fact.id)).size);
      }
    }
  }
}

for (const seed of [...Array.from({ length: 64 }, (_, index) => index + 1), 915]) {
  const fifth = G.generate(5, seed);
  const sixth = G.generate(6, seed);
  assert.equal(sixth.init.diff, 6);
  assert.equal(sixth.diff, 6);
  assert.deepEqual(sixth.init, { ...fifth.init, diff: 6 });
  assert.deepEqual(sixth.cases, fifth.cases);
  assert.deepEqual(sixth.patient, fifth.patient);
  assert.deepEqual(sixth.traits, fifth.traits);
  assert.equal(sixth.bloodType, fifth.bloodType);
  const s5 = E.create(fifth);
  const s6 = E.create(sixth);
  assert.deepEqual(I.view(s5).sources, I.view(s6).sources);
  assert.deepEqual(I.view(s5).chief, I.view(s6).chief);
  assert.ok(!I.view(s6).known.length);
  assert.ok(discover(s6, I.view(s6)).length);
}

for (const seed of [0, 1, 3]) {
  const old = E.create(G.generateVersion(6, seed, 9));
  const seventh = E.create(G.generateVersion(7, seed, 10));
  const sixth = E.create(G.generate(6, seed));
  assert.deepEqual(I.view(seventh), { ...I.view(old), difficulty: 7 });
  assert.equal(E.procedureRisk(seventh, 0.1), E.procedureRisk(old, 0.1));
  assert.ok(E.procedureRisk(sixth, 0.1) >= 0.1);
  for (let t = 0; t < 60; t += 2) {
    for (const state of [old, seventh]) {
      E.tick(state, 2);
      G.step(state, 2, E);
    }
  }
  assert.deepEqual(E.snapshot(seventh), E.snapshot(old));
}

for (const id of ['hyperkalemia', 'dka', 'bleed', 'sepsis', 'opioid']) {
  const S = E.create(id);
  I.init(S, 6);
  const chart = I.view(S);
  assert.ok(chart.chief.text);
  assert.equal(chart.known.length, 0);
  assert.ok(discover(S, chart).length, id);
}

const hypoglycemia = E.create(G.generate(6, 42, ['hypogly']));
assert.match(I.ask(hypoglycemia, 'family', 'present').evidence[0].text, /大汗.*反应变差/);
assert.match(I.ask(hypoglycemia, 'family', 'medications').evidence[0].text, /注射胰岛素后未进食/);

const pesticide = E.create(G.generate(6, 42, ['organophosphate']));
assert.match(I.ask(pesticide, 'witness', 'medications').evidence[0].text, /喷洒农药/);
assert.match(I.ask(pesticide, 'witness', 'present').evidence[0].text, /两小时后.*流涎/);
assert.match(I.ask(pesticide, 'ems', 'prehospital').evidence[0].text, /瞳孔/);

const fire = E.create(G.generate(6, 42, ['burn', 'co', 'heatstroke']));
const fireExposure = I.ask(fire, 'witness', 'medications').evidence.map(item => item.text).join('');
assert.match(fireExposure, /火场.*烟气/);
assert.match(fireExposure, /火场.*高温/);
assert.doesNotMatch(fireExposure, /燃气热水器|四小时/);

const ingestion = E.create(G.generateVersion(7, 42, 12, ['tca', 'apap']));
assert.equal(I.view(ingestion).chief.source, 'ems');
ingestion.gcs = 15;
const ingested = I.ask(ingestion, 'patient', 'medications').evidence;
assert.equal(ingested.length, 1);
assert.match(ingested[0].text, /对乙酰氨基酚和阿米替林/);
assert.equal(ingested[0].minutesBefore, 240);
const afterIngestion = I.ask(ingestion, 'patient', 'present').evidence;
assert.ok(afterIngestion.some(item => item.text.includes('口干')));
assert.ok(afterIngestion.every(item => item.minutesBefore === null));

const mixed = E.create(G.generate(6, 42, ['asthma', 'opioid', 'aki']));
assert.match(I.view(mixed).chief.text, /呼之不应/);
const mixedHandoff = I.ask(mixed, 'ems', 'prehospital').evidence.map(item => item.text).join('');
assert.match(mixedHandoff, /喘鸣/);
assert.match(mixedHandoff, /水肿/);
assert.doesNotMatch(mixedHandoff, /患者说话断续/);

const trauma = E.create(G.generate(6, 42, ['tamponade', 'tbi']));
const traumaScene = I.ask(trauma, 'witness', 'present').evidence;
assert.equal(traumaScene.find(item => item.text.includes('交通事故')).minutesBefore, null);
assert.ok(traumaScene.some(item => item.text.includes('一小时后')));

const legacyExposureCase = G.generate(6, 42, ['organophosphate']);
const exposureText = '到院前喷洒农药，约两小时后出现大汗、流涎和呕吐。';
legacyExposureCase.admission.history = [{ moduleId: 'organophosphate', minutesBefore: null, source: '现场人员转述', text: exposureText }];
const legacyExposure = E.create(legacyExposureCase);
assert.match(I.ask(legacyExposure, 'witness', 'medications').evidence[0].text, /喷洒农药/);

const persisted = E.create(G.generate(6, 42, ['organophosphate']));
const { chief, contacts } = I.init(persisted);
persisted.intake = JSON.parse(JSON.stringify({ version: 1, difficulty: '6', chief, contacts,
  known: [{ id: 'intake-1p67tvx', section: 'present', text: exposureText, source: 'witness',
    sourceLabel: '现场目击者', minutesBefore: null, obtainedAt: 127 }],
}));
for (const topic of ['present', 'medications']) {
  const result = I.ask(persisted, 'witness', topic);
  assert.equal(result.status, 'known');
  assert.equal(result.evidence[0].source, 'witness');
  assert.equal(result.evidence[0].obtainedAt, 127);
}
assert.equal(I.view(persisted).known.length, 2);
assert.equal(I.view(persisted).difficulty, 6);
assert.equal(I.ask(persisted, 'witness', 'typo').status, 'unavailable');
assert.equal(I.view(persisted).inquiries.length, 0);

const savedSeizure = E.create(G.generate(6, 42, ['seizure']));
const seizureIntake = I.init(savedSeizure);
savedSeizure.intake = { ...seizureIntake, version: 1, contacts: { ...seizureIntake.contacts, witness: false },
  chief: { ...seizureIntake.chief, source: 'ems', sourceLabel: '急救交接' },
  known: [{ id: 'intake-1', section: 'prehospital', text: '开始持续抽搐，伴牙关紧闭和发绀。',
    source: 'ems', sourceLabel: '急救交接', minutesBefore: 20, obtainedAt: 11 }],
};
assert.equal(I.view(savedSeizure).sources.find(item => item.id === 'witness').available, false);
assert.equal(I.ask(savedSeizure, 'ems', 'prehospital').status, 'known');
assert.ok(I.view(savedSeizure).known.every(item => item.source === 'ems' && item.obtainedAt === 11));

// An unresponsive patient without family cannot supply subjective symptoms.
const noFamily = Array.from({ length: 64 }, (_, i) => E.create(G.generate(6, i + 1, ['pancreatitis'])))
  .find(S => !I.view(S).sources.find(source => source.id === 'family').available);
assert.equal(I.view(noFamily).chief.source, 'ems');
assert.equal(I.view(noFamily).chief.minutesBefore, null);
assert.match(I.view(noFamily).chief.text, /无法自述/);
assert.doesNotMatch(I.view(noFamily).chief.text, /疼痛|剧痛|8 小时/);
assert.equal(I.ask(noFamily, 'patient', 'present').status, 'unavailable');
assert.equal(I.ask(noFamily, 'ems', 'present').status, 'unknown');
assert.equal(I.ask(noFamily, 'ems', 'prehospital').status, 'learned');

// Initial and current speaking ability are independent.
const intubated = E.create(G.generate(6, 42, ['highK']));
intubated.admissionVitals = { gcs: 15, vent: 1, rhythm: 'sinus' };
intubated.vent = 1;
assert.notEqual(I.view(intubated).chief.source, 'patient');
assert.equal(I.ask(intubated, 'patient', 'present').status, 'unavailable');
intubated.vent = 0;
assert.equal(I.ask(intubated, 'patient', 'present').status, 'learned');
const arrested = E.create(G.generate(6, 42, ['highK']));
arrested.rhythm = 'vf';
assert.notEqual(I.view(arrested).chief.source, 'patient');
assert.equal(I.ask(arrested, 'patient', 'present').status, 'unavailable');

// Inquiry evidence keeps its original source and timestamp after reloading.
const unconscious = E.create('opioid');
// This scenario needs a patient who recalls and discloses the medication.
unconscious.seed = 42;
I.init(unconscious, 6);
assert.equal(I.view(unconscious).chief.source, 'ems');
assert.equal(I.ask(unconscious, 'patient', 'medications').status, 'unavailable');
const handoff = I.ask(unconscious, 'ems', 'medications').evidence[0];
assert.equal(handoff.source, 'ems');
unconscious.gcs = 15;
unconscious.t = 123;
const recollection = I.ask(unconscious, 'patient', 'medications').evidence[0];
assert.equal(recollection.source, 'patient');
assert.equal(recollection.obtainedAt, 123);
const reloaded = Object.assign(E.create('opioid'), { intake: JSON.parse(JSON.stringify(unconscious.intake)), t: 200, gcs: 15 });
assert.deepEqual(I.view(reloaded).known, [handoff, recollection]);
assert.equal(I.view(reloaded).difficulty, 6);
assert.deepEqual(I.ask(reloaded, 'patient', 'medications').evidence, [recollection]);

const legacy = E.create('hyperkalemia');
legacy.t = 600;
legacy.gcs = 7;
assert.equal(I.view(legacy).difficulty, 1);
assert.equal(I.ask(legacy, 'patient', 'present').status, 'unavailable');
assert.ok(I.view(legacy).known.some(fact => fact.section === 'history' && fact.text === '慢性肾病 3 期'));
assert.equal(I.ask(legacy, 'ems', 'allergies').evidence.length, 0);

for (const seed of [42, 43]) {
  const incoming = G.generate(2, seed, ['fallTrauma']);
  const old = G.generateVersion(2, seed, 6, ['fallTrauma']);
  const side = incoming.prehospitalAccess.side === 'left' ? '左' : '右';
  assert.equal(incoming.prehospitalAccess.type, 'piv');
  assert.ok(incoming.admission.history.some(entry => entry.source === '院前交接' &&
    entry.text.includes(side + '前臂外周静脉留置针在位')));
  assert.equal(old.prehospitalAccess, undefined);
  assert.equal(old.patient.name, incoming.patient.name);
}
{
  const seed = 3;
  const S = E.create(G.generate(7, seed));
  I.init(S, 7);
  const admissionCode = SHARE.make(S);
  assert.match(admissionCode, /^HX2-/);
  assert.ok(admissionCode.length < 150);
  const { name: n, sex: x, age: a, weight: w, height: h } = S.patient;
  assert.deepEqual(SHARE.parse(admissionCode), {
    ok: true, data: { v: 2, c: 'gen', s: seed, g: G.VERSION, d: 7, p: { n, x, a, w, h } },
  });
  for (const count of [0, 5, 80, 120, 200]) {
    S.t = count * 60;
    const doses = Math.floor(count / 2);
    S.given = Array.from({ length: doses }, (_, i) => ({ t: i * 60, id: 'insulin', d: 2, unit: 'U', infusionMinutes: 60 }));
    S.log = Array.from({ length: count - doses }, (_, i) => ['00:00', '操作 静脉通路', '', i * 60]);
    assert.equal(SHARE.make(S), admissionCode, `${count} 条操作后会诊码一致`);
  }
  S.finalScore = 23;
  E.endCase(S, 'death', '测试结局');
  assert.equal(SHARE.make(S), admissionCode);
  const wrapped = admissionCode.match(/.{1,30}/g).join('\n');
  const restarted = SHARE.rebuild(SHARE.parse(wrapped).data, E);
  I.init(restarted, 7);
  assert.deepEqual(restarted.patient, S.patient);
  assert.deepEqual(restarted.cas.cases, S.cas.cases);
  assert.deepEqual([restarted.t, restarted.seed, restarted.intake.difficulty, restarted.running, restarted.death], [0, seed, 7, true, null]);
  assert.deepEqual([restarted.given.length, restarted.log.length, restarted.intake.known.length], [0, 0, 0]);
  assert.match(SHARE.parse(admissionCode.slice(0, -1)).err, /截断/);
  assert.match(SHARE.parse('HX2-').err, /不完整/);
}
{
  const code = 'HX2-eyJ2IjoyLCJjIjoiZ2VuIiwicyI6NzAxMjQ2Nzc5LCJnIjoxMSwiZCI6MywicCI6eyJuIjoi5a6L5by6IiwieCI6IueUtyIsImEiOjcxLCJ3Ijo2MSwiaCI6MTcwfX0-awk9';
  const parsed = SHARE.parse('转诊病例：\n' + code.match(/.{1,17}/g).join('\n') + '。');
  assert.ok(parsed.ok);
  const original = SHARE.rebuild(parsed.data, E);
  const exported = SHARE.make(original);
  const compatible = SHARE.parse(exported).data;
  assert.equal(compatible.g, 10);
  const rebuilt = SHARE.rebuild(compatible, E);
  assert.deepEqual(rebuilt.patient, original.patient);
  assert.deepEqual(rebuilt.cas.cases, ['liverFailure', 'trauma']);
  assert.deepEqual(rebuilt.cas.cases, original.cas.cases);
  assert.equal(SHARE.make(rebuilt), exported);
  assert.equal(SHARE.parse(code + '\n' + exported).ok, false);
}
{
  const oldCode = 'HX2-eyJ2IjoyLCJjIjoiZ2VuIiwicyI6MzA1MjksImciOjExLCJkIjo3LCJwIjp7Im4iOiLlvKDmtakiLCJ4Ijoi55S3IiwiYSI6MzksInciOjg2LCJoIjoxNzl9fQ-z78m';
  const { data } = SHARE.parse(oldCode);
  for (const [version, difficulty, savedDifficulty, visible] of [[11, 7, '7', false], [12, 7, ' 7 ', true], [12, 6, '6', false]]) {
    const admission = { ...data, g: version, d: difficulty };
    const original = SHARE.rebuild(admission, E);
    const saved = JSON.parse(JSON.stringify({ intake: { ...I.init(original), difficulty: savedDifficulty } }));
    const restored = Object.assign(SHARE.rebuild(admission, E), saved);
    assert.equal(I.view(restored).difficulty, difficulty);
    assert.equal(E.TESTS.biliary_us.visible(restored), visible);
    assert.equal(E.ACTIONS.ercp.visible(restored), visible);
    assert.equal(SHARE.make(restored), version === 11 ? oldCode : SHARE.make(original));
  }
  const malformed = SHARE.rebuild({ ...data, g: 12 }, E);
  I.init(malformed).difficulty = '7.5';
  assert.equal(I.view(malformed).difficulty, '7.5');
  assert.equal(E.TESTS.biliary_us.visible(malformed), false);
}
console.log('入院问诊与会诊码回归通过');
