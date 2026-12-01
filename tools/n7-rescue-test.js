/* N7 自然接诊至正常出院。默认按主病、伴病组合及关键分型选取自然种子。
 * node tools/n7-rescue-test.js --single | --sweep | <seed>
 */
const assert = require('node:assert/strict');
const G = require('../prototype/generator');
const E = require('../prototype/engine');
const coronary = require('../prototype/coronary-emergencies');
const emergency = require('../prototype/emergency-cases');

const minute = 60;
const deadline = 360 * minute;
const n7 = 7;
const afeId = 'amnioticFluidEmbolism';
const primaryIds = G.MODULES.filter(module => G.minimumDifficulty(module) === n7).map(module => module.id);

const act = (S, id) => E.ACTIONS[id].apply(S);
const lastOrder = (S, id) => S.given.findLast(order => order.id === id);
const sinceOrder = (S, id) => S.t - (lastOrder(S, id)?.t ?? -Infinity);
const hasTrait = (S, id) => S.traits.some(trait => trait.id === id);

function medicine(S, id, dose, route) {
  const order = E.orderMedication(S, id, dose, route);
  if (order.status === 'access') return false;
  assert.ok(order.ok, `${id}: ${order.reason}`);
  return true;
}

function once(S, id, dose, route) {
  if (!lastOrder(S, id)) medicine(S, id, dose, route);
}

function test(S, id) {
  if (!S.tests[id]) E.orderTest(S, id);
}

function procedure(S, id, risk) {
  if (!E.procedureRetryBlock(S, id, risk)) act(S, id);
}

function breathing(S, pressure) {
  if (!S.vent && (S.rr < 8 || S.gcs <= 8 || S.spo2 < 88 && S.o2)) act(S, 'intubate');
  if (S.vent) {
    if (S.gcs >= 13 && pressure.map >= 65 && S.spontaneousRr >= 10 && S.spontaneousRr <= 25 &&
        S.airwayResistance <= 0.25 && S.spontaneousCO2 <= 55 && E.roomAirSaturation(S, S.spontaneousCO2) >= 94) {
      act(S, 'extubate');
    }
  } else if (S.o2 || S.fio2 > 0.21) {
    if (E.roomAirSaturation(S) >= 94) act(S, 'oxygen_off');
  } else if (S.spo2 < 94) act(S, 'oxygen');
}

function companions(S) {
  if (S.tags.includes('asthma')) {
    const resistance = S.asthmaResistance ?? S.airwayResistance;
    if (resistance > 0.20 && sinceOrder(S, 'salbutamol') >= 12 * minute) {
      medicine(S, 'salbutamol');
      medicine(S, 'ipratropium');
    }
    once(S, 'hydrocortisone');
  }
  if (S.tags.includes('hypogly') || S.glu < 4) {
    if (S.glu < 4 && sinceOrder(S, 'dextrose50') >= 4 * minute) medicine(S, 'dextrose50', 12.5);
    if (S.glu < 4.5 && sinceOrder(S, 'dextrose50') >= 4 * minute && sinceOrder(S, 'dextrose10') >= 45 * minute) {
      medicine(S, 'dextrose10', 250);
    }
  }
  if (S.tags.includes('bph') && !S.urineDrained) act(S, 'catheter');
}

function circulation(S, pressure) {
  if (pressure.map < 62 && S.vol < 4.15 && sinceOrder(S, 'nacl') >= 12 * minute) medicine(S, 'nacl', 500);
  if (pressure.map < 58 && !E.pumpRate(S, 'norepi')) medicine(S, 'norepi', 8);
  if (E.pumpRate(S, 'norepi') && pressure.map >= 75 && pressure.sys >= 100) E.stopPump(S, 'norepi');
}

function unstable(S, pressure) {
  return pressure.sys < 90 || pressure.map < 65 || S.gcs < 13;
}

function arrhythmia(S, pressure) {
  if (S.centralPulseCheck?.rhythm !== S.rhythm) E.examine(S, 'central_pulse');
  test(S, 'ecg');
  switch (S.rhythm) {
    case 'af':
      if (S.afTrigger === 'volume' && S.vol < 4.22) {
        const fluid = lastOrder(S, 'nacl');
        if (!fluid || sinceOrder(S, 'nacl') >= (fluid.infusionMinutes + 3) * minute) medicine(S, 'nacl', fluid ? 500 : 1000);
      } else if (S.afTrigger === 'infection' && (S.infection > 0.20 || S.temp > 37.8)) {
        test(S, 'cxr');
        once(S, hasTrait(S, 'pcn_allergy') ? 'vancomycin' : 'ceftriaxone');
        if (S.temp >= 38) once(S, 'acetaminophen');
      } else if (S.hr > 110) {
        const asthma = S.tags.includes('asthma') || hasTrait(S, 'asthma_hx');
        const id = asthma ? 'diltiazem' : 'metoprolol';
        if (unstable(S, pressure) && S.t - (S.lastCardioversionAt ?? -Infinity) >= 10) act(S, 'cardioversion');
        else if (pressure.map >= 70 && sinceOrder(S, id) >= 4 * minute) medicine(S, id, asthma ? 10 : 5, '静推');
      }
      break;
    case 'avnrt':
      if (unstable(S, pressure)) act(S, 'cardioversion');
      else if (S.valsalvaAt == null) act(S, 'valsalva');
      else if (S.t - S.valsalvaAt >= 10 && sinceOrder(S, 'adenosine') >= minute) {
        medicine(S, 'adenosine', lastOrder(S, 'adenosine') ? 12 : 6);
      }
      break;
    case 'complete_block':
      if (!S.paced) act(S, 'pace');
      break;
    case 'monomorphic_vt':
      if (unstable(S, pressure)) act(S, 'cardioversion');
      else once(S, 'amiodarone', 150, '静滴');
      break;
  }
}

function pci(S, pressure) {
  test(S, 'ecg');
  if (S.gcs >= 13) once(S, 'aspirin');
  once(S, 'heparin');
  if (S.tags.includes(coronary.NSTEMI)) {
    if (E.reports(S, 'troponin').length < 2 && (!S.tests.troponin || S.tests.troponin.done)) E.orderTest(S, 'troponin');
    if (coronary.canOrderAngiography(S)) test(S, 'coronary_angio');
  } else {
    test(S, 'right_ecg');
    if (pressure.sys < 90 && !lastOrder(S, 'nacl')) medicine(S, 'nacl', 250);
  }
  if (!S.reperfused && !coronary.pciBlocker(S)) procedure(S, 'pci', 0.07);
}

function dissection(S, pressure) {
  const ascending = S.tags.includes('aorticDissection');
  const completed = ascending ? S.aorticSurgeryCompletedAt : S.tevarCompletedAt;
  if (completed != null) return;
  if (!S.tests.aorta_cta) E.examine(S, ascending ? 'bilateral_bp' : 'legs');
  test(S, 'aorta_cta');
  if ((S.hr > 80 || pressure.sys > 125) && pressure.map >= 70 && sinceOrder(S, 'labetalol') >= 12 * minute) {
    medicine(S, 'labetalol');
  }
  if (ascending) {
    if (emergency.aorticBypassIndicated(S) && !S.advancedCare.aorticBypass) E.advancedDeviceAction(S, 'aorticBypass', true);
    if (emergency.aorticSurgeryStatus(S) === 'ready') act(S, 'aortic_replacement');
  } else if (emergency.tevarStatus(S) === 'ready') act(S, 'tevar');
}

function bleeding(S, pressure) {
  if (S.admissionMedicationHeldAt == null) act(S, 'pause_admission_medication');
  test(S, 'coag');
  if (S.tags.includes('warfarinBleed')) {
    if (!S.standardRescueCare) once(S, 'pcc4');
    once(S, 'vitamin_k');
  } else if (S.tags.includes('dabigatranBleed')) {
    if (!S.standardRescueCare) once(S, 'idarucizumab');
  } else once(S, 'cryoprecipitate');
  if (S.hb < 85 && sinceOrder(S, 'prbc') >= 35 * minute) medicine(S, 'prbc');
  if (S.bleedingSites.bleed > 0) {
    once(S, 'omeprazole');
    if (pressure.map >= 65) procedure(S, 'endoscopy', 0.05);
  }
}

function digoxin(S) {
  if (S.admissionMedicationHeldAt == null) act(S, 'pause_admission_medication');
  test(S, 'ecg');
  test(S, 'digoxin_level');
  if (!S.standardRescueCare) once(S, 'digoxinFab');
  if (S.t >= 15 * minute && S.k >= 5.6 && S.glu >= 5 && sinceOrder(S, 'insulin') >= 30 * minute) {
    medicine(S, 'insulin', 5);
    if (S.glu < 8) medicine(S, 'dextrose50', 12.5);
  }
}

function methotrexate(S) {
  test(S, 'methotrexate_level');
  once(S, 'ringer', 500);
  if (!S.standardRescueCare) once(S, 'glucarpidase');
  const enzyme = lastOrder(S, 'glucarpidase');
  if (S.mtxCellularStress > 0.20 && (S.standardRescueCare || enzyme && S.t - enzyme.t >= 121 * minute) &&
      sinceOrder(S, 'leucovorin') >= 60 * minute) medicine(S, 'leucovorin');
}

function thyrotoxicosis(S) {
  once(S, 'propylthiouracil');
  once(S, 'hydrocortisone');
  if (S.hr > 120 && sinceOrder(S, 'propranolol') >= 120 * minute) medicine(S, 'propranolol', 20);
}

function myxedema(S) {
  once(S, 'hydrocortisone');
  once(S, 'levothyroxine', 100, '静推');
  if (S.temp < 36 && !S.env.warming) E.setEnv(S, 'warming', true);
  else if (S.temp >= 36.5 && S.env.warming) E.setEnv(S, 'warming', false);
}

function tricyclic(S) {
  test(S, 'ecg');
  if (S.tca > 0.25 && S.ph < 7.55 && sinceOrder(S, 'bicarb') >= 30) medicine(S, 'bicarb', 150, '静推');
}

function ensureAccess(S) {
  const access = E.accessState(S);
  if (!access.available && !access.attempt) E.startAccess(S, S.map < 50 || S.glu < 3.3 ? 'io' : 'piv');
}

function rescueArrest(S) {
  if (S.centralPulseCheck?.rhythm !== S.rhythm) E.examine(S, 'central_pulse');
  if (!(S.cprUntil > S.t) && !E.advancedDevice(S, 'vaEcmo').active) act(S, 'cpr');
  if (['vf', 'pulseless_vt'].includes(S.rhythm) &&
      (!Number.isFinite(E.defibChargeStart(S)) || E.defibChargeRemaining(S) === 0)) act(S, 'defib');
}

function afeCare(S, { bloodProductsFrom = 0, ecmo = false } = {}) {
  ensureAccess(S);
  if (E.isArrest(S)) {
    rescueArrest(S);
    if (sinceOrder(S, 'epi') >= 4 * minute) medicine(S, 'epi');
  }
  test(S, 'echo');
  test(S, 'abg');
  if (!S.tests.coag || S.tests.coag.done && E.reports(S, 'coag').length < 3) E.orderTest(S, 'coag');
  const pressure = E.bp(S);
  breathing(S, pressure);
  const norepi = E.pumpRate(S, 'norepi');
  if (!norepi && pressure.map < 65) medicine(S, 'norepi', 8);
  else if (norepi && pressure.map < 60 && norepi < 16 && sinceOrder(S, 'norepi') >= minute) medicine(S, 'norepi', 16);
  else if (norepi && pressure.map >= 80 && pressure.sys >= 100) E.stopPump(S, 'norepi');

  const device = E.advancedDevice(S, 'vaEcmo');
  if (ecmo && device.startedAt == null && (E.isArrest(S) || pressure.map < 55 && norepi >= 16)) {
    assert.ok(E.advancedDeviceAction(S, 'vaEcmo', true).ok);
  }
  if (device.active && E.hasPulse(S) && S.afePulmonaryLoad < 0.2) {
    assert.ok(E.advancedDeviceAction(S, 'vaEcmo', false).ok);
  }
  if (S.t < bloodProductsFrom) return;
  if (S.afeBleedRate > 0.01 && S.fibrinogen < 2 && sinceOrder(S, 'fibrinogenConcentrate') >= 12 * minute) {
    medicine(S, 'fibrinogenConcentrate');
  }
  if (S.afeBleedRate > 0.01 && E.testValue(S, 'coag')?.inr > 1.4 && sinceOrder(S, 'ffp') >= 25 * minute) {
    medicine(S, 'ffp');
  }
  if (S.afeBleedRate > 0.01 && S.plt < 65 && sinceOrder(S, 'c_plt') >= 20 * minute) medicine(S, 'c_plt');
  if (S.hb < 83 && sinceOrder(S, 'prbc') >= 20 * minute) medicine(S, 'prbc');
}

const paths = {
  atrialFibrillationRvr: arrhythmia, avnrt: arrhythmia, completeHeartBlock: arrhythmia, monomorphicVt: arrhythmia,
  nstemi: pci, inferiorRvMi: pci, aorticDissection: dissection, aorticDissectionB: dissection,
  warfarinBleed: bleeding, dabigatranBleed: bleeding, fibrinogenBleed: bleeding,
  digoxinTox: digoxin, mtxDelayed: methotrexate, thyroid: thyrotoxicosis, myxedema, tca: tricyclic,
  [afeId]: afeCare,
};

function rescue(spec, stepSeconds = 5) {
  const S = E.create(spec, spec.patient);
  const care = paths[spec.cases[0]];
  assert.ok(care, `缺少 ${spec.cases[0]} 救治路径`);
  while (S.running && S.t < deadline) {
    if (care === afeCare) {
      afeCare(S, { ecmo: S.afeSeverity > 1 });
    } else {
      if (E.isArrest(S)) rescueArrest(S);
      ensureAccess(S);
      const pressure = E.bp(S);
      companions(S);
      if (E.hasPulse(S)) {
        care(S, pressure);
        breathing(S, pressure);
        circulation(S, pressure);
      }
    }
    E.tick(S, stepSeconds);
    G.step(S, stepSeconds, E);
    E.pollTests(S);
    if (E.dischargeCheck(S).ok) break;
  }
  const assessment = E.dischargeCheck(S);
  const outcome = assessment.ok ? E.signDischarge(S) : null;
  return { S, outcome, assessment };
}

function sampleNaturalCases(lastSeed, sweep = false) {
  const selected = new Map();
  for (let seed = 0; seed <= lastSeed; seed++) {
    const spec = G.generate(n7, seed);
    const [primary, ...companions] = spec.cases;
    if (!primaryIds.includes(primary)) continue;
    const { afTrigger, rhythm, vtFillingReserve, avnrtUnstable, standardRescueCare, afeSeverity } = spec.init;
    const key = sweep ? seed : JSON.stringify([
      primary, companions.sort(), afTrigger, rhythm, vtFillingReserve, avnrtUnstable, standardRescueCare, afeSeverity,
    ]);
    if (!selected.has(key)) selected.set(key, spec);
  }
  return [...selected.values()];
}

function main() {
  assert.deepEqual(new Set(Object.keys(paths)), new Set(primaryIds));
  const [selector] = process.argv.slice(2);
  const naturalSample = selector == null || selector === '--sweep';
  let specs;
  if (selector === '--single') {
    specs = primaryIds.flatMap(id => [19, 101, 202].map(seed => G.generate(n7, seed, [id])));
  } else if (selector === '--sweep') {
    specs = sampleNaturalCases(1499, true);
  } else if (selector == null) {
    specs = sampleNaturalCases(10000);
  } else {
    assert.ok(/^\d+$/.test(selector), '请输入自然种子的整数编号');
    specs = [G.generate(n7, Number(selector))];
  }
  const coverage = new Map();
  let failed = 0;
  let failedProcedures = 0;
  for (const spec of specs) {
    const [primary] = spec.cases;
    const counts = coverage.get(primary) ?? [0, 0, 0];
    counts[spec.cases.length - 1]++;
    coverage.set(primary, counts);
    const { S, outcome, assessment } = rescue(spec);
    failedProcedures += Object.values(S.procedures ?? {}).flat().filter(attempt => attempt.outcome === 'failed').length;
    if (outcome?.status === 'normal') continue;
    failed++;
    const elapsed = `${(S.t / minute).toFixed(1)} min`;
    const reasons = S.death ? [S.death.reason, ...assessment.reasons] : assessment.reasons;
    const warnings = S.log.filter(entry => entry[2] === 'bad' || entry[2] === 'warn').slice(-4).map(entry => entry[1]);
    console.error(`seed=${spec.seed} ${spec.cases.join('+')} ${elapsed} ${reasons.join(' / ')}`);
    if (warnings.length) console.error(`  最近警示 ${warnings.join(' / ')}`);
  }
  console.table(Object.fromEntries([...coverage].map(([id, [single, double, triple]]) => [id, { 单病: single, 双病: double, 三病: triple }])));
  if (naturalSample) {
    assert.ok([...coverage.values()].some(counts => counts[1] > 0), '缺少自然生成的双病病例');
    assert.ok([...coverage.values()].some(counts => counts[2] > 0), '缺少自然生成的三病病例');
    for (const id of primaryIds) {
      if (id === afeId) assert.ok(coverage.get(id)?.[0] > 0, `缺少自然生成的单病病例 ${id}`);
      else assert.ok(coverage.get(id)?.[1] > 0, `缺少自然生成的混合病例 ${id}`);
    }
  }
  console.log(`N7 正常出院 ${specs.length - failed}/${specs.length}，其中救治过程中出现 ${failedProcedures} 次操作失败`);
  process.exitCode = Number(failed > 0);
}

if (require.main === module) main();
module.exports = { rescue, sampleNaturalCases, afeCare };
