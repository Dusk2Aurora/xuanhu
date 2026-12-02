/* ==========================================================================
 * 内容回归：14 个病理模块 × {规范治疗, 完全不管}
 *  - 每个模块 5 个不同 seed，各生成 1 例
 *  - 规范治疗：按临床路径给药 → 要求 ≥90% 能出院
 *  - 完全不管：只推进时间 → 按未经治疗或已接受院前降温的阶段判断恶化
 *  - 同时检查每个模块的导师提示规则是否 ≥2 条
 *
 * 用法：
 *   node tools/content-test.js [--verbose] [--module=asthma] [--trace=asthma] [--seeds=5]
 * ========================================================================== */
const assert = require('node:assert/strict');
const substances = require('../prototype/substances.js');
require('../prototype/mentor.js');
const E = require('../prototype/engine.js');

/* 固定病人身份：对照与处置必须是同一个人，否则性别/年龄差异会污染结论 */
try { const _E = require('../prototype/engine.js'); _E.setIdentity && _E.setIdentity({ name:'测试患者', sex:'男', age:45, weight:70, height:172 }); } catch (e) {}
const G = require('../prototype/generator.js');
const A = require('../prototype/achievements.js');
const share = require('../prototype/share.js');
const emergency = require('../prototype/emergency-cases.js');
const { drive: manageArrhythmia } = require('./cardiac-emergencies-test.js');
require('../prototype/diagnosis.js');

const DT = 10;              // 每步 10 秒
const MAX_MIN = 360;        // 最长观察 6 小时
const VERBOSE = process.argv.includes('--verbose');
const ONLY = (process.argv.find(a => a.startsWith('--module=')) || '').split('=')[1] || '';
const TRACE = (process.argv.find(a => a.startsWith('--trace=')) || '').split('=')[1] || '';
const SEED_ARG = process.argv.find(a => a.startsWith('--seeds='));
const SEED_N = SEED_ARG ? Math.max(1, +SEED_ARG.split('=')[1] || 5) : 5;
const SEEDS = Array.from({ length: SEED_N }, (_, i) => (i + 1) * 101);
const HISTORICAL_TEACHING_VERSION = 8;

const has = (S, id) => !!(S.pk && S.pk.some(p => p.id === id));
const bp = S => E.bp(S);
const norepiSupport = (S, startMap, stopMap, rate) => {
  const pressure = bp(S);
  if (!E.pumpRate(S, 'norepi') && pressure.map < startMap) E.give(S, 'norepi', rate);
  if (E.pumpRate(S, 'norepi') && pressure.map >= stopMap && pressure.sys >= 100) E.stopPump(S, 'norepi');
};
const o2 = S => {
  const onO2 = (S.fio2 || 0.21) > 0.21 || S.o2 || S.vent;
  if (!onO2) { if (S.spo2 < 94) E.ACTIONS.oxygen.apply(S); return; }
  /* 新版判定要求「室内空气血氧」— 稳定后必须撤氧，否则永远出不了院 */
  if (!S.vent && S.spo2 >= 96 && (S.shunt || 0) < 0.28) E.ACTIONS.oxygen_off.apply(S);
};

function step(S) {
  E.tick(S, DT);
  G.step(S, DT, E);
  E.pollTests(S);
}

function standardBleedingCare(S) {
  if (S.admissionMedicationHeldAt == null) E.ACTIONS.pause_admission_medication.apply(S);
  if (!S.tests.coag) E.orderTest(S, 'coag');
  if (S.bleedingSites.bleed > 0 && S.map >= 65) {
    const endoscopy = E.ACTIONS.endoscopy;
    const before = S.cost;
    endoscopy.apply(S);
    if (S.cost === before && S.log.at(-1)?.[2] === 'good') S.cost += endoscopy.cost;
  }
}

/* ---------- 各模块的规范治疗路径 ---------- */
function coronaryCare(S) {
  const coronary = require('../prototype/coronary-emergencies.js');
  if (!S.tests.ecg) E.orderTest(S, 'ecg');
  if (!S.given?.some(order => order.id === 'aspirin')) E.give(S, 'aspirin', 300);
  if (!S.given?.some(order => order.id === 'heparin')) E.give(S, 'heparin', 5000);
  if (S.tags.includes(coronary.NSTEMI)) {
    const samples = E.reports(S, 'troponin');
    if ((!S.tests.troponin || S.tests.troponin.done) && samples.length < 2) E.orderTest(S, 'troponin');
    if (coronary.canOrderAngiography(S) && !S.tests.coronary_angio) E.orderTest(S, 'coronary_angio');
  } else {
    if (!S.tests.right_ecg) E.orderTest(S, 'right_ecg');
    if (E.bp(S).sys < 90 && !S.given?.some(order => order.id === 'nacl')) E.give(S, 'nacl', 250);
  }
  const previous = S.procedures?.pci?.at(-1);
  if (!S.reperfused && !coronary.pciBlocker(S) && (!previous || S.t - previous.t >= 600)) E.ACTIONS.pci.apply(S);
}

const TREAT = {
  atrialFibrillationRvr: manageArrhythmia,
  avnrt: manageArrhythmia,
  completeHeartBlock: manageArrhythmia,
  monomorphicVt: manageArrhythmia,
  nstemi: coronaryCare,
  inferiorRvMi: coronaryCare,
  warfarinBleed(S) {
    if (S.standardRescueCare) {
      if (!S.given?.some(o => o.id === 'vitamin_k')) E.give(S, 'vitamin_k');
      return standardBleedingCare(S);
    }
    if (!S.given?.some(o => o.id === 'pcc4')) { E.give(S, 'pcc4'); E.give(S, 'vitamin_k'); }
    TREAT.bleed(S);
  },
  dabigatranBleed(S) {
    if (S.standardRescueCare) return standardBleedingCare(S);
    if (!S.given?.some(o => o.id === 'idarucizumab')) E.give(S, 'idarucizumab');
    TREAT.bleed(S);
  },
  fibrinogenBleed(S) {
    if (!S.given?.some(o => o.id === 'cryoprecipitate')) E.give(S, 'cryoprecipitate');
    TREAT.bleed(S);
  },
  digoxinTox(S) {
    if (S.standardRescueCare) {
      if (S.admissionMedicationHeldAt == null) E.ACTIONS.pause_admission_medication.apply(S);
      if (!S.tests.ecg) E.orderTest(S, 'ecg');
      if (!S.tests.digoxin_level) E.orderTest(S, 'digoxin_level');
      return;
    }
    if (!S.given?.some(o => o.id === 'digoxinFab')) E.give(S, 'digoxinFab');
  },
  mtxDelayed(S) {
    if (S.standardRescueCare) {
      if (!S.tests.methotrexate_level) E.orderTest(S, 'methotrexate_level');
      if (!S.given?.some(o => o.id === 'ringer')) E.give(S, 'ringer', 500);
      if (S.t % 3600 === 0) E.give(S, 'leucovorin');
      return;
    }
    if (!S.given?.some(o => o.id === 'glucarpidase')) {
      E.give(S, 'nacl', 500);
      E.give(S, 'glucarpidase');
    }
    const enzyme = S.given?.find(o => o.id === 'glucarpidase');
    if (enzyme && S.t >= enzyme.t + 121 * 60 && !S.given.some(o => o.id === 'leucovorin')) E.give(S, 'leucovorin');
  },
  aorticDissection(S) {
    if (!S.tests.aorta_cta) {
      E.examine(S, 'bilateral_bp');
      E.orderTest(S, 'aorta_cta');
      E.give(S, 'labetalol');
    }
    if (emergency.aorticBypassIndicated(S) && !S.advancedCare.aorticBypass) E.advancedDeviceAction(S, 'aorticBypass', true);
    if (emergency.aorticSurgeryStatus(S) === 'ready') E.ACTIONS.aortic_replacement.apply(S);
  },
  aorticDissectionB(S) {
    if (!S.tests.aorta_cta) {
      E.examine(S, 'legs');
      E.orderTest(S, 'aorta_cta');
      E.give(S, 'labetalol');
    }
    if (emergency.tevarStatus(S) === 'ready') E.ACTIONS.tevar.apply(S);
  },
  fallTrauma(S) {
    if (S.fallTraumaSpineProtectedAt == null) {
      E.ACTIONS.oxygen.apply(S);
      E.ACTIONS.needle.apply(S);
      E.ACTIONS.chestTube.apply(S);
      E.ACTIONS.spinal_motion_restriction.apply(S);
      E.orderTest(S, 'fast');
      E.give(S, 'prbc');
    }
    if (S.tests.fast.done && S.bleedingSites.fallTrauma > 0) E.ACTIONS.trauma_hemostasis.apply(S);
    if (!S.tests.trauma_ct) E.orderTest(S, 'trauma_ct');
    if (S.tests.fast.done) o2(S);
  },
  highK(S, t) {
    if (!S._p) { S._p = 1; E.give(S, 'calcium', 10); E.give(S, 'insulin', 10); E.give(S, 'dextrose50', 25); }
    if (S.k > 5.5 && !has(S, 'insulin')) { E.give(S, 'insulin', 10); E.give(S, 'dextrose50', 25); }
    if (t >= 600 && S.k > 5.0 && !(S.dialysisUntil > S.t)) E.ACTIONS.dialysis.apply(S);
    if (S.ph < 7.20 && !has(S, 'bicarb')) E.give(S, 'bicarb', 150);
    if (S.vol < 4.2 && !has(S, 'nacl')) E.give(S, 'nacl', 500);
    if (S.glu < 4 && !has(S, 'dextrose50')) E.give(S, 'dextrose50', 25);
  },
  dka(S, t) {
    if (!S._p) { S._p = 1; E.give(S, 'nacl', 1000); S._fluid = 1; }
    /* 液体复苏：30% 留血管内，所以需要 2–3 L 才能把血管内容量拉回 4.2 以上 */
    if (S.vol < 4.3 && t >= (S._fAt || 0) + 600 && (S._fluid || 0) < 3) {
      E.give(S, 'nacl', 1000); S._fAt = t; S._fluid = (S._fluid || 0) + 1;
    }
    /* 胰岛素要持续到酮症酸中毒纠正，不是"血糖正常就停" */
    const keto = S.ph < 7.30 || S.hco3 < 18 || S.glu > 11;
    if (t >= 60 && keto && t >= (S._insAt || 0) + 900) { E.give(S, 'insulin', 10); S._insAt = t; }
    if (S.glu < 11 && !has(S, 'dextrose10')) E.give(S, 'dextrose10', 500);
    if (S.glu < 6 && !has(S, 'dextrose50')) E.give(S, 'dextrose50', 25);
    /* 补钾：胰岛素把钾推进细胞，治着治着会掉 */
    if (S.k < 4.0 && t >= (S._kAt || 0) + 300) { E.give(S, 'kcl', 20); S._kAt = t; }
  },
  bleed(S) {
    if (!S._p) { S._p = 1; E.give(S, 'nacl', 1000); E.give(S, 'prbc', 2); E.give(S, 'omeprazole', 80); }
    if (!S.bleedStopped && bp(S).map >= 65) E.ACTIONS.endoscopy.apply(S);
    if (bp(S).sys < 90 && !has(S, 'nacl')) E.give(S, 'nacl', 500);
    if (S.hb < 80 && !has(S, 'prbc')) E.give(S, 'prbc', 2);
  },
  sepsis(S, t) {
    if (!S._p) { S._p = 1; E.give(S, 'nacl', 1000); }
    if (t >= 60 && !has(S, 'ceftriaxone')) E.give(S, 'ceftriaxone', 2);
    norepiSupport(S, 70, 80, 12);
    if (S.vol < 4.4 && !has(S, 'nacl')) E.give(S, 'nacl', 1000);
  },
  opioid(S, t) {
    o2(S);
    /* 纳洛酮半衰期远短于阿片：呼吸再次掉下来就要复给，而不是只给一次 */
    const poor = S.rr < 12 || S.gcs < 12;
    if (!S._p) { S._p = 1; E.give(S, 'naloxone', 0.4); S._nAt = t; return; }
    if (poor && t >= (S._nAt || 0) + 180) { E.give(S, 'naloxone', 0.4); S._nAt = t; }
  },
  edema(S) {
    if (!S._p) { S._p = 1; o2(S); E.give(S, 'furosemide', 30); }
    const pressure = bp(S);
    norepiSupport(S, 62, 75, 8);
    /* 肺水消了就把氧撤掉，否则永远卡在"仍在吸氧" */
    if ((S.lungWater || 0) <= 0.44 && S.spo2 >= 95 && ((S.fio2 || 0.21) > 0.21 || S.o2)) {
      E.ACTIONS.oxygen_off.apply(S);
    }
    if (S.lungWater > 0.45 && pressure.sys >= 140 && !has(S, 'nitroglycerin')) E.give(S, 'nitroglycerin', 0.5);
    if (S.lungWater > 0.42 && S.vol > 4.9 && !has(S, 'furosemide')) E.give(S, 'furosemide', 20);
    if (S.spo2 < 94) o2(S);
    const pump = E.pumpRate(S, 'dobutamine');
    if (!pump && S.lungWater > 0.44 && pressure.sys < 90) E.give(S, 'dobutamine');
    if (pump && S.lungWater < 0.40 && pressure.sys >= 90) E.stopPump(S, 'dobutamine');
    if (S.k < 3.8 && !has(S, 'kcl')) E.give(S, 'kcl', 20);
  },
  thyroid(S) {
    if (!S._p) { S._p = 1; E.give(S, 'propranolol', 20); E.give(S, 'propylthiouracil', 200); E.give(S, 'hydrocortisone', 100); }
    if (S.hr > 120 && !has(S, 'propranolol')) E.give(S, 'propranolol', 20);
  },
  hypogly(S) {
    if (!S._p) { S._p = 1; E.give(S, 'dextrose50', 25); }
    if (S.glu < 4 && !has(S, 'dextrose50')) E.give(S, 'dextrose50', 25);
    if (S.glu < 5 && !has(S, 'dextrose10')) E.give(S, 'dextrose10', 500);
  },

  asthma(S, t) {
    o2(S);
    if (!S._p) {
      S._p = 1;
      E.give(S, 'salbutamol', 2.5); E.give(S, 'ipratropium', 0.5);
      E.give(S, 'methylprednisolone', 40);
      S._sbAt = t;
    }
    if ((S.airwayResistance || 0) > 0.28 && t >= (S._sbAt || 0) + 900) {
      E.give(S, 'salbutamol', 2.5); E.give(S, 'ipratropium', 0.5); S._sbAt = t;
    }
  },
  organophosphate(S, t) {
    o2(S);
    if (!S._p) { S._p = 1; E.give(S, 'atropine', 1); E.give(S, 'pralidoxime', 1); S._aAt = t; S._pAt = t; }
    /* 阿托品只滴定到"心率上来、分泌物减少"，过量会高热/谵妄 */
    if (S.hr < 75 && t >= (S._aAt || 0) + 600) { E.give(S, 'atropine', 0.5); S._aAt = t; }
    if (t >= (S._pAt || 0) + 900) { E.give(S, 'pralidoxime', 1); S._pAt = t; }
  },
  apap(S) {
    if (!S._p) { S._p = 1; E.give(S, 'nacetylcysteine', 150); }
    if (!has(S, 'nacetylcysteine')) E.give(S, 'nacetylcysteine', 150);
    if (S.glu < 4 && !has(S, 'dextrose50')) E.give(S, 'dextrose50', 25);
  },
  htnEmergency(S) {
    if (!S._p) { S._p = 1; E.give(S, 'nitroprusside', 0.5); E.give(S, 'labetalol', 10); }
    const systolic = bp(S).sys;
    if (systolic > 160 && !E.pumpRate(S, 'nitroprusside')) E.give(S, 'nitroprusside', 0.5);
    if (systolic <= 150 && E.pumpRate(S, 'nitroprusside')) E.stopPump(S, 'nitroprusside');
    if (systolic > 160 && !has(S, 'labetalol')) E.give(S, 'labetalol', 10);
  },
  hyponatremia(S) {
    /* 病因处理优先：停噻嗪 + 限水，否则补多少钠都会被稀释回去 */
    if (!S.hyponatremiaCauseControlled) E.ACTIONS.hyponatremia_care.apply(S);
    /* 指南：先给一次 bolus 抬 4–6，之后每 30 min 复评；24 h 总升幅控制在 ~10–12，过快会脱髓鞘 */
    if (!S._p) { S._p = 1; E.give(S, 'hypertonic_saline', 150); S._hAt = S.t; S._hN = 1; }
    const rise = S.na - (S.na0 == null ? S.na : S.na0);
    /* 目标：6 h 内从重度低钠抬到 130 上下，总升幅控制在 ~10，避免脱髓鞘 */
    if (S.na < 129 && rise < 9 && (S._hN || 0) < 8 && (S.t - (S._hAt || 0)) >= 900) {
      E.give(S, 'hypertonic_saline', 60); S._hAt = S.t; S._hN = (S._hN || 0) + 1;
    }
  },


  pancreatitis(S) {
    S._fl = S._fl || 0;
    if (S._fl < 4 && S.vol < 4.2) { S._fl++; E.give(S, 'nacl', 1000); }
    if (S.hr > 110 && !S._morph) { S._morph = 1; E.give(S, 'morphine', 5); }
  },
  hhs(S, t) {
    S._fl2 = S._fl2 || 0; S._insN = S._insN || 0; S._dwN = S._dwN || 0;
    /* 高渗的核心是自由水缺失：血钠还高时补生理盐水只会把钠越抬越高 */
    /* 高钠时补的是自由水（口服水），不是含钠液 */
    if (S.na > 145) {
      if (S._dwN < 10 && t >= (S._dwAt || 0) + 900) { S._dwN++; S._dwAt = t; E.give(S, 'water', 2); }
    } else if (S._fl2 < 4 && S.vol < 4.2) { S._fl2++; E.give(S, 'nacl', 1000); }
    /* 小剂量、间隔给药：每 60 分钟一次，最多 6 次 */
    if (S._insN < 12 && S.glu > 12 && (S._insN === 0 || S.t >= (S._insAt || 0) + 1800)) { S._insN++; S._insAt = S.t; E.give(S, 'insulin', 8); }
    if (S.glu < 5 && !S._d50) { S._d50 = 1; E.give(S, 'dextrose50', 25); }
    /* 补钾要限量：每 tick 都给会把血钾推成高钾室颤 */
    S._kclN = S._kclN || 0;
    if (S._kclN < 4 && S.k < 3.8) { S._kclN++; E.give(S, 'kcl', 20); }
  },
  co(S) {
    /* CO 中毒时脉搏血氧是"假正常"，不能靠 SpO₂ 决定撤氧 —— 看 COHb */
    if ((S.coHb || 0) > 0.12) {
      if (!(S.o2 || S.vent) || (S.fio2 || 0.21) < 0.9) E.ACTIONS.oxygen.apply(S);
      return;
    }
    o2(S);
  },


  tamponade(S) {
    if ((S.tamponade || 0) > 0.2 && !S._peri) { S._peri = 1; E.ACTIONS.pericardio.apply(S); }
    /* 穿刺后必须留置引流管，否则凝血性积血会再次压塞 */
    if (S._peri && !S.pericDrain) E.ACTIONS.pericardialDrain.apply(S);
    S._fl3 = S._fl3 || 0;
    if (S._fl3 < 2 && S.vol < 4.4) { S._fl3++; E.give(S, 'nacl', 1000); }
  },
  heatstroke(S) {
    S._fl4 = S._fl4 || 0;
    if (S._fl4 < 3 && S.vol < 4.3) { S._fl4++; E.give(S, 'nacl', 1000); }
    E.setEnv(S, 'cooling', S.temp > 38.5);
  },

  myxedema(S) {
    if (!S._t4) { S._t4 = 1; E.give(S, 'levothyroxine', 100); }
    if (!S._hc) { S._hc = 1; E.give(S, 'hydrocortisone', 100); }
    if (S.temp < 35.5) E.setEnv(S, 'warming', true);
    if (S.rr < 10) E.ACTIONS.oxygen.apply(S);
  },
  liverFailure(S) {
    if (!S.given.some(order => order.id === 'entecavir')) E.give(S, 'entecavir');
    if (!S._lac) { S._lac = 1; E.give(S, 'lactulose', 30); }
    /* 血浆限量：无限输注会把血钠稀释成脑水肿 */
    S._ffpN = S._ffpN || 0;
    if (S._ffpN < 1 && (S.coag || 1) < 0.55) { S._ffpN++; E.give(S, 'ffp', 2); }
    if (S.glu < 4 && !S._d10) { S._d10 = 1; E.give(S, 'dextrose10', 500); }
  },

  tca(S) {
    S._bicN = S._bicN || 0;
    if (S._bicN < 4 && (S.tca || 0) > 0.25) { S._bicN++; E.give(S, 'bicarb', 150, '静推'); }
    if (S.gcs <= 8) E.ACTIONS.intubate.apply(S);
  },

  tbi(S) {
    if (!S.tests.cthead) E.orderTest(S, 'cthead');
    if (E.craniotomyAssessment(S).ok) E.ACTIONS.craniotomy.apply(S);
    else if ((S.icp || 0) > 0.6 && !S.cranied && !S._man) { S._man = 1; E.give(S, 'mannitol', 250); }
  },

  burn(S, t) {
    if (!S.vent && ((S.spo2 || 100) < 94 || (S.airwayResistance || 0) > 0.35 || S.gcs < 10)) {
      E.ACTIONS.intubate.apply(S);
    }
    if (S.ph < 7.20 && !has(S, 'bicarb') && t >= 600) E.give(S, 'bicarb', 150);
    /* 达到撤机条件就拔管（判定要求"已撤机"） */
    if (S.vent && S.gcs >= 13 && (S.airwayResistance || 0) <= 0.25) E.ACTIONS.extubate.apply(S);
    /* 撤机后血氧能撑住就把氧也撤掉 */
    if (!S.vent && (S.spo2 || 0) >= 96 && ((S.fio2 || 0.21) > 0.21 || S.o2)) E.ACTIONS.oxygen_off.apply(S);
    if (S.vol < 4.4 && !has(S, 'nacl')) E.give(S, 'nacl', 1000);
    if ((S.airwayResistance || 0) > 0.8 || S.spo2 < 93) {
      if (!S.vent) E.ACTIONS.intubate.apply(S);
      else if (!S._o2b) { S._o2b = 1; E.ACTIONS.oxygen.apply(S); }
    }
    S._fl5 = S._fl5 || 0;
    if (S._fl5 < 5 && (S.uo < 0.5 || S.vol < 4.0)) { S._fl5++; E.give(S, 'nacl', 1000); }
    if (S.k > 5.5 && !S._kca) { S._kca = 1; E.give(S, 'calcium', 10); E.give(S, 'insulin', 10); E.give(S, 'dextrose50', 25); }
  },

  stemi(S) {
    if (!S._asa) { S._asa = 1; E.give(S, 'aspirin', 300); E.give(S, 'clopidogrel', 300); E.give(S, 'heparin', 5000); }
    if ((S.stemi || 0) > 0.15 && !S._pci) { S._pci = 1; E.ACTIONS.pci.apply(S); S.reperfused = 1; }
    if (S.map > 95 && !S._ntg) { S._ntg = 1; E.give(S, 'nitroglycerin', 0.5); }
  },

  seizure(S) {
    S._dz = S._dz || 0;
    if (S._dz < 2 && (S.seizure || 0) > 0.2) { S._dz++; E.give(S, 'diazepam', 10); }
    if (S.spo2 < 93 && !S._o2s) { S._o2s = 1; E.ACTIONS.oxygen.apply(S); }
  },

  spleen(S) {
    S._fl6 = S._fl6 || 0;
    if (S._fl6 < 3 && (S.uo < 0.5 || (S.map || 100) < 70)) { S._fl6++; E.give(S, 'ringer', 1000); }
    if (!S._surg) { S._surg = 1; E.ACTIONS.surgery.apply(S); }
    S._prbc = S._prbc || 0;
    if (S._prbc < 3 && S.hb < 85) { S._prbc++; E.give(S, 'prbc', 2); }
  },

  ectopic(S) {
    S._fl7 = S._fl7 || 0;
    if (S._fl7 < 3 && (S.uo < 0.5 || (S.map || 100) < 70)) { S._fl7++; E.give(S, 'ringer', 1000); }
    if (!S._surg2) { S._surg2 = 1; E.ACTIONS.surgery.apply(S); }
    S._prbc2 = S._prbc2 || 0;
    if (S._prbc2 < 2 && S.hb < 85) { S._prbc2++; E.give(S, 'prbc', 2); }
  },
  preeclampsia(S) {
    if (!S._mg) { S._mg = 1; E.give(S, 'magnesium', 4); }
    S._labN = S._labN || 0;
    if ((S.map || 100) > 135 && S._labN < 2) { S._labN++; E.give(S, 'labetalol', 20); }
    /* 重度子痫前期：血小板下降或血管痉挛不缓解就要终止妊娠（唯一根治） */
    if (!S._del && ((S.plt || 150) < 95 || S.svr > 28)) { S._del = 1; E.ACTIONS.delivery.apply(S); }
  },
  bph(S) {
    if (!S._cath) { S._cath = 1; E.ACTIONS.catheter.apply(S); }
    if (S.k > 5.5 && !S._kca2) { S._kca2 = 1; E.give(S, 'calcium', 10); E.give(S, 'insulin', 10); E.give(S, 'dextrose50', 25); }
  },
  aki(S) {
    if (S.k > 6.0 && !S._ca) { S._ca = 1; E.give(S, 'calcium', 10); }
    if (S.k > 5.5 && !S._insAki) { S._insAki = 1; E.give(S, 'insulin', 10); E.give(S, 'dextrose50', 25); }
    if ((S.k > 5.5 || (S.cr || 0) > 500) && S.t > 300) E.ACTIONS.dialysis.apply(S);
  },
  ptx(S) {
    o2(S);
    if ((S.tensionPTX || 0) > 0.2 && !S._needleDone) { S._needleDone = 1; E.ACTIONS.needle.apply(S); }
    if ((S.tensionPTX || 0) > 0 && (S.tensionPTX || 0) <= 0.25 && !S._tubeDone) { S._tubeDone = 1; E.ACTIONS.chestTube.apply(S); }
  },
  trauma(S) {
    if (!S._tourDone) { S._tourDone = 1; E.ACTIONS.tourniquet.apply(S); }
    /* 限制性复苏：总量上限 4 L 晶体 + 6 U 红细胞（难度上调后需要更充分的复苏，仍不无限补） */
    S._fluidN = S._fluidN || 0;
    S._bloodN = S._bloodN || 0;
    if (S._fluidN < 4 && (S.vol < 4.0 || E.bp(S).sys < 85)) { S._fluidN++; E.give(S, 'nacl', 1000); }
    if (S._bloodN < 3 && S.hb < 95) { S._bloodN++; E.give(S, 'prbc', 2); }
    if (!S.bleedStopped && S.t > 900) E.ACTIONS.surgery.apply(S);
  },
  pe(S, t) {
    o2(S);
    if (!S._p) { S._p = 1; E.give(S, 'alteplase', 100); E.give(S, 'heparin', 5000); }
    if (bp(S).sys < 90 && !has(S, 'nacl')) E.give(S, 'nacl', 500);
    norepiSupport(S, 65, 75, 8);
  },
};

/* ---------- 跑一例 ---------- */
function runOne(mod, seed, mode) {
  const module = G.MODULES.find(m => m.id === mod);
  const level = Math.max(2, module ? G.minimumDifficulty(module) : 1);
  const caseObj = G.generate(level, seed, [mod]);
  const S = E.create(caseObj);
  const treat = TREAT[mod] || (() => {});
  const maxSec = MAX_MIN * 60;
  let peakHeatstrokeLiverInjury = S.heatstrokeLiverInjury ?? 0;

  while (S.running && S.t < maxSec) {
    if (mode === 'treat') treat(S, S.t);
    step(S);
    if (S.heatstrokePresentation === 'postCooling') {
      peakHeatstrokeLiverInjury = Math.max(peakHeatstrokeLiverInjury, S.heatstrokeLiverInjury);
    }
    if (!S.death && E.dischargeCheck(S).ok) {
      E.endCase(S, 'discharge', '达到出院标准');
      break;
    }
  }

  const d = E.dischargeCheck(S);
  const outcome = S.death ? '死亡' : (S.discharged ? '出院' : '未达标');
  return {
    mod, seed, mode, outcome,
    reason: S.death ? S.death.reason : (S.discharged ? '—' : d.reasons.slice(0, 3).join(' / ') || '—'),
    min: Math.round(S.t / 60),
    cost: Math.round(S.cost),
    score: E.finalScore(S),
    S, peakHeatstrokeLiverInjury,
  };
}

/* ---------- 单例轨迹（调试用） ---------- */
function traceOne(mod, mode, seed) {
  const r = runOne(mod, seed || 101, mode);
  const S = r.S;
  const step = Math.max(1, Math.round(S.history.length / 24));
  console.log(`\n## ${mod} / ${mode} → ${r.outcome}（${r.min} min）${r.reason}`);
  for (let i = 0; i < S.history.length; i += step) {
    const h = S.history[i];
    console.log(`  ${String(Math.round(h.t / 60)).padStart(3)}m HR${String(h.hr).padStart(3)} `
      + `BP${String(h.sys).padStart(3)} RR${String(h.rr).padStart(2)} SpO2${String(Math.round(h.spo2)).padStart(3)}% `
      + `pH${h.ph} HCO3 ${h.hco3} PaCO2 ${h.paco2} Lac? K${h.k} Na${h.na} Glu${h.glu} vol${h.vol} `
      + `DO2 ${h.do2} LW ${h.lw} 损伤${h.ins}`);
  }
  return r;
}

// 会诊接手必须重建原始入院状态。省略生成器版本的旧码按第一版处理。
for (let version = 1; version <= G.VERSION; version++) {
  for (let difficulty = 1; difficulty <= 6; difficulty++) {
    for (const seed of [0, 101]) {
      const spec = G.generateVersion(difficulty, seed, version);
      const original = E.create(spec, spec.patient);
      const { data, ok } = share.parse(share.make(original));
      assert.ok(ok);
      if (version === 1 && seed === 0) delete data.g;
      const replay = share.rebuild(data, E);
      assert.deepEqual(replay.cas.cases, original.cas.cases);
      // N1–N6 的第 11、12 版接诊按等价的第 10 版规则导出，入院生理数据须逐项一致。
      const exportVersion = [11, 12].includes(version) ? 10 : version;
      assert.equal(replay.cas.genVersion, exportVersion);
      assert.deepEqual(replay.cas.init, { ...original.cas.init, genVersion: exportVersion });
      assert.deepEqual(replay.cas.admission, original.cas.admission);
      assert.deepEqual(replay.patient, original.patient);
      assert.deepEqual(E.snapshot(replay), E.snapshot(original));
    }
  }
}
for (const version of [0, -1, 1.5, G.VERSION + 1]) {
  assert.equal(share.rebuild({ c: 'gen', g: version, s: 101, d: 3 }, E), null);
}
assert.equal(share.rebuild({ c: 'gen', s: '101' }, E), null);
assert.equal(share.rebuild({ c: 'gen', d: 7 }, E), null);
assert.equal(share.rebuild({ c: 'missing-teaching-case' }, E), null);
for (const id of Object.keys(E.CASES)) {
  const original = E.create(id);
  const replay = share.rebuild(share.parse(share.make(original)).data, E);
  assert.equal(replay.caseId, id);
  assert.deepEqual(replay.patient, original.patient);
}

/* 重大急症要经过检查、处置和观察，5 版重放仍使用原病理池。 */
function checkEmergencyCases() {
  for (const [id, seed, test] of [
    ['aorticDissection', 308, 'aorta_cta'], ['aorticDissectionB', 67, 'aorta_cta'], ['fallTrauma', 43, 'trauma_ct'],
  ]) {
    const spec = G.generateVersion(6, seed, HISTORICAL_TEACHING_VERSION);
    assert.deepEqual(spec.cases, [id]);
    assert.notDeepEqual(G.generateVersion(6, seed, 5).cases, [id]);
    const original = E.create(spec);
    const parsed = share.parse(share.make(original));
    assert.ok(parsed.ok);
    const rebuilt = share.rebuild(parsed.data, E);
    assert.deepEqual(rebuilt.cas.init, spec.init);
    assert.deepEqual(rebuilt.cas.admission, spec.admission);
    assert.ok(Object.hasOwn(E.TESTS, test));
    assert.equal(E.dischargeCheck(original).ok, false);
  }

  const arms = new Set();
  for (const seed of SEEDS.concat([2, 3, 5, 8, 13, 21, 34, 55])) {
    const S = E.create(G.generateVersion(2, seed, HISTORICAL_TEACHING_VERSION, ['aorticDissection']));
    const report = E.examine(S, 'bilateral_bp');
    assert.match(report.rows.at(-1).value, /仍需结合症状及影像/);
    S.intake = { chief:{ text:'突发剧烈胸背痛' } };
    assert.notEqual(global.DIAGNOSIS.classify(S).primaryId, 'aorticDissection');
    const { leftSys, rightSys, armSysDifference } = report.values;
    assert.equal(armSysDifference, Math.abs(leftSys - rightSys));
    arms.add(armSysDifference <= 10 ? 0 : Math.sign(leftSys - rightSys));
  }
  assert.deepEqual(arms, new Set([-1, 0, 1]));

  const negative = E.create(G.generate(2, 101, ['fallTrauma']));
  E.orderTest(negative, 'aorta_cta');
  assert.equal(E.orderTest(negative, 'trauma_ct'), null);
  assert.equal(negative.tests.trauma_ct, undefined);
  assert.equal(negative.cost, E.TESTS.aorta_cta.cost);

  const S = E.create(G.generateVersion(2, 101, HISTORICAL_TEACHING_VERSION, ['aorticDissection']));
  const aorta = E.ACTIONS.aortic_replacement;
  const tevar = E.ACTIONS.tevar;
  aorta.apply(S);
  assert.equal(S.aorticSurgeryStartedAt, undefined);
  assert.equal(E.advancedDeviceAction(S, 'aorticBypass', true).ok, false);
  TREAT.aorticDissection(S);
  while (!S.tests.aorta_cta.done) step(S);
  const report = E.reports(S, 'aorta_cta').at(-1);
  assert.equal(report.values.ascendingAortaDissection, 1);
  assert.equal(report.values.aorticArchInvolvement, 1);
  assert.equal(report.values.descendingAortaDissection, 0);
  const incomplete = { ...S, log:[], diagnosticReports:[{ ...report, values:{ ascendingAortaDissection:1 } }] };
  assert.equal(emergency.aorticSurgeryStatus(incomplete), 'unconfirmed');
  aorta.apply(incomplete);
  assert.equal(incomplete.aorticSurgeryStartedAt, undefined);
  assert.equal(emergency.aorticSurgeryStatus(S), 'preparation');
  const originalCost = S.cost;
  aorta.apply(S);
  tevar.apply(S);
  assert.equal(S.aorticSurgeryStartedAt, undefined);
  assert.equal(S.tevarStartedAt, undefined);
  assert.equal(S.cost, originalCost);
  assert.equal(E.advancedDeviceAction(S, 'aorticBypass', true).ok, true);
  assert.equal(E.aorticBypassReady(S), false);
  while (S.running && S.t < 45 * 60 && !E.aorticBypassReady(S)) step(S);
  const device = E.advancedDevice(S, 'aorticBypass');
  assert.equal(device.ready, true);
  assert.equal(device.stableSeconds, device.stableSecondsRequired);
  const interventionCost = S.cost;
  aorta.apply(S);
  const startedAt = S.aorticSurgeryStartedAt;
  assert.ok(Number.isFinite(startedAt));
  assert.equal(S.cost - interventionCost, aorta.cost);
  assert.equal(E.advancedDeviceAction(S, 'aorticBypass', false).ok, false);
  aorta.apply(S);
  assert.equal(S.aorticSurgeryStartedAt, startedAt);
  assert.equal(S.cost - interventionCost, aorta.cost);
  while (S.aorticSurgeryCompletedAt == null && S.running) step(S);
  assert.equal(S.aorticDissectionLoad, 0);
  assert.equal(E.dischargeCheck(S).ok, false);
  assert.equal(global.DIAGNOSIS.classify(S).primaryId, 'aorticDissection');
  aorta.apply(S);
  assert.equal(S.aorticSurgeryStartedAt, startedAt);
  assert.equal(emergency.aorticSurgeryStatus(S), 'complete');

  const B = E.create(G.generateVersion(2, 101, HISTORICAL_TEACHING_VERSION, ['aorticDissectionB']));
  const beforeLegs = E.examine(B, 'legs');
  assert.equal(beforeLegs.values.rightFootPerfusionReduced, 1);
  E.orderTest(B, 'aorta_cta');
  while (!B.tests.aorta_cta.done) step(B);
  const descending = E.reports(B, 'aorta_cta').at(-1);
  assert.equal(descending.values.ascendingAortaDissection, 0);
  assert.equal(descending.values.descendingAortaDissection, 1);
  assert.equal(descending.values.descendingAortaMalperfusion, 1);
  assert.equal(emergency.tevarStatus(B), 'stabilizing');
  assert.equal(E.advancedDeviceAction(B, 'aorticBypass', true).ok, false);
  aorta.apply(B);
  tevar.apply(B);
  assert.equal(B.tevarStartedAt, undefined);
  assert.equal(B.aorticSurgeryStartedAt, undefined);
  E.give(B, 'labetalol');
  while (B.running && B.t < 45 * 60 && emergency.tevarStatus(B) !== 'ready') step(B);
  assert.equal(emergency.tevarCirculation(B).ready, true);
  const tevarCost = B.cost;
  tevar.apply(B);
  assert.equal(emergency.tevarStatus(B), 'running');
  tevar.apply(B);
  assert.equal(B.cost - tevarCost, tevar.cost);
  while (B.running && B.tevarCompletedAt == null) step(B);
  assert.equal(B.aorticDissectionLoad, 0);
  assert.equal(E.examine(B, 'legs').values.rightFootPerfusionReduced, 0);
  assert.equal(E.dischargeCheck(B).ok, false);
  assert.equal(global.DIAGNOSIS.classify(B).primaryId, 'aorticDissectionB');
  tevar.apply(B);
  assert.equal(emergency.tevarStatus(B), 'complete');
  assert.equal(B.cost - tevarCost, tevar.cost);

  const uncomplicated = E.create(G.generateVersion(2, 101, HISTORICAL_TEACHING_VERSION, ['aorticDissectionB']));
  uncomplicated.aorticLegMalperfusion = 0;
  E.orderTest(uncomplicated, 'aorta_cta');
  while (!uncomplicated.tests.aorta_cta.done) step(uncomplicated);
  assert.equal(E.reports(uncomplicated, 'aorta_cta').at(-1).values.descendingAortaMalperfusion, 0);
  assert.equal(emergency.tevarEvidence(uncomplicated), false);
  tevar.apply(uncomplicated);
  assert.equal(uncomplicated.tevarStartedAt, undefined);
}

function checkStandardRescueCare() {
  const rescueCases = new Set(['warfarinBleed', 'dabigatranBleed', 'digoxinTox', 'mtxDelayed', 'fibrinogenBleed']);
  let oldCount = 0, currentCount = 0, affordableCount = 0;
  for (let difficulty = 1; difficulty <= 6; difficulty++) {
    for (let seed = 0; seed < 1000; seed++) {
      oldCount += Number(G.generateVersion(difficulty, seed, 5).cases.some(id => rescueCases.has(id)));
      const current = G.generateVersion(difficulty, seed, HISTORICAL_TEACHING_VERSION);
      if (!current.cases.some(id => rescueCases.has(id))) continue;
      assert.equal(current.cases.length, 1);
      currentCount++;
      affordableCount += Number(current.init.standardRescueCare || current.cases.includes('fibrinogenBleed'));
    }
  }
  assert.ok(currentCount >= 60 && currentCount <= 180 && currentCount < oldCount * 0.25);
  assert.ok(affordableCount > currentCount * 0.65);
  for (const [id, standardSeed, edSeed, avoidedDrug] of [
    ['warfarinBleed', 268, 107, 'pcc4'], ['dabigatranBleed', 67, 916, 'idarucizumab'],
    ['digoxinTox', 170, 210, 'digoxinFab'], ['mtxDelayed', 232, 231, 'glucarpidase'],
    ['fibrinogenBleed', 43, 407, 'fibrinogenConcentrate'],
  ]) for (const [difficulty, seed] of [[1, standardSeed], [6, edSeed]]) {
    const spec = G.generateVersion(difficulty, seed, HISTORICAL_TEACHING_VERSION);
    const S = E.create(spec, spec.patient);
    assert.deepEqual(S.cas.cases, [id]);
    if (id !== 'fibrinogenBleed') {
      assert.equal(S.standardRescueCare, true);
      assert.equal(global.MENTOR.evaluate(S, 'drug', avoidedDrug).ok, false);
    }
    assert.equal(E.dischargeCheck(S).ok, false);
    while (S.running && S.t < MAX_MIN * 60 && !E.dischargeCheck(S).ok) {
      TREAT[id](S, S.t);
      step(S);
    }
    assert.equal(E.dischargeCheck(S).ok, true, S.cas.name + ' 应可使用常规支持路径出院');
    assert.ok(S.given.every(order => order.id !== avoidedDrug));
    const avoidedCost = substances.byId(avoidedDrug).cost;
    if (id === 'fibrinogenBleed') {
      const cryo = S.given.find(order => order.id === 'cryoprecipitate');
      assert.ok(cryo?.cost > 0 && cryo.cost < avoidedCost);
    } else {
      assert.ok(S.cost < avoidedCost, S.cas.name + ' 的常规支持费用应低于一份特效药');
    }
  }
}

function checkHeatstrokeCourseAndFrequency() {
  const early = () => E.create(G.generate(1, 13, ['heatstroke']));
  const advanceUntil = (S, time) => {
    while (S.running && S.t < time * 60) step(S);
    assert.equal(S.death, null);
  };
  const prompt = early(), delayed = early();
  assert.equal(prompt.heatstrokePresentation, 'early');
  assert.ok(prompt.temp > 41 && prompt.hepatotox === 0);
  for (const patient of [prompt, delayed]) E.give(patient, 'nacl', 1000);
  E.setEnv(prompt, 'cooling', true);
  advanceUntil(delayed, 6);
  E.setEnv(delayed, 'cooling', true);
  advanceUntil(prompt, 45);
  advanceUntil(delayed, 45);
  assert.ok(E.dischargeCheck(prompt).ok && prompt.hepatotox < 0.10);
  assert.ok(delayed.temp < 37.8 && delayed.hepatotox >= 0.25);
  assert.ok(E.dischargeCheck(delayed).majorReasons.some(reason => reason.includes('肝功能')));
  advanceUntil(delayed, 180);
  assert.ok(E.dischargeCheck(delayed).ok && delayed.coag > 0.90);

  const laterSpec = G.generateVersion(1, 633, HISTORICAL_TEACHING_VERSION);
  const later = E.create(laterSpec, laterSpec.patient);
  assert.deepEqual(laterSpec.cases, ['heatstroke']);
  assert.equal(later.heatstrokePresentation, 'postCooling');
  assert.equal(later.heatstrokePrehospitalTemp, 41.5);
  assert.ok(later.temp < 37.8 && later.gcs < 14 && later.heatstrokeCooled && !later.env.cooling);
  assert.ok(E.dischargeCheck(later).majorReasons.some(reason => reason.includes('肝功能')));
  E.orderTest(later, 'liver');
  E.orderTest(later, 'coag');
  E.give(later, 'nacl', 1000);
  advanceUntil(later, 30);
  assert.equal(E.reports(later, 'liver')[0].values.hepato, 0.32);
  assert.ok(E.reports(later, 'coag')[0].values.inr > 1.5);
  assert.ok(later.hepatotox > 0.40 && later.temp < 37.8);
  advanceUntil(later, 180);
  assert.ok(E.dischargeCheck(later).ok && later.coag > 0.90 && later.dialysisUntil < 0);
  const laterReplay = share.rebuild(share.parse(share.make(later)).data, E);
  assert.deepEqual(laterReplay.cas.admission, laterSpec.admission);
  assert.equal(laterReplay.heatstrokePresentation, 'postCooling');

  const oldReplay = share.rebuild({ c: 'gen', g: 7, d: 1, s: 91 }, E);
  assert.deepEqual(oldReplay.cas.cases, ['heatstroke']);
  assert.equal(oldReplay.cas.init.temp, 41.4);
  assert.match(oldReplay.cas.complaint, /持续暴露约四小时/);
  assert.equal(oldReplay.heatstrokePresentation, undefined);
  assert.notDeepEqual(G.generateVersion(1, 91, HISTORICAL_TEACHING_VERSION).cases, oldReplay.cas.cases);

  const intake = require('../prototype/intake.js');
  const ed = E.create(G.generateVersion(6, 276, HISTORICAL_TEACHING_VERSION));
  assert.equal(ed.heatstrokePresentation, 'postCooling');
  assert.deepEqual(intake.view(ed).known, []);
  assert.ok(intake.ask(ed, 'ems', 'prehospital').evidence.some(entry => /41\.5℃.*物理降温/.test(entry.text)));

  const frequencies = { heatstroke: [0, 0], highK: [0, 0] };
  for (let difficulty = 1; difficulty <= 6; difficulty++) {
    for (let seed = 0; seed < 1000; seed++) {
      const previous = G.generateVersion(difficulty, seed, 7);
      const current = G.generateVersion(difficulty, seed, HISTORICAL_TEACHING_VERSION);
      for (const [id, counts] of Object.entries(frequencies)) {
        counts[0] += Number(previous.cases.includes(id));
        counts[1] += Number(current.cases.includes(id));
      }
      if (previous.cases.some(id => Object.hasOwn(frequencies, id))) continue;
      assert.deepEqual(current.cases, previous.cases);
      assert.deepEqual(current.patient, previous.patient);
    }
  }
  const ratio = id => frequencies[id][1] / frequencies[id][0];
  assert.ok(ratio('heatstroke') > 0.43 && ratio('heatstroke') < 0.73);
  assert.ok(ratio('highK') > 0.68 && ratio('highK') < 0.84);
}

function checkCombinedDischarge() {
  const runCare = (S, limit) => {
    while (S.running && S.t < limit && !E.dischargeCheck(S).ok) {
      for (const id of S.cas.cases) TREAT[id](S, S.t);
      step(S);
    }
    assert.equal(E.dischargeCheck(S).ok, true, E.dischargeCheck(S).reasons.join('；'));
  };

  const pancreatic = E.create(G.generate(3, 101, ['pancreatitis', 'liverFailure']));
  runCare(pancreatic, 6 * 3600);  // Allow time for HBV suppression alongside pancreatitis care.
  assert.ok(pancreatic.lactProd < 0.07, '补液恢复灌注后胰腺炎的乳酸驱动回落');

  const chronic = G.generateVersion(3, 547, HISTORICAL_TEACHING_VERSION);
  assert.deepEqual(chronic.cases, ['apap', 'ptx']);
  const treated = E.create(chronic);
  runCare(treated, 3 * 3600);
  assert.ok(treated.cr > 130 && treated.cr <= chronic.apapRenalDischargeLimit);
  assert.ok(chronic.observations({ ...treated, t: 7200 - 1e-8 }).length === 0, '留观结束按模拟时钟精度判断');

  const rising = { ...treated, cr: treated.cr + 10 };
  assert.ok(E.dischargeCheck(rising).reasons.some(reason => reason.includes('肌酐回升')));
  const legacy = JSON.parse(JSON.stringify({ ...treated, cas: undefined, akiObservation: undefined }));
  const restored = Object.assign(E.create(chronic), legacy);
  E.restoreDischargeObservation(restored, legacy);
  assert.match(E.dischargeCheck(restored).reasons.join('；'), /肾功能需连续留观 30/);
  runCare(restored, treated.t + 3600);
}

function checkBiliaryPancreatitis() {
  const ultrasound = 'biliary_us';
  const ercp = E.ACTIONS.ercp;
  const stoneReason = /胆总管.*结石/;
  const restore = S => {
    const saved = JSON.parse(JSON.stringify({ ...S, cas: undefined }));
    const restored = Object.assign(E.create(S.cas, S.patient), saved);
    E.restorePatient(restored, saved);
    E.restoreDischargeObservation(restored, saved);
    return restored;
  };
  const advanceCare = (S, stop) => {
    while (S.running && S.t < 6 * 3600 && !stop()) {
      for (const id of S.cas.cases) TREAT[id](S, S.t);
      step(S);
    }
    assert.ok(stop(), E.dischargeCheck(S).reasons.join('；'));
  };

  const oldCode = 'HX2-eyJ2IjoyLCJjIjoiZ2VuIiwicyI6MzA1MjksImciOjExLCJkIjo3LCJwIjp7Im4iOiLlvKDmtakiLCJ4Ijoi55S3IiwiYSI6MzksInciOjg2LCJoIjoxNzl9fQ-z78m';
  const legacy = share.rebuild(share.parse(oldCode).data, E);
  assert.equal(legacy.cas.genVersion, 11);
  assert.equal(legacy.patient.name, '张浩');
  assert.deepEqual(legacy.cas.cases, ['pancreatitis', 'edema', 'aki']);
  assert.equal(legacy.biliaryType, undefined);
  assert.equal(E.orderTest(legacy, ultrasound), null);
  assert.equal(E.ercpAssessment(legacy).status, 'unavailable');
  const legacyReasons = E.dischargeCheck(legacy).reasons.join('；');
  assert.match(legacyReasons, /有效循环血量.*尿量.*肌酐/);
  assert.doesNotMatch(legacyReasons, stoneReason);
  const volumeReason = vol => E.dischargeCheck({ ...legacy, vol }).reasons.find(reason => reason.startsWith('有效循环血量'));
  assert.equal(volumeReason(3.87), '有效循环血量 3.87 L，出院目标 ≥3.90 L');
  assert.equal(volumeReason(3.8999), '有效循环血量 略低于 3.90 L，出院目标 ≥3.90 L');
  assert.equal(volumeReason(3.90), undefined);
  Object.assign(legacy, G.BASE, { ph: 7.4 });
  E.restoreDischargeObservation(legacy, legacy);
  const observation = E.dischargeCheck(legacy);
  assert.match(observation.reasons.join('；'), /急性肾损伤需连续留观/);
  legacy.t = observation.observationEndsAt;
  assert.equal(E.signDischarge(legacy).status, 'normal');

  const lowerDifficulty = E.create(G.generateVersion(6, 148, 12, ['pancreatitis']));
  assert.equal(E.orderTest(lowerDifficulty, ultrasound), null);
  assert.equal(E.ercpAssessment(lowerDifficulty).status, 'unavailable');
  const unrelated = E.create(G.generateVersion(7, 212, 12));
  assert.ok(!unrelated.tags.includes('pancreatitis'));
  assert.equal(E.TESTS[ultrasound].visible(unrelated), true);
  assert.equal(ercp.visible(unrelated), true);
  unrelated.t = E.orderTest(unrelated, ultrasound);
  E.pollTests(unrelated);
  assert.deepEqual(E.reports(unrelated, ultrasound)[0].values, { gallbladderStone: 0, bileDuctStone: 0 });

  for (const [seed, type, gallbladderStone, bileDuctStone] of [
    [148, 'none', 0, 0], [263, 'gallbladder', 1, 0], [273, 'duct', 0, 1],
  ]) {
    const spec = G.generateVersion(7, seed, 12);
    assert.ok(spec.cases.includes('pancreatitis'));
    const original = E.create(spec, spec.patient);
    const { ok, data } = share.parse(share.make(original));
    assert.ok(ok);
    assert.deepEqual([data.s, data.g, data.d], [seed, 12, 7]);
    const S = share.rebuild(data, E);
    assert.deepEqual(S.cas.cases, spec.cases);
    assert.deepEqual(S.cas.admission, spec.admission);
    assert.deepEqual(S.patient, spec.patient);
    assert.equal(S.biliaryType, type);
    assert.equal(S.bileDuctStoneRemoved, false);

    if (!bileDuctStone) {
      const unscanned = restore(S);
      advanceCare(unscanned, () => E.dischargeCheck(unscanned).ok);
      assert.equal(E.reports(unscanned, ultrasound).length, 0);
      assert.equal(E.signDischarge(unscanned).status, 'normal');
    } else {
      assert.match(E.dischargeCheck(S).majorReasons.join('；'), stoneReason);
    }

    assert.equal(E.ercpAssessment(S).status, 'requiresImaging');
    ercp.apply(S);
    assert.equal(S.cost, 0);
    const readyAt = E.orderTest(S, ultrasound);
    assert.ok(readyAt > S.t);
    assert.equal(E.orderTest(S, ultrasound), readyAt);
    assert.equal(E.ercpAssessment(S).status, 'pending');
    ercp.apply(S);
    assert.equal(S.cost, E.TESTS[ultrasound].cost);
    assert.equal(E.reports(S, ultrasound).length, 0);
    advanceCare(S, () => E.reports(S, ultrasound).length === 1);
    const [report] = E.reports(S, ultrasound);
    assert.deepEqual(report.values, { gallbladderStone, bileDuctStone });

    if (!bileDuctStone) {
      const cost = S.cost;
      assert.equal(E.ercpAssessment(S).status, 'contraindicated');
      ercp.apply(S);
      assert.equal(S.cost, cost);
      assert.equal(S.bileDuctStoneRemoved, false);
      assert.equal(E.reports(S, 'ercp').length, 0);
      continue;
    }

    advanceCare(S, () => {
      const { reasons } = E.dischargeCheck(S);
      return reasons.length === 1 && stoneReason.test(reasons[0]);
    });
    const premature = E.signDischarge(restore(S));
    assert.equal(premature.status, 'failed');
    assert.match(premature.majorReasons.join('；'), stoneReason);

    E.orderTest(S, ultrasound);
    assert.equal(E.ercpAssessment(S).status, 'indicated');
    const cost = S.cost;
    ercp.apply(S);
    assert.equal(S.bileDuctStoneRemoved, true);
    assert.equal(S.bileDuctStoneRemovedAt, S.t);
    assert.equal(S.cost, cost + ercp.cost);
    assert.equal(E.reports(S, 'ercp').length, 1);
    assert.equal(E.dischargeCheck(S).ok, true);

    const restored = restore(S);
    assert.equal(restored.bileDuctStoneRemovedAt, S.t);
    ercp.apply(restored);
    assert.equal(restored.cost, S.cost);
    assert.equal(E.reports(restored, 'ercp').length, 1);
    advanceCare(restored, () => E.reports(restored, ultrasound).length === 2);
    E.orderTest(restored, ultrasound);
    advanceCare(restored, () => E.reports(restored, ultrasound).length === 3);
    const scans = E.reports(restored, ultrasound);
    assert.deepEqual(scans.map(scan => scan.values.bileDuctStone), [1, 1, 0]);
    assert.equal(scans[1].sampledAt, restored.bileDuctStoneRemovedAt);
    assert.ok(scans[1].reportedAt > restored.bileDuctStoneRemovedAt);
    assert.match(scans[2].rows.map(row => row.value).join('；'), /取石后.*未见明确残余结石/);
    assert.equal(E.signDischarge(restored).status, 'normal');
  }
}

if (require.main === module) {
  checkEmergencyCases();
  checkStandardRescueCare();
  checkHeatstrokeCourseAndFrequency();
  checkCombinedDischarge();
  checkBiliaryPancreatitis();
  for (const sub of substances.ALL) {
    const exposure = sub.cls === '病毒' || sub.cls === '细菌';
    assert.ok(Number.isFinite(sub.cost) && (exposure ? sub.cost === 0 : sub.cost > 0),
      `物质 ${sub.id} 缺少有效模拟费用`);
  }
  for (const [cell, product] of [['c_rbc', 'prbc'], ['c_plasma', 'ffp']]) {
    const unit = substances.byId(cell);
    const pack = substances.byId(product);
    assert.equal(unit.cost / unit.dose, pack.cost / pack.dose, `${cell} 与 ${product} 的单位费用应一致`);
  }
  assert.deepEqual(substances.search('罗氏芬').map(s => s.id), ['ceftriaxone']);
  for (const [brand, generic] of [['先锋必', '头孢哌酮'], ['泰能', '亚胺培南/西司他丁']]) {
    assert.deepEqual(substances.search(brand), [], brand + ' 不可代开其他药物');
    assert.deepEqual(substances.searchUnlistedDrugs(brand), [generic]);
  }
  // 这两个种子在生成器 v3 分别会抽到不相符的老年与 2 型糖尿病体质。
  const young = G.generateVersion(5, 331, 4);
  assert.deepEqual([young.patient.age, young.traits.length, young.traits.some(t => t.id === 'elderly_renal')], [34, 2, false]);
  const dka = G.generateVersion(5, 13, 4);
  const type2 = G.generateVersion(5, 0, 4);
  assert.ok(dka.comorbidities.includes('1 型糖尿病') && dka.complaint.includes('停用胰岛素')
    && dka.traits.length === 2 && dka.traits.every(t => t.id !== 't2dm')
    && type2.traits.some(t => t.id === 't2dm') && type2.comorbidities.includes('2 型糖尿病')
    && type2.admission.background.filter(item => item.includes('糖尿病')).join() === '2 型糖尿病',
  '糖尿病分型应与停药史、体质和入院背景一致');

  if (TRACE) {
    traceOne(TRACE, 'treat', SEEDS[0]);
    traceOne(TRACE, 'none', SEEDS[0]);
    process.exit(0);
  }

  /* ---------- 主流程 ---------- */
  const MODS = G.MODULES.filter(m => (!ONLY || m.id === ONLY) && (m.weight || 0) > 0);  /* weight=0 视为停用 */
  const rows = [];
  let pass = true;
  // 六小时内仍可能保有循环和呼吸，未治疗的病例须继续满足出院拦截。
  const noDeathQuota = new Set([
    'hyponatremia', 'myxedema', 'dka', 'hypogly', 'apap', 'htnEmergency', 'hhs', 'co',
    'heatstroke', 'liverFailure', 'burn', 'seizure', 'preeclampsia', 'mtxDelayed',
  ]);

  for (const m of MODS) {
    const probe = E.create(G.generate(Math.max(2, G.minimumDifficulty(m)), 7, [m.id]));
    let hintCount = 0;
    try { hintCount = global.MENTOR.hints(probe).length; } catch (e) { hintCount = -1; }

    const treatRuns = SEEDS.map(s => runOne(m.id, s, 'treat'));
    const noneRuns = SEEDS.map(s => runOne(m.id, s, 'none'));
    const treatOk = treatRuns.filter(r => r.outcome === '出院').length;
    const untreated = noneRuns.filter(r => r.S.heatstrokePresentation !== 'postCooling');
    const previouslyCooled = noneRuns.filter(r => r.S.heatstrokePresentation === 'postCooling');
    const noneBad = untreated.filter(r => r.outcome !== '出院').length;
    const noneDead = untreated.filter(r => r.outcome === '死亡').length;
    // 入院前已降温的热射病可最终恢复。仍要观察降温后的肝功能继续恶化。
    const lateCourseFailures = previouslyCooled.filter(r => r.peakHeatstrokeLiverInjury < 0.40);
    // 专科病例包含有脉稳定型，留观期间强制死亡会扭曲自然病程。
    const specialist = (m.since ?? 1) > HISTORICAL_TEACHING_VERSION && G.minimumDifficulty(m) === G.maximumDifficulty();
    const needDeath = specialist || noDeathQuota.has(m.id) ? 0 : 0.7;
    const requiredHints = specialist ? 0 : 2; // 专科首诊依靠主动取得证据。
    const ok = treatOk / SEEDS.length >= 0.9
            && noneBad === untreated.length
            && noneDead >= untreated.length * needDeath
            && lateCourseFailures.length === 0
            && hintCount >= requiredHints;
    if (!ok) pass = false;

    rows.push({
      id: m.id, name: m.name, hintCount, requiredHints, needDeath,
      treatOk, treatN: SEEDS.length,
      noneBad, noneDead, noneN: untreated.length,
      treatAvg: Math.round(treatRuns.reduce((s, r) => s + r.min, 0) / treatRuns.length),
      noneAvg: Math.round(noneRuns.reduce((s, r) => s + r.min, 0) / noneRuns.length),
      ok, treatRuns, noneRuns, untreated, lateCourseFailures,
    });
  }

  /* ---------- 输出 ---------- */
  const pad = (s, n) => {
    s = String(s);
    let w = 0;
    for (const ch of s) w += ch.charCodeAt(0) > 255 ? 2 : 1;
    return s + ' '.repeat(Math.max(0, n - w));
  };

  console.log('');
  console.log(`病理模块内容回归（每模块 ${SEEDS.length} 例，规范治疗 vs 完全不管）`);
  console.log('='.repeat(112));
  console.log(pad('模块', 22) + pad('导师规则', 10) + pad('规范治疗出院', 16) + pad('完全不管恶化', 16) + pad('其中死亡', 11) + pad('治疗均时', 11) + '结论');
  console.log('-'.repeat(112));
  for (const r of rows) {
    console.log(
      pad(r.name, 22) +
      pad(r.hintCount + ' 条', 10) +
      pad(`${r.treatOk}/${r.treatN}（${Math.round(r.treatOk / r.treatN * 100)}%）`, 16) +
      pad(r.noneN ? `${r.noneBad}/${r.noneN}（${Math.round(r.noneBad / r.noneN * 100)}%）` : '—', 16) +
      pad(`${r.noneDead}/${r.noneN}`, 11) +
      pad(r.treatAvg + ' min', 11) +
      (r.ok ? 'PASS' : 'FAIL')
    );
  }
  console.log('-'.repeat(112));
  const treatAll = rows.reduce((s, r) => s + r.treatOk, 0);
  const treatTotal = rows.reduce((s, r) => s + r.treatN, 0);
  const deadAll = rows.reduce((s, r) => s + r.noneDead, 0);
  const noneTotal = rows.reduce((s, r) => s + r.noneN, 0);
  console.log(pad('合计', 22) + pad('', 10) + pad(`${treatAll}/${treatTotal}（${Math.round(treatAll / treatTotal * 100)}%）`, 16)
    + pad('', 16) + pad(`${deadAll}/${noneTotal}（${Math.round(deadAll / noneTotal * 100)}%）`, 11));

  const fails = rows.filter(r => !r.ok);
  if (fails.length) {
    console.log('\n不达标明细：');
    for (const r of fails) {
      for (const x of r.treatRuns.filter(x => x.outcome !== '出院'))
        console.log(`  [治疗失败] ${r.id} seed=${x.seed} → ${x.outcome}（${x.min} min）${x.reason}`);
      for (const x of r.untreated.filter(x => x.outcome === '出院'))
        console.log(`  [自然病程过轻] ${r.id} seed=${x.seed} → 未处理也出院（${x.min} min）`);
      for (const x of r.lateCourseFailures)
        console.log(`  [院前降温后病程过轻] ${r.id} seed=${x.seed} → 未见预期的迟发肝损`);
      if (r.noneDead / r.noneN < r.needDeath)
        console.log(`  [致死率不足] ${r.id} 只死 ${r.noneDead}/${r.noneN}`);
      if (r.hintCount < r.requiredHints) console.log(`  [导师规则不足] ${r.id} 只有 ${r.hintCount} 条`);
    }
  }

  if (VERBOSE) {
    console.log('\n逐例明细：');
    for (const r of rows) {
      console.log(`\n## ${r.name}（${r.id}）`);
      for (let i = 0; i < SEEDS.length; i++) {
        const a = r.treatRuns[i], b = r.noneRuns[i];
        console.log(`  seed=${SEEDS[i]}  规范治疗: ${a.outcome.padEnd(3)} ${String(a.min).padStart(3)}min ¥${String(a.cost).padStart(4)}  ${a.reason}`);
        console.log(`              完全不管: ${b.outcome.padEnd(3)} ${String(b.min).padStart(3)}min  ${b.reason}`);
      }
    }
  }

  /* ---------- 成就模块冒烟测试 ---------- */
  const achFails = [];
  A.reset();
  const fake = (over) => Object.assign({
    t: 600, discharged: true, cost: 200, penalties: 0, arrests: 0, tags: ['highK'],
    tests: {}, log: [['00:10', '给予 葡萄糖酸钙 10mL（静推）', 'good']],
    cas: { name: '高钾血症' }, caseId: 'gen',
  }, over);
  A.evaluate(fake({}));
  if (!A.unlocked().has('first_discharge')) achFails.push('首例出院未解锁');
  if (!A.unlocked().has('sub10')) achFails.push('十分钟奇迹未解锁');
  A.evaluate(fake({ t: 1800, tags: ['sepsis'], log: [] }));
  if (A.unlocked().has('no_tests') === false) achFails.push('望闻问切未解锁');
  if (A.list.length < 10) achFails.push('成就数量不足 10');
  A.evaluate(fake({ t: 300, death: { reason: 'test' }, discharged: false, tags: ['bleed'] }));
  if (!A.unlocked().has('first_lesson')) achFails.push('第一课未解锁');
  A.evaluate(fake({ t: 400, tags: ['pe'] }));
  if (!A.unlocked().has('comeback')) achFails.push('触底反弹未解锁');
  if (!A.unlocked().has('three_specs')) achFails.push('三科会诊未解锁');
  A.reset();
  if (A.unlocked().size !== 0) achFails.push('reset 后未清空');

  console.log('\n成就系统：' + (achFails.length ? 'FAIL — ' + achFails.join('；') : `PASS（${A.list.length} 个成就，localStorage 持久化）`));
  console.log('病历归档逻辑：由 game.js 写入 localStorage(life.records)，浏览器用例见 tools/ui-check.js');
  console.log('\n总体：' + (pass && !achFails.length ? '全部 PASS' : '存在 FAIL') + '\n');
  process.exitCode = (pass && !achFails.length) ? 0 : 1;
}

module.exports = { TREAT, runOne, traceOne, MODULES: G.MODULES, SEEDS };


