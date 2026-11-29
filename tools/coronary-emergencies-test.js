const assert = require('node:assert/strict');
const G = require('../prototype/generator');
const E = require('../prototype/engine');
const C = require('../prototype/coronary-emergencies');
require('../prototype/substances');

const minute = 60;
const patient = { name:'冠脉流程患者', sex:'男', age:60, weight:72, height:172 };
const admit = (id, seed = 19) => E.create(G.generate(7, seed, [id]), patient);
const last = (S, type) => E.reports(S, type).at(-1);

function run(S, seconds) {
  for (let elapsed = 0; elapsed < seconds; elapsed += 5) {
    const step = Math.min(5, seconds - elapsed);
    E.tick(S, step);
    G.step(S, step, E);
    E.pollTests(S);
  }
  assert.equal(S.death, null);
}

function report(S, id) {
  const due = E.orderTest(S, id);
  assert.ok(due > S.t, `可以申请 ${id}`);
  run(S, due - S.t);
  return last(S, id);
}

{
  const S = admit(C.NSTEMI);
  assert.deepEqual(S.tags, [C.NSTEMI]);
  assert.equal(E.orderTest(S, C.ANGIOGRAPHY), null);
  assert.ok(E.orderTest(S, 'troponin') > 0);
  const ecg = report(S, 'ecg');
  assert.equal(ecg.values.ischemicStDepression, 1);
  assert.equal(ecg.values.inferiorStElevation, 0);
  assert.match(last(S, 'ecg').rows.map(row => row.value).join(' '), /ST 段压低/);
  assert.equal(E.orderTest(S, C.ANGIOGRAPHY), null);
  run(S, 25 * minute);
  const first = last(S, 'troponin');
  assert.equal(first.sampledAt, 0);
  assert.ok(first.values.troponin < 26);
  assert.equal(C.troponinTrend(S), false);
  assert.equal(E.orderTest(S, C.ANGIOGRAPHY), null);
  assert.equal(C.troponinTrend({ diagnosticReports:[first, {
    ...first, values:{ troponin:200 },
  }] }), false, '相同采样时点的两份结果不构成动态');

  const second = report(S, 'troponin');
  assert.equal(second.sampledAt, 30 * minute);
  assert.ok(second.values.troponin > 26);
  assert.equal(C.troponinTrend(S), true);
  E.ACTIONS.pci.apply(S);
  assert.equal(S.reperfused, undefined);
  assert.match(S.log.at(-1)[1], /先完成冠状动脉造影/);
  const angiogram = report(S, C.ANGIOGRAPHY);
  assert.deepEqual(angiogram.values, { coronaryCulprit:1, coronaryStenosis:92, coronaryFlow:2 });
  const ischemia = S.coronaryIschemia;
  const marker = S.troponin;
  E.ACTIONS.pci.apply(S);
  assert.equal(S.reperfused, true);
  assert.ok(S.coronaryIschemia < 0.2 * ischemia);
  assert.equal(S.troponin, marker);
  assert.equal(S.cas.observations(S)[0].endsAt, S.reperfusionAt + 15 * minute);
  const cost = S.cost;
  E.ACTIONS.pci.apply(S);
  assert.equal(S.cost, cost);
  const followup = report(S, C.ANGIOGRAPHY);
  assert.deepEqual(followup.values, { coronaryCulprit:1, coronaryStenosis:15, coronaryFlow:3 });
  assert.equal(angiogram.values.coronaryFlow, 2);
  assert.ok(S.troponin > marker, '再通后一段时间仍释放损伤标志物');
  run(S, S.reperfusionAt + 15 * minute - S.t);
  assert.deepEqual(S.cas.extra(S, reason => reason), []);
}

{
  const S = admit(C.NSTEMI);
  report(S, 'ecg');
  S.map = 61;
  assert.equal(C.canOrderAngiography(S), true, '持续低灌注允许紧急冠脉评估');
  const due = E.orderTest(S, C.ANGIOGRAPHY);
  assert.ok(due > S.t);
  run(S, due - S.t);
  assert.equal(last(S, C.ANGIOGRAPHY).values.coronaryFlow, 2);
  assert.equal(C.pciBlocker(S), '', '已经明确罪犯病变后无需重新达到造影门槛');
}

{
  const S = admit(C.INFERIOR_RV_MI);
  assert.deepEqual(S.tags, [C.INFERIOR_RV_MI]);
  assert.ok(S.cvp >= 10 && S.pvr < 3, '颈静脉压升高来源于右室损伤');
  E.ACTIONS.pci.apply(S);
  assert.equal(S.reperfused, undefined);
  const ecg = report(S, 'ecg');
  assert.equal(ecg.values.inferiorStElevation, 1);
  assert.equal(ecg.values.ischemicStDepression, 0);
  const rightDue = E.orderTest(S, 'right_ecg');
  const initialInjury = S.rvInfarct;
  E.ACTIONS.pci.apply(S);
  assert.equal(S.reperfused, true, '下壁 STEMI 凭 12 导联启动急诊 PCI');
  assert.equal(last(S, 'troponin'), undefined);
  assert.deepEqual(last(S, C.ANGIOGRAPHY).values, { coronaryCulprit:2, coronaryStenosis:100, coronaryFlow:0 });
  assert.equal(S.rvInfarct, initialInjury, '右室收缩功能需要逐步恢复');
  run(S, rightDue - S.t);
  assert.equal(last(S, 'right_ecg').values.rightV4StElevation, 1, '存档保留再通前的采样波形');
  assert.equal(report(S, 'right_ecg').values.rightV4StElevation, 0);
  assert.equal(report(S, 'echo').values.rvHypokinesis, 1);
  assert.ok(S.rvInfarct < initialInjury);
  run(S, S.reperfusionAt + 15 * minute - S.t);
  assert.deepEqual(S.cas.extra(S, reason => reason), []);
}

{
  const control = admit(C.INFERIOR_RV_MI, 20);
  const nitrate = admit(C.INFERIOR_RV_MI, 20);
  const cautiousFluid = admit(C.INFERIOR_RV_MI, 20);
  assert.equal(E.orderMedication(nitrate, 'nitroglycerin', 0.5, '舌下').ok, true);
  const access = E.startAccess(cautiousFluid, 'usPiv');
  assert.equal(access.ok, true);
  run(cautiousFluid, access.attempt.seconds);
  assert.equal(E.orderMedication(cautiousFluid, 'nacl', 250, '静滴').ok, true);
  run(control, 8 * minute);
  run(nitrate, 8 * minute);
  run(cautiousFluid, 8 * minute - cautiousFluid.t);
  assert.ok(nitrate.co < control.co && nitrate.map < control.map, '硝酸酯可进一步降低前负荷和灌注');
  assert.ok(cautiousFluid.co > control.co, '小量补液改善本病例的右室前向流量');
  assert.ok(C.rvFillingFactor({ ...control, vol:5.4 }) < C.rvFillingFactor(cautiousFluid), '过度充盈减少右室前向流量');
}

{
  const S = admit('stemi');
  const unrelated = admit('asthma');
  assert.equal(C.angiographyBlocker(S), C.angiographyBlocker(unrelated));
  assert.equal(E.orderTest(S, C.ANGIOGRAPHY), null);
  const ecg = report(S, 'ecg');
  assert.equal(ecg.values.acuteStElevation, 1);
  assert.deepEqual(report(S, C.ANGIOGRAPHY).values, { coronaryCulprit:3, coronaryStenosis:100, coronaryFlow:0 });
}

console.log('coronary-emergencies-test OK');
