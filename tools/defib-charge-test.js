const assert = require('node:assert/strict');
const E = require('../prototype/engine');
const G = require('../prototype/generator');

function bed(rhythm = 'vf') {
  const spec = { id: 'defib-charge', diff: 7, tags: [], goals: [], init: { ...G.BASE, rhythm } };
  return E.create(spec, { name: '测试', age: 45, sex: '男', weight: 70, height: 170 });
}

const press = S => E.ACTIONS.defib.apply(S);
const tick = (S, seconds) => { for (let i = 0; i < Math.round(seconds * 5); i++) E.tick(S, 0.2); };

{
  const S = bed();
  const duration = E.defibChargeSeconds(120);
  E.setDefibEnergy(S, 120);
  press(S);
  tick(S, duration - 0.2);
  press(S);
  assert.equal(S.lastDefibrillationAt, undefined, '充电中重复点击不会放电');
  tick(S, 0.2);
  assert.equal(E.defibChargeRemaining(S), 0);
  assert.equal(S.rhythm, 'vf', '充满后等待确认');
  press(S);
  assert.equal(S.lastDefibrillationAt, S.t);
  assert.equal(E.defibChargeRemaining(S), duration);
}

{
  const S = bed();
  const other = bed();
  E.setDefibEnergy(S, 120);
  press(S);
  tick(S, 12);
  E.setDefibEnergy(S, 200);
  assert.equal(E.defibChargeRemaining(S), 5, '已充满低档后升档需要补足能量');
  tick(S, 2);
  const saved = JSON.parse(JSON.stringify({ ...S, cas: undefined }));
  const loaded = Object.assign(E.create(S.cas, S.patient), saved);
  E.restorePatient(loaded, saved);
  assert.ok(Math.abs(E.defibChargeRemaining(loaded) - 3) < 1e-6);
  E.setDefibEnergy(loaded, 150);
  assert.equal(E.defibChargeRemaining(loaded), 0);
  assert.equal(E.defibChargeRemaining(other), 10);
  assert.equal(E.defibChargeStart(other), -Infinity);
}

// 相同生理快照使用同一组百分位数，以排除充电时间和抽样波动的干扰。
function conversionRates(S) {
  return E.DEFIB_ENERGIES.map(joules => {
    let converted = 0;
    for (let i = 0; i < 100; i++) {
      const attempt = { ...S, log: [], events: [] };
      E.setDefibEnergy(attempt, joules);
      attempt.defibChargeStartedAt = attempt.t - E.defibChargeSeconds(joules);
      Math.random = () => (i + 0.5) / 100;
      press(attempt);
      if (attempt.rhythm !== S.rhythm) converted++;
    }
    return converted;
  });
}

const random = Math.random;
try {
  const early = bed('pulseless_vt');
  const severe = bed();
  Object.assign(severe, { _vfMin: 1.4, ph: 6.95, k: 7.3 });
  const recurrent = { ...severe, arrestMyocardialBurden: 2.5 };
  const rates = [early, severe, recurrent].map(conversionRates);
  for (const [low, mid, high] of rates) assert.ok(low > 0 && low < mid && mid < high && high < 100);
  for (let i = 0; i < 3; i++) assert.ok(rates[0][i] > rates[1][i] && rates[1][i] > rates[2][i]);
  console.log('120/150/200 J 电复律对照（每档 100 个固定百分位）', rates);
} finally { Math.random = random; }
