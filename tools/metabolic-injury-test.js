const assert = require('node:assert/strict');
require('../prototype/substances.js');
const E = require('../prototype/engine.js');
const G = require('../prototype/generator.js');

const STEP_SECONDS = 10;
const patient = { name: '测试患者', sex: '男', age: 45, weight: 70, height: 172 };
const admit = id => E.create(G.generate(1, 13, [id]), patient);

function advanceTo(S, minute, manage) {
  while (S.running && S.t < minute * 60) {
    if (manage?.(S)) break;
    E.tick(S, STEP_SECONDS);
    G.step(S, STEP_SECONDS, E);
    E.pollTests(S);
  }
}

function restore(S, saved) {
  const bed = Object.assign(E.create(S.cas, patient), saved);
  E.restorePatient(bed, saved);
  E.restoreCardiorespiratory(bed, saved);
  E.restoreTemperature(bed, saved);
  return bed;
}

function copyState({ cas, ...state }) {
  return JSON.parse(JSON.stringify(state));
}

function expectDeath(S, minute, mechanism, underlyingCause) {
  advanceTo(S, minute);
  assert.equal(S.death?.reason, '心脏骤停，复苏失败');
  assert.equal(S.death.mechanism, mechanism);
  assert.equal(S.death.underlyingCause, underlyingCause);
}

const circulationFailure = '循环衰竭（持续严重低灌注）';
const respiratoryFailure = '呼吸衰竭（持续严重低氧）';

{
  const untreated = admit('dka');
  advanceTo(untreated, 120);
  assert.ok(untreated.ph < 7.10 && untreated.map >= 65);
  const compensatedStrokeVolume = untreated.sv;
  advanceTo(untreated, 180);
  assert.ok(untreated.metabolicInjury.acid > 0.75 && untreated.map < 45);
  assert.ok(untreated.sv < 0.65 * compensatedStrokeVolume && E.hasPulse(untreated));

  const rescued = restore(untreated, copyState(untreated));
  expectDeath(untreated, 240, circulationFailure, '糖尿病酮症酸中毒');
  E.give(rescued, 'bicarb', 150);
  let fluidCount = 0;
  let lastFluid = -Infinity;
  let lastInsulin = -Infinity;
  let lastGlucose = -Infinity;
  let lastPotassium = -Infinity;
  advanceTo(rescued, 330, S => {
    if (E.dischargeCheck(S).ok) return true;
    if (S.vol < 4.3 && fluidCount < 3 && S.t - lastFluid >= 600) {
      E.give(S, 'nacl', 1000);
      lastFluid = S.t;
      fluidCount++;
    }
    if (S.k >= 3.4 && (S.ph < 7.30 || S.hco3 < 18 || S.glu > 11) && S.t - lastInsulin >= 900) {
      E.give(S, 'insulin', 10);
      lastInsulin = S.t;
    }
    if (S.glu < 6 && S.t - lastGlucose >= 120) {
      E.give(S, 'dextrose50', 25);
      lastGlucose = S.t;
    }
    if (S.k < 4 && S.t - lastPotassium >= 300) {
      E.give(S, 'kcl', 20);
      lastPotassium = S.t;
    }
    return false;
  });
  assert.ok(rescued.running && rescued.map >= 65 && rescued.gcs === 15 && E.dischargeCheck(rescued).ok);
  assert.ok(rescued.metabolicInjury.acid < 0.25);
}

{
  const untreated = admit('hypogly');
  advanceTo(untreated, 8);
  assert.ok(untreated.glu < 2.2 && untreated.gcs >= 8 && untreated.spontaneousRr > 12);
  advanceTo(untreated, 40);
  assert.ok(untreated.metabolicInjury.hypogly > 0.75 && untreated.gcs === 3);
  assert.ok(untreated.map >= 65 && untreated.spontaneousRr < 8 && E.hasPulse(untreated));

  const rescued = restore(untreated, copyState(untreated));
  assert.deepEqual(rescued.metabolicInjury, untreated.metabolicInjury);
  const saved = copyState(untreated);
  delete saved.metabolicInjury;
  const legacy = restore(untreated, saved);
  assert.deepEqual(legacy.metabolicInjury, { acid: 0, hypogly: 0, hyperthermia: 0 });
  assert.equal(legacy.insult.hypogly, untreated.insult.hypogly);
  advanceTo(legacy, 41);
  assert.ok(legacy.running && legacy.metabolicInjury.hypogly < 0.05);

  expectDeath(untreated, 90, respiratoryFailure, '持续严重低血糖');
  E.give(rescued, 'dextrose50', 25);
  advanceTo(rescued, 50);
  assert.ok(rescued.running && rescued.gcs >= 13 && rescued.spontaneousRr > 12 && E.dischargeCheck(rescued).ok);
  assert.ok(rescued.metabolicInjury.hypogly > 0.5, '补糖后呼吸先恢复，既有损伤逐步消退');
  advanceTo(rescued, 95);
  assert.ok(rescued.gcs === 15 && rescued.metabolicInjury.hypogly < 0.25);

  const prompt = admit('hypogly');
  E.give(prompt, 'dextrose50', 25);
  advanceTo(prompt, 40);
  assert.ok(prompt.running && prompt.gcs === 15 && prompt.metabolicInjury.hypogly < 0.10);
}

{
  const untreated = admit('heatstroke');
  advanceTo(untreated, 5);
  assert.ok(untreated.temp > 41 && untreated.map >= 65);
  const compensatedGfr = untreated.gfr;
  advanceTo(untreated, 23);
  assert.ok(untreated.metabolicInjury.hyperthermia > 0.75 && untreated.map < 45 && E.hasPulse(untreated));
  assert.ok(untreated.gfr < 0.35 * compensatedGfr && untreated.gcs === 3);

  const rescued = restore(untreated, copyState(untreated));
  expectDeath(untreated, 60, circulationFailure, '热射病');
  E.setEnv(rescued, 'cooling', true);
  E.give(rescued, 'norepi', 16);
  let fluidCount = 0;
  let lastFluid = -Infinity;
  const support = S => {
    if (E.dischargeCheck(S).ok) return true;
    if (S.vol < 4.3 && fluidCount < 3 && S.t - lastFluid >= 600) {
      E.give(S, 'nacl', 1000);
      lastFluid = S.t;
      fluidCount++;
    }
    if (S.temp < 39 && S.map >= 80 && E.pumpRate(S, 'norepi')) E.stopPump(S, 'norepi');
    if (S.map < 65 && !E.pumpRate(S, 'norepi')) E.give(S, 'norepi', 8);
    return false;
  };
  advanceTo(rescued, 60, support);
  assert.ok(rescued.running && rescued.temp < 37.8 && rescued.metabolicInjury.hyperthermia > 0.5);
  assert.ok(rescued.heatstrokeLiverInjury > 0.3, '降温后仍需观察原有热射病肝损伤');
  advanceTo(rescued, 300, support);
  assert.ok(rescued.running && rescued.temp < 37.8 && rescued.map >= 65 && E.dischargeCheck(rescued).ok);
  assert.ok(rescued.metabolicInjury.hyperthermia < 0.25 && rescued.gfr > 2 * compensatedGfr / 3);
}

{
  const opioid = admit('opioid');
  advanceTo(opioid, 5);
  assert.ok(opioid.ph < 7.0 && opioid.hco3 > 22);
  expectDeath(opioid, 45, respiratoryFailure, '阿片类药物中毒');
  assert.deepEqual(opioid.metabolicInjury, { acid: 0, hypogly: 0, hyperthermia: 0 });
}

console.log('持续代谢异常的器官损伤、终末归因、治疗与旧档恢复通过');
