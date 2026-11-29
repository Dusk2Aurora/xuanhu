const assert = require('node:assert/strict');
require('../prototype/substances.js');
const E = require('../prototype/engine.js');
const G = require('../prototype/generator.js');

const tags = ['atrialFibrillationRvr', 'avnrt', 'completeHeartBlock', 'monomorphicVt'];
const apply = (S, action) => E.ACTIONS[action].apply(S);

function drive(S) {
  if (!S.running || !tags.some(tag => S.tags.includes(tag))) return;
  if (!S.centralPulseCheck) apply(S, 'check_pulse');
  if (!S.tests.ecg) E.orderTest(S, 'ecg');

  if (S.rhythm === 'af') {
    if (S.afTrigger === 'volume' && S.vol < 4.22) {
      const fluid = S.given?.filter(order => order.id === 'nacl').at(-1);
      if (!fluid || S.t >= fluid.t + (fluid.infusionMinutes + 3) * 60) E.give(S, 'nacl', fluid ? 500 : 1000, '静滴');
    } else if (S.afTrigger === 'infection' && (S.infection > 0.20 || S.temp > 37.8)) {
      if (!S.tests.cxr) E.orderTest(S, 'cxr');
      if (!S.given?.some(order => order.id === 'ceftriaxone')) E.give(S, 'ceftriaxone', 2, '静滴');
      if (S.temp >= 38 && !S.given?.some(order => order.id === 'acetaminophen')) E.give(S, 'acetaminophen', 500, '口服');
    } else if (S.hr > 110) {
      const lastRateControl = S.given?.filter(order => order.id === 'metoprolol').at(-1);
      if (!lastRateControl || S.t - lastRateControl.t >= 240) E.give(S, 'metoprolol', 5, '静推');
    }
  } else if (S.rhythm === 'avnrt') {
    if (E.bp(S).sys < 90 || E.bp(S).map < 65 || S.gcs < 13) {
      apply(S, 'cardioversion');
    } else {
      if (S.valsalvaAt == null) apply(S, 'valsalva');
      if (S.rhythm === 'avnrt' && S.t - S.valsalvaAt >= 10) {
        const prior = S.given?.filter(order => order.id === 'adenosine').at(-1);
        if (!prior || S.t - prior.t >= 60) E.give(S, 'adenosine', prior ? 12 : 6);
      }
    }
  } else if (S.rhythm === 'complete_block' && !S.paced) {
    apply(S, 'pace');
  } else if (S.rhythm === 'monomorphic_vt') {
    if (E.bp(S).sys < 90 || E.bp(S).map < 65 || S.gcs < 13) apply(S, 'cardioversion');
    else if (!S.given?.some(order => order.id === 'amiodarone')) E.give(S, 'amiodarone', 150, '静滴');
  } else if (S.rhythm === 'pulseless_vt') {
    if (!(S.cprUntil > S.t)) apply(S, 'cpr');
    if (S.t - (S.lastDefibrillationAt ?? -Infinity) >= 10) apply(S, 'defib');
  }

  if (S.cardiacStableSince == null) return;
  if (S.tests.ecg.done && S.labSnap.ecg.t < S.cardiacStableSince) E.orderTest(S, 'ecg');
  if ((S.tags.includes('completeHeartBlock') || S.tags.includes('monomorphicVt')) &&
      S.cardiologyHandoffAt == null && S.t - S.cardiacStableSince >= 300 &&
      S.tests.ecg.done && S.labSnap.ecg.t >= S.cardiacStableSince) {
    apply(S, 'check_pulse');
    apply(S, 'cardiology_handoff');
  }
}

function step(S, seconds) {
  for (let elapsed = 0; elapsed < seconds && S.running; elapsed += 5) {
    const dt = Math.min(seconds - elapsed, 5);
    E.tick(S, dt);
    G.step(S, dt, E);
    E.pollTests(S);
  }
}

function admit(tag, seed) {
  return E.create(G.generate(7, seed, [tag]));
}

function testCardiacEmergencies() {
  const volumeAf = admit('atrialFibrillationRvr', 3);
  assert.equal(volumeAf.afTrigger, 'volume');
  assert.equal(volumeAf.rhythm, 'af');
  assert.equal(E.hasPulse(volumeAf), true);
  assert.notEqual(E.snapshot(volumeAf).spo2, null);
  const afRate = volumeAf.hr;
  E.give(volumeAf, 'adenosine', 6);
  assert.equal(volumeAf.rhythm, 'af');
  assert.ok(volumeAf.hr < afRate);
  step(volumeAf, 10);
  assert.equal(volumeAf.hr, afRate);
  assert.ok(E.dischargeCheck(volumeAf).reasons.some(reason => reason.includes('容量不足')));

  const svt = admit('avnrt', 2);
  svt.valsalvaResistant = true;
  svt.adenosineFirstDoseResistant = true;
  apply(svt, 'valsalva');
  assert.equal(svt.rhythm, 'avnrt');
  E.give(svt, 'adenosine', 6);
  assert.equal(svt.rhythm, 'avnrt');
  step(svt, 60);
  E.give(svt, 'adenosine', 12);
  assert.equal(svt.rhythm, 'sinus');
  assert.equal(svt.roscAt, undefined);
  assert.equal(E.dischargeCheck(svt).ok, false);

  const block = admit('completeHeartBlock', 2);
  const escapeRate = block.hr;
  E.give(block, 'atropine', 1);
  step(block, 60);
  assert.equal(block.hr, escapeRate);
  const lowPerfusion = E.bp(block).map;
  apply(block, 'pace');
  assert.equal(block.rhythm, 'complete_block');
  assert.ok(block.paced && block.hr === 70 && E.bp(block).map > lowPerfusion);
  apply(block, 'cardiology_handoff');
  assert.equal(block.cardiologyHandoffAt, undefined);

  const vt = admit('monomorphicVt', 2);
  apply(vt, 'check_pulse');
  assert.equal(vt.centralPulseCheck.present, true);
  assert.equal(E.isArrest(vt), false);
  assert.ok(E.bp(vt).map > 0 && vt.rr > 0 && vt.gcs > 3);
  const delayedVt = admit('monomorphicVt', 2);
  step(delayedVt, 85);
  assert.equal(delayedVt.rhythm, 'pulseless_vt');
  assert.equal(delayedVt.arrests, 1);

  const pvt = admit('monomorphicVt', 3);
  assert.equal(E.isArrest(pvt), true);
  assert.equal(pvt.arrests, 0);
  assert.equal(pvt.gcs, 3);
  assert.equal(pvt.rr, 0);
  assert.equal(E.bp(pvt).map, 0);
  assert.equal(E.snapshot(pvt).spo2, null);
  assert.ok(pvt.hr >= 150);
  apply(pvt, 'cardioversion');
  assert.equal(pvt.rhythm, 'pulseless_vt');
  assert.equal(pvt.lastCardioversionAt, 0);
  apply(pvt, 'cpr');
  assert.ok(E.bp(pvt).map > 0);
  apply(pvt, 'check_pulse');
  assert.equal(pvt.centralPulseCheck.present, false);
  assert.equal(E.reports(pvt, 'central_pulse').at(-1).values.centralPulse, 0);
  apply(pvt, 'defib');
  assert.equal(pvt.rhythm, 'pulseless_vt');
  step(pvt, 10);
  apply(pvt, 'defib');
  assert.equal(pvt.rhythm, 'sinus');
  assert.equal(pvt.roscAt, 10);
  assert.equal(pvt.vtTerminatedAt, 10);
  assert.equal(pvt.cprUntil, null);

  const unsupportedShock = admit('completeHeartBlock', 2);
  unsupportedShock.diff = 1;
  const preShockMap = E.bp(unsupportedShock).map;
  apply(unsupportedShock, 'cardioversion');
  assert.equal(unsupportedShock.lastCardioversionAt, undefined);
  assert.equal(E.bp(unsupportedShock).map, preShockMap);
  unsupportedShock.diff = 6;
  apply(unsupportedShock, 'cardioversion');
  assert.equal(unsupportedShock.lastCardioversionAt, 0);
  assert.ok(E.bp(unsupportedShock).map < preShockMap);
  E.triggerVf(unsupportedShock);
  step(unsupportedShock, 10);
  apply(unsupportedShock, 'cardioversion');
  assert.equal(unsupportedShock.lastCardioversionAt, 0);

  for (const tag of tags) {
    for (const seed of [1, 2, 3, 4, 6, 7]) {
      const S = admit(tag, seed);
      for (let seconds = 0; seconds < 72 * 60 && S.running && !E.dischargeCheck(S).ok; seconds += 5) {
        drive(S);
        step(S, 5);
      }
      assert.ok(E.dischargeCheck(S).ok, `${tag} seed ${seed}: ${E.dischargeCheck(S).reasons.join(', ')}`);
      assert.ok(E.reports(S, 'ecg').some(report => report.sampledAt >= S.cardiacStableSince));
      if (tag === 'atrialFibrillationRvr') {
        assert.equal(S.rhythm, 'af');
        if (seed === 1) {
          assert.equal(S.afTrigger, 'infection');
          assert.ok(S.infection <= 0.20 && S.temp <= 37.8);
          assert.ok(E.chestXrayReports(S)[0].findings.includes('片状实变影'));
        }
      }
      if (tag === 'monomorphicVt' && seed === 4) assert.ok(S.given.some(order => order.id === 'amiodarone' && order.infusionMinutes));
      const outcome = E.signDischarge(S);
      if (tag === 'completeHeartBlock') assert.equal(outcome.disposition, 'cardiology');
      else if (tag === 'monomorphicVt') assert.equal(outcome.disposition, 'cardiac_monitoring');
      else assert.equal(outcome.status, 'normal');
    }
  }
  console.log('急诊心律病例、鉴别脉搏、处置与监护交接通过');
}

if (require.main === module) testCardiacEmergencies();
module.exports = { drive };
