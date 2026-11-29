/* ==========================================================================
 * 特殊体质（Traits）
 *  - 每个病人随机带 0–2 种体质，改变基线或对特定药物产生特殊反应
 *  - 让"同一种病、同一套药"因体质不同而有不同后果
 * ========================================================================== */
(function (root) {
'use strict';
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

const TRAITS = [
  {
    id: 'pcn_allergy', n: 'β-内酰胺过敏', short: '青霉素过敏',
    desc: '对青霉素类/头孢类过敏，给药后可发生过敏性休克',
    init: {},
    onDrug(S, sub, dose) {
      if (!['amoxicillin', 'ceftriaxone', 'piperacillin', 'meropenem'].includes(sub.id)) return null;
      S.anaphyl = clamp((S.anaphyl || 0) + 0.85, 0, 1);
      if (sub.skinTest === 'penicillin_skin') S.penicillinReaction = true;
      S.log.push([E_fmt(S.t), `过敏反应：${sub.n} 触发过敏性休克`, 'bad', S.t]);
      return 'anaphylaxis';
    },
  },
  {
    id: 'long_qt', n: '长 QT 综合征', short: '长 QT',
    desc: 'QT 间期延长，使用延长 QT 的药物易诱发尖端扭转型室速',
    init: {},
    onDrug(S, sub, dose) {
      if (!['胺碘酮', '氟哌啶醇', '氯扎平', '左氧氟沙星', '氟康唑', '伏立康唑', '昂丹司琼'].includes(sub.n)) return null;
      S.qtRisk = (S.qtRisk || 0) + 1;
      S.log.push([E_fmt(S.t), `长 QT 体质：${sub.n} 增加了致心律失常风险`, 'warn']);
      if (S.qtRisk >= 2) root.LIFE.triggerVf(S, '尖端扭转型室速！立即除颤');
      return 'qt';
    },
  },
  {
    id: 'asthma_hx', n: '哮喘史', short: '哮喘史',
    desc: '既往哮喘，非选择性 β 阻滞剂可诱发支气管痉挛',
    init: { spo2: -2 },
    onDrug(S, sub, dose) {
      if (!['普萘洛尔', '拉贝洛尔', '美托洛尔', '阿替洛尔'].includes(sub.n)) return null;
      S.bronchospasm = clamp((S.bronchospasm || 0) + 1, 0, 1);
      S.log.push([E_fmt(S.t), `哮喘史：${sub.n} 诱发支气管痉挛`, 'bad']);
      return 'bronchospasm';
    },
  },
  {
    id: 'ckd', n: '慢性肾病 3 期', short: 'CKD',
    desc: '肾小球滤过率下降，药物排泄变慢、血钾基线偏高',
    init: { cr: 95, k: 0.45, uo: -0.25 },
    pkScale: 1.7,
    onDrug() { return null; },
  },
  {
    id: 't2dm', n: '2 型糖尿病', short: '糖尿病',
    desc: '糖代谢异常，血糖基线偏高、对胰岛素反应迟钝',
    appliesTo: (_patient, comorbidities) => !comorbidities.includes('1 型糖尿病'),
    init: { glu: 3.2, insulinBase: -0.25 },
    onDrug() { return null; },
  },
  {
    id: 'g6pd', n: 'G6PD 缺乏', short: 'G6PD',
    desc: '红细胞缺乏葡萄糖-6-磷酸脱氢酶，氧化性药物可致溶血',
    init: {},
    onDrug(S, sub) {
      const overdose = sub.id === 'acetaminophen' && root.LIFE.acetaminophenExposure(S).highRisk;
      if (sub.id !== 'levofloxacin' && !overdose) return null;
      S.log.push([E_fmt(S.t), `G6PD 缺乏：${sub.n}${overdose ? '高剂量暴露' : ''}，需留意溶血征象`, 'warn']);
      return 'hemolysisRisk';
    },
  },
  {
    id: 'slow_cyp', n: 'CYP2C19 慢代谢', short: '慢代谢',
    desc: '氯吡格雷活化减少，地西泮、奥美拉唑和苯妥英钠作用延长',
    init: {},
    pkDurationScale: { diazepam: 1.8, omeprazole: 1.8, phenytoin: 1.8 },
    onDrug(S, sub) {
      if (sub.id === 'clopidogrel') { S.clopidogrelResist = true; return 'resist'; }
      return null;
    },
  },
  {
    id: 'baseline_htn', n: '原发性高血压', short: '基线高血压',
    desc: '基线血管张力偏高，血压长期处于较高水平，出血耐受差',
    init: { svr: 2.6, vol: 0.1 },
    onDrug() { return null; },
  },
  {
    id: 'elderly_renal', n: '老年（肾功能生理性下降）', short: '老年',
    desc: '年龄相关清除率下降，药物半衰期延长',
    appliesTo: patient => patient?.age >= 65,
    init: { cr: 25 },
    pkScale: 1.35,
    onDrug() { return null; },
  },
];

function E_fmt(s) {
  const m = Math.floor(s / 60), mm = m % 60, hh = Math.floor(m / 60);
  return String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0');
}
const fmt = E_fmt;

function forPatient(traits, patient, comorbidities = []) {
  return traits.filter(t => !t.appliesTo || t.appliesTo(patient, comorbidities));
}

function setTraits(S, traits) {
  S.traits = traits;
  /* PK 延长系数：CKD/老年 → 药效更持久 */
  S.pkScale = traits.reduce((scale, t) => scale * (t.pkScale || 1), 1);
}

function pkDurationMultiplier(S, drugId) {
  return (S.traits || []).reduce((scale, trait) => scale * (trait.pkDurationScale?.[drugId] || 1), S.pkScale || 1);
}

/* 旧版种子的入院数值包含当时抽到的所有体质加值。 */
function applyInit(S, traits, legacy = false) {
  const sampled = traits || [];
  const eligible = forPatient(sampled, S.patient, S.cas?.comorbidities);
  for (const t of legacy ? sampled : eligible) {
    const d = t.init || {};
    for (const k in d) {
      const v = d[k];
      if (['vol','k','na','glu','cr','hb','hr','svr','rr','spo2','temp','gcs','uo','insulinBase','lactProd'].includes(k)) {
        S[k] = (typeof S[k] === 'number') ? S[k] + v : v;
      }
    }
  }
  setTraits(S, eligible);
  return S;
}

function byId(id) { return TRAITS.find(t => t.id === id); }

/* JSON 存档只保留数据，恢复体质的给药钩子并核对当前患者资料。 */
function restore(S) {
  const traits = (S.traits || []).map(t => byId(t.id) || t);
  setTraits(S, forPatient(traits, S.patient, S.cas?.comorbidities));
}

/* 给药时的体质检查 */
function onDrug(S, sub, dose) {
  let firstReaction = null;
  for (const trait of S.traits || []) {
    try {
      const reaction = trait.onDrug?.(S, sub, dose);
      if (!firstReaction && reaction) firstReaction = reaction;
    } catch {
      // Keep processing the other traits if a legacy hook is unusable.
      continue;
    }
  }
  return firstReaction;
}

/* 每帧：体质带来的持续后果 */
function tick(S, dtMin) {
  /* 过敏性休克：血管扩张 + 气道痉挛，肾上腺素可逆转 */
  if (S.anaphyl > 0) {
    const epi = root.LIFE?.drugActivity(S, 'epi', 20) || 0;
    S.anaphyl = clamp(S.anaphyl + (0.002 - 0.16 * epi) * dtMin, 0, 1);
  }
  if (S.bronchospasm > 0) {
    const beta = Math.max(root.LIFE?.drugActivity(S, 'salbutamol', 60) || 0,
      root.LIFE?.drugActivity(S, 'epi', 60) || 0, root.LIFE?.drugActivity(S, 'salmeterol', 60) || 0);
    S.bronchospasm = Math.max(0, S.bronchospasm - (0.002 + 0.018 * beta) * dtMin);
  }
  if (S.hemolysis > 0) {
    /* 溶血丢的是红细胞质量（v0.3：hb 是 rbcMass/vol 的导出量，不再直接写 hb） */
    // 游戏中的一次急性发作逐渐消退，积分得到本步损失的红细胞量。
    const recoveryRate = Math.LN2 / (12 * 60);
    const resolved = S.hemolysis * -Math.expm1(-recoveryRate * dtMin);
    S.rbcMass -= Math.min(Math.max(0, S.rbcMass - 20), 0.06 * S.vol * resolved / recoveryRate);
    S.hemolysis -= resolved;
  }
}

/* 体质对生理量的影响，供引擎读取 */
function modifiers(S) {
  const m = { svr: 0, rr: 0, spo2: 0, hr: 0 };
  if (S.anaphyl > 0) { m.svr -= S.anaphyl * 9; m.rr += S.anaphyl * 8; m.spo2 -= S.anaphyl * 14; }
  if (S.bronchospasm > 0) { m.rr += S.bronchospasm * 6; m.spo2 -= S.bronchospasm * 10; }
  return m;
}

const API = { TRAITS, applyInit, forPatient, restore, onDrug, tick, modifiers, pkDurationMultiplier, byId };
if (typeof module !== 'undefined' && module.exports) module.exports = API;
root.TRAITS = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);
