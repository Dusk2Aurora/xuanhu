const assert = require('node:assert/strict');
const G = require('../prototype/generator');
const E = require('../prototype/engine');
const I = require('../prototype/intake');
const SHARE = require('../prototype/share');
const FINANCE = require('../prototype/finance');
const PE_INTERVENTION = require('../prototype/pe-intervention');
require('../prototype/mentor');
const { afeCare } = require('./n7-rescue-test');

const afe = 'amnioticFluidEmbolism';
const minute = 60;
const moderate = G.generate(7, 90);
const severe = G.generate(7, 690);

function admit(spec) {
  const S = E.create(spec, spec.patient);
  I.init(S, 7);
  FINANCE.initInsurance(S);
  return S;
}

function step(S, seconds = 5) {
  E.tick(S, seconds);
  G.step(S, seconds, E);
  E.pollTests(S);
}

function finish(S, care) {
  let peakBleed = 0;
  let minimumFibrinogen = S.fibrinogen;
  let minimumPlatelets = S.plt;
  let sawDIC = false;
  let ecmoPerfusionGain = 0;
  const rhythms = new Set();
  while (S.running && S.t < 360 * minute) {
    const deviceBefore = E.advancedDevice(S, 'vaEcmo');
    const mapBefore = E.bp(S).map;
    if (care) afeCare(S, care);
    if (deviceBefore.startedAt == null && E.advancedDevice(S, 'vaEcmo').active) {
      ecmoPerfusionGain = E.bp(S).map - mapBefore;
    }
    step(S);
    peakBleed = Math.max(peakBleed, S.afeBleedRate);
    minimumFibrinogen = Math.min(minimumFibrinogen, S.fibrinogen);
    minimumPlatelets = Math.min(minimumPlatelets, S.plt);
    sawDIC ||= S.visibleDIC;
    rhythms.add(S.rhythm);
    if (E.dischargeCheck(S).ok) {
      E.signDischarge(S);
      break;
    }
  }
  return { S, peakBleed, minimumFibrinogen, minimumPlatelets, sawDIC, ecmoPerfusionGain, rhythms };
}

function assertDischarged(result) {
  const { S } = result;
  assert.equal(S.dischargeOutcome?.status, 'normal', E.dischargeCheck(S).reasons.join(' / '));
  assert.ok(!S.vent);
  assert.equal(S.oxygenFlow || 0, 0);
  assert.equal(E.pumpRate(S, 'norepi'), 0);
  assert.ok(!E.advancedDevice(S, 'vaEcmo').active);
  assert.ok(!S.visibleDIC && S.fibrinogen >= 2 && S.plt >= 100);
  assert.ok(S.t - S.afeStableSince >= 10 * minute);
  assert.ok(S.given.some(order => order.id === 'norepi'));
  assert.ok(S.given.some(order => order.id === 'fibrinogenConcentrate' && order.cost > 0));
  S.bedCost = 80 * S.t / 3600; // 按全程重症床位费核算预算上界。
  const bill = FINANCE.costSummary(S);
  assert.ok(bill.selfPay > 0 && bill.selfPay < bill.cap, `${S.seed}: ${JSON.stringify(bill)}`);
}

for (const spec of [moderate, severe]) {
  const S = admit(spec);
  assert.deepEqual(spec.cases, [afe]);
  assert.equal(spec.genVersion, 14);
  assert.equal(S.patient.sex, '女');
  assert.ok(S.patient.age >= 20 && S.patient.age <= 42);
  assert.ok(S.delivered && S.deliveryAt < 0);
  assert.match(S.deliveryRecord.maternal, /胎盘已完整娩出/);
  assert.ok(E.accessState(S).available);
  assert.deepEqual(I.view(S).known, []);
  assert.doesNotMatch(I.view(S).chief.text, /羊水栓塞/);
  assert.ok(global.MENTOR.advise(S, 'expert').empty);

  const code = SHARE.make(S);
  const parsed = SHARE.parse(code);
  assert.ok(parsed.ok);
  const replay = SHARE.rebuild(parsed.data, E);
  assert.deepEqual(replay.cas.init, spec.init);
  assert.deepEqual(replay.cas.admission, spec.admission);
  assert.deepEqual(replay.patient, S.patient);
  assert.deepEqual(E.snapshot(replay), E.snapshot(S));
  const older = G.generateVersion(7, S.seed, 13);
  assert.ok(!older.cases.includes(afe));
  const olderReplay = SHARE.rebuild(SHARE.parse(SHARE.make(admit(older))).data, E);
  assert.deepEqual(olderReplay.cas.init, older.init);
  assert.deepEqual(olderReplay.cas.admission, older.admission);
}
assert.equal(moderate.init.afeSeverity, 1);
assert.ok(severe.init.afeSeverity > moderate.init.afeSeverity);

const immediate = finish(admit(moderate), {});
const delayed = finish(admit(moderate), { bloodProductsFrom: 15 * minute });
const assisted = finish(admit(severe), { ecmo: true });
for (const result of [immediate, delayed, assisted]) assertDischarged(result);
assert.ok(delayed.sawDIC && delayed.peakBleed > immediate.peakBleed);
assert.ok(delayed.S.given.find(order => order.id === 'fibrinogenConcentrate').t >= 15 * minute);
assert.equal(E.advancedDevice(immediate.S, 'vaEcmo').cost, 0);
assert.ok(assisted.ecmoPerfusionGain > 5);
assert.ok(E.advancedDevice(assisted.S, 'vaEcmo').cost > 45000);
assert.ok(assisted.sawDIC && assisted.minimumFibrinogen < 2);

for (const spec of [moderate, severe]) {
  const result = finish(admit(spec));
  const { S } = result;
  assert.ok(result.sawDIC && result.minimumFibrinogen < 1.5 && result.minimumPlatelets < 90);
  assert.ok(result.rhythms.has('pea'));
  assert.match(S.death?.underlyingCause || '', /产后.*羊水栓塞/);
  assert.match(S.death?.mechanism || '', /循环衰竭|失血性休克/);
}

{
  const original = admit(moderate);
  const originalCode = SHARE.make(original);
  const ctpaReady = E.orderTest(original, 'ctpa');
  const coagReady = E.orderTest(original, 'coag');
  const sampled = original.tests.coag.sample.s.fibrinogen;
  const firstCare = { bloodProductsFrom: 15 * minute };
  while (original.t < 10 * minute) {
    afeCare(original, firstCare);
    step(original);
  }
  assert.ok(original.visibleDIC);
  assert.deepEqual(E.reports(original, 'coag'), []);
  assert.ok(original.fibrinogen < sampled - 0.5);
  const [echo] = E.reports(original, 'echo');
  assert.deepEqual([echo.values.rvDilation, echo.values.rvHypokinesis], [1, 1]);
  assert.match(E.examine(original, 'abdomen').rows.map(row => row.value).join(' '), /新鲜血迹持续增多/);
  assert.match(E.examine(original, 'skin').rows.map(row => row.value).join(' '), /持续渗血/);
  assert.ok(E.dischargeCheck(original).majorReasons.some(reason => reason.includes('DIC')));

  const { cas, ...state } = original;
  const saved = JSON.parse(JSON.stringify(state));
  const loaded = Object.assign(E.create(G.generateVersion(cas.diff, cas.seed, cas.genVersion)), saved);
  E.restorePatient(loaded, saved);
  E.restoreDrugCost(loaded, saved);
  I.init(loaded);
  E.restoreBleeding(loaded, saved);
  E.restoreCardiorespiratory(loaded, saved);
  E.restoreDischargeObservation(loaded, saved);
  assert.deepEqual(E.reports(loaded, 'echo'), E.reports(original, 'echo'));
  for (const key of ['afePulmonaryLoad', 'afeBleedRate', 'afeBloodLoss', 'dicBurden', 'visibleDIC']) {
    assert.equal(loaded[key], original[key], key);
  }
  while (loaded.t < ctpaReady) {
    afeCare(loaded, firstCare);
    step(loaded);
  }
  const [coag] = E.reports(loaded, 'coag');
  assert.deepEqual([coag.sampledAt, coag.reportedAt, coag.values.fibrinogen], [0, coagReady, sampled]);
  assert.equal(E.reports(loaded, 'ctpa')[0].values.pulmonaryClotBurden, 0);
  assert.equal(PE_INTERVENTION.start(loaded).ok, false);
  const costBeforeDelivery = loaded.cost;
  const deliveryStartedAt = loaded.deliveryStartedAt;
  E.ACTIONS.delivery.apply(loaded);
  assert.equal(loaded.deliveryStartedAt, deliveryStartedAt);
  assert.equal(loaded.cost, costBeforeDelivery);
  assert.equal(SHARE.make(loaded), originalCode);
  assertDischarged(finish(loaded, firstCare));
}

console.log('N7 羊水栓塞分型、凝血与床旁证据、未救恶化、正常出院、费用和回读档通过');
