/* 科学性审计：分别抽检病例进程与药库途径，检查数值是否越出人体可能的范围
   目的不是"证明对"，而是把"不可能发生的数值"挑出来人工复核。 */
const path = require('path');
process.chdir(path.resolve(__dirname, '..'));
require('../prototype/substances.js');
require('../prototype/traits.js');
require('../prototype/generator.js');
const E = require('../prototype/engine.js');
const G = globalThis.CASEGEN, SUB = globalThis.SUBSTANCES;

const LIMITS = {
  temp: [30, 43.5], hr: [20, 220], rr: [2, 70], spo2: [30, 100],
  k: [1.8, 9.5], na: [105, 185], cl: [70, 140], glu: [0.6, 60],
  hb: [30, 220], ph: [6.6, 7.8], paco2: [12, 120], pao2: [25, 500],
  lac: [0.2, 25], cr: [20, 900], plt: [5, 600], wbc: [0.2, 60],
  vol: [2.0, 8.0], svr: [6, 45], gcs: [3, 15], uo: [0, 8],
  map: [25, 220], sys: [40, 260],
};
const issues = [];
function check(tag, key, v) {
  const lim = LIMITS[key];
  if (!Number.isFinite(v)) {
    issues.push(`${tag} ${key} 无有效数值：${v}`);
    return;
  }
  if (v < lim[0] || v > lim[1]) issues.push(`${tag} ${key}=${v.toFixed(4)} 超出 [${lim[0]}, ${lim[1]}]`);
}

/* ① 每个模块：开局 + 前 8 小时（不处理）全程抽检 */
let cases = 0, samples = 0;
for (const m of G.MODULES) {
  for (const seed of [11, 42, 99]) {
    const S = E.create(G.generate(Math.max(2, G.minimumDifficulty(m)), seed, [m.id]));
    cases++;
    const discharge = E.dischargeCheck(S);
    if (!discharge.ok && !discharge.reasons.length) issues.push(`${m.id}/${seed} 未提供出院受阻原因`);
    const snap = () => {
      const b = E.bp(S);
      /* 濒死/已死的读数不算"不可能"，跳过 */
      if (!S.running || S.death || S.hr < 20 || b.map < 25) return;
      samples++;
      for (const k of Object.keys(LIMITS)) {
        if (k === 'map') check(`${m.id}/${seed}`, 'map', b.map);
        else if (k === 'sys') check(`${m.id}/${seed}`, 'sys', b.sys);
        else check(`${m.id}/${seed}`, k, S[k]);
      }
    };
    snap();
    for (let i = 0; i < 120 && S.running && !S.death; i++) {
      for (let j = 0; j < 4; j++) { E.tick(S, 60); G.step(S, 60, E); }
      if (i % 6 === 0 && S.running && !S.death) snap();
    }
  }
}

/* ② 逐途径检查默认剂量，粗略数值界限用于筛查。 */
for (const d of SUB.DRUGS) {
  for (const r of d.routes || []) {
    const dose = r.d ?? d.dose;
    const unit = r.u || d.unit;
    if (!Number.isFinite(dose) || dose <= 0) issues.push(`药物 ${d.n} ${r.r} 剂量无效：${dose}`);
    const limit = { mg: 2000, U: 10000, mL: 2000 }[unit];
    if (dose > limit) issues.push(`药物 ${d.n} ${r.r} 单次 ${dose} ${unit} 偏大`);
  }
}

/* ③ 每个药物必须有单位与给药途径 */
for (const d of SUB.DRUGS) {
  if (!d.unit) issues.push(`药物 ${d.n} 缺单位`);
  if (!d.routes || !d.routes.length) issues.push(`药物 ${d.n} 缺给药途径`);
}

/* ④ 每个模块必须有主诉、目标、提示 */
for (const m of G.MODULES) {
  if (!m.complaint) issues.push(`病例 ${m.id} 缺主诉`);
  if (!m.goal || !m.goal.length) issues.push(`病例 ${m.id} 缺目标`);
  if (!m.hint) issues.push(`病例 ${m.id} 缺提示`);
}

console.log(`科学性审计：${G.MODULES.length} 个病例 × 3 seed，采样 ${samples} 次，涉及 ${cases} 例`);
if (!issues.length) {
  console.log('✓ 未发现超出人体可能范围的数值');
} else {
  const uniq = [...new Set(issues)];
  console.log(`发现 ${uniq.length} 条待复核：`);
  uniq.slice(0, 40).forEach(x => console.log('  ·', x));
  if (uniq.length > 40) console.log(`  … 其余 ${uniq.length - 40} 条`);
}
// 可选的全目录交叉检查：每次使用新床位，避免前一个条目污染结果。
if (process.argv.includes('--all-routes')) {
  const assert = require('node:assert/strict');
  const keys = ['na', 'k', 'glu', 'pao2', 'paco2', 'coag', 'lac', 'cr', 'hb', 'co', 'map', 'ph', 'temp'];
  let orders = 0, steps = 0;
  for (const module of G.MODULES) {
    const spec = G.generate(Math.max(2, G.minimumDifficulty(module)), 43, [module.id]);
    for (const item of SUB.ALL) {
      for (const route of item.routes || [{ r: item.route, d: item.dose }]) {
        const S = E.create(spec);
        const label = [module.id, item.id, route.r].join('/');
        assert.ok(E.give(S, item.id, route.d ?? item.dose, route.r) > 0, label);
        orders++;
        for (let minute = 0; minute < 5 && S.running; minute++) {
          E.tick(S, 60);
          G.step(S, 60, E);
          steps++;
          for (const key of keys) assert.ok(Number.isFinite(S[key]), label + ' ' + key);
        }
      }
    }
  }
  console.log(`全目录交叉检查：${orders} 次独立给药，${steps} 个模拟分钟，${keys.length} 项生理量均为有限值。`);
}
