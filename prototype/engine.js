/* =========================================================================
 * LIFE 临床工作站 — 生理引擎 v0.3「机制驱动」
 * 单文件、无依赖、可浏览器/Node 双跑。
 *
 * v0.3 重构要点（对应科学审查的结论：旧版"几乎所有病人 3–30 分钟自己痊愈"）：
 *   1) 新增 4 组状态量：组织间液/肺水、碳酸氢盐（真状态量）、Hill 氧解离+分流、
 *      氧输送 DO2。死亡不再靠"某指标阈值计时器"，而是靠 DO2 不足 / 累积损伤。
 *   2) 药物的血流动力学效应改成"瞬时浓度"而非"累计积分+指数衰减"，
 *      避免重复给药一路叠加到封顶（旧版肺水肿心率压不到 115 的直接原因）。
 *   3) 每个被替换的旧实现都在注释里标注「替代了原来的……」。
 * 设计原则不变：
 *   - 状态是显式变量，每一步用差分方程推进；
 *   - 药物有起效延迟与半衰期；
 *   - 一切可打印、可存档（serialize/deserialize）。
 * ========================================================================= */
(function (root) {
'use strict';
let IDENTITY = null;      /* 测试用：固定病人身份；生产环境使用病例所带资料 */
const DIAGNOSTICS = root.LIFE_EXAMS || (typeof module !== 'undefined' && module.exports ? require('./exams.js') : null);
const FINANCE = root.LIFE_FINANCE || (typeof module !== 'undefined' && module.exports ? require('./finance.js') : null);
const ADVANCED = root.LIFE_ADVANCED_CARE || (typeof module !== 'undefined' && module.exports ? require('./advanced-care.js') : null);
const PE_INTERVENTION = root.PE_INTERVENTION || (typeof module !== 'undefined' && module.exports ? require('./pe-intervention.js') : null);
const EMERGENCY_CASES = root.EMERGENCY_CASES || (typeof module !== 'undefined' && module.exports ? require('./emergency-cases.js') : null);
const CARDIAC_EMERGENCIES = root.CARDIAC_EMERGENCIES || (typeof module !== 'undefined' && module.exports ? require('./cardiac-emergencies.js') : null);
const CORONARY_EMERGENCIES = root.CORONARY_EMERGENCIES || (typeof module !== 'undefined' && module.exports ? require('./coronary-emergencies.js') : null);
const isArrest = CARDIAC_EMERGENCIES?.isArrest ?? (S => S.rhythm !== 'sinus');
const hasPulse = S => !isArrest(S);
const VASCULAR = root.VascularAccess || (typeof module !== 'undefined' && module.exports ? require('./vascular-access.js') : null);
const { EXAMS, EXAM_GROUPS, TESTS, TEST_GROUPS } = DIAGNOSTICS;
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const lerp  = (a, b, k) => a + (b - a) * k;
const r1 = x => Math.round(x * 10) / 10;
const r2 = x => Math.round(x * 100) / 100;

/* 简化恒流容控：达到目标潮气量或送气时间上限即转入呼气。 */
const VENT_DEFAULT_RATE = 14;
const VENT_MIN_RATE = 6;
const VENT_MAX_RATE = 40;
const VENT_TIDAL_VOLUME = 450;
const VENT_MAX_INSPIRATORY_TIME = 1.2;
const VENT_DEFAULT_FLOW = 45;
const VENT_MIN_FLOW = 10;
const VENT_MAX_FLOW = 120;
const VENT_DEFAULT_FIO2 = 0.60;

function ventilatorSettings(S, changes = {}) {
  const active = !!S.vent;
  const flow = clamp(changes.flow ?? S.ventFlow ?? VENT_DEFAULT_FLOW, VENT_MIN_FLOW, VENT_MAX_FLOW);
  const rate = clamp(Math.round(changes.rate ?? S.ventRate ?? VENT_DEFAULT_RATE), VENT_MIN_RATE, VENT_MAX_RATE);
  const fio2 = clamp(changes.fio2 ?? S.ventFio2 ?? VENT_DEFAULT_FIO2, ROOM_AIR_OXYGEN, 1);
  const deliveryTime = active ? Math.min(VENT_MAX_INSPIRATORY_TIME, VENT_TIDAL_VOLUME * 60 / (flow * 1000)) : null;
  const deliveredTidalVolume = active ? Math.min(VENT_TIDAL_VOLUME, flow * 1000 * deliveryTime / 60) : null;
  return {
    active, flow, minFlow: VENT_MIN_FLOW, maxFlow: VENT_MAX_FLOW,
    rate, minRate: VENT_MIN_RATE, maxRate: VENT_MAX_RATE,
    fio2, minFio2: ROOM_AIR_OXYGEN, maxFio2: 1,
    targetTidalVolume: VENT_TIDAL_VOLUME, deliveredTidalVolume, deliveryTime,
    expiratoryTime: active ? 60 / rate - deliveryTime : null,
  };
}

function syncVentilator(S, settings) {
  S.ventFlow = settings.flow;
  S.ventRate = S.rr = settings.rate;
  S.ventFio2 = S.fio2 = settings.fio2;
  S.o2 = Number(S.fio2 > ROOM_AIR_OXYGEN);
  S.oxygenFlow = 0;
}

function setVentilatorSettings(S, changes) {
  if (!S.vent || ![changes.flow, changes.rate, changes.fio2].every(value =>
    value === undefined || Number.isFinite(value))) return false;
  const previous = ventilatorSettings(S);
  const next = ventilatorSettings(S, {
    ...changes, fio2: changes.fio2 === undefined ? undefined : r2(changes.fio2),
  });
  const labels = [];
  if (next.rate !== previous.rate) labels.push(`频率 ${next.rate} 次/分`);
  if (next.flow !== previous.flow) labels.push(`吸气流量 ${next.flow} L/min`);
  if (next.fio2 !== previous.fio2) labels.push(`FiO₂ ${Math.round(next.fio2 * 100)}%`);
  if (!labels.length) return false;
  syncVentilator(S, next);
  S.hadOxygenSupport = true;
  S.roomAirStableSince = null;
  const roomAir = next.fio2 !== previous.fio2 && next.fio2 === ROOM_AIR_OXYGEN;
  S.log.push(['操作', `呼吸机设为 ${labels.join('，')}${roomAir ? '，继续机械通气' : ''}`, 'info']);
  return true;
}

function setVentilatorFlow(S, flow) {
  return setVentilatorSettings(S, { flow });
}

function restoreVentilator(S, saved) {
  S.ventFlow = Number.isFinite(saved.ventFlow) ? saved.ventFlow : VENT_DEFAULT_FLOW;
  S.ventRate = Number.isFinite(saved.ventRate) ? saved.ventRate : VENT_DEFAULT_RATE;
  S.ventFio2 = Number.isFinite(saved.ventFio2) ? saved.ventFio2
    : S.vent && Number.isFinite(saved.fio2) ? saved.fio2 : null;
  const settings = ventilatorSettings(S);
  if (S.vent) syncVentilator(S, settings);
  else {
    S.ventFlow = settings.flow;
    S.ventRate = settings.rate;
    if (S.ventFio2 !== null) S.ventFio2 = settings.fio2;
  }
}

/* 氧解离曲线（Hill）：S = P^2.7 / (P^2.7 + 26.6^2.7) */
const HILL_P50 = 26.6, HILL_N = 2.7;
const HILL_P50_POWER = Math.pow(HILL_P50, HILL_N);
const hill = p => { const x = Math.pow(Math.max(1, p), HILL_N); return x / (x + HILL_P50_POWER); };
const inverseHill = saturation => HILL_P50 * Math.pow(saturation / (1 - saturation), 1 / HILL_N);
const MIN_VENOUS_PO2 = inverseHill(0.15);
const MAX_VENOUS_PO2 = inverseHill(0.85);
const BASE_DEAD_SPACE = 0.33;

/* 药物"体征类"效应键：这些键走瞬时浓度（S.mod），不走累计积分 */
const MOD_KEYS = ['hr', 'svr', 'sv', 'rr', 'spo2', 'temp', 'gcs'];
const DIURETICS_WITH_LEGACY_VOLUME_EFFECT = new Set(['furosemide', 'spironolactone', 'hydrochlorothiazide']);
const THYROID_THERAPY = new Set(['propylthiouracil', 'methimazole', 'hydrocortisone', 'dexamethasone', 'propranolol']);
const COOLING_TARGET = 38.5;
const WARMING_TARGET = 36.1;
const CRRT_TEMPERATURE_TARGET = 36.8;
const DISCHARGE_GLUCOSE_MIN = 4;
const DISCHARGE_GLUCOSE_MAX = 12;
const DKA_DISCHARGE_GLUCOSE_MAX_EXCLUSIVE = 11;
const DISCHARGE_K_MIN = 3.5;
const DISCHARGE_K_MAX = 5.5;
const potassiumTarget = `${DISCHARGE_K_MIN}–${DISCHARGE_K_MAX} mmol/L`;
/* 游戏出院评估的乳酸上限和重大异常阈值（mmol/L）。 */
const DISCHARGE_LACTATE_MAX = 2.5;
const DISCHARGE_LACTATE_MAJOR = 4;
/* 急性肾损伤的游戏留观窗口和肌酐趋势容差。 */
const AKI_OBSERVATION = 30 * 60;
const AKI_URINE_TARGET = 0.5;
const AKI_SEVERE_OLIGURIA = 0.3;
const AKI_URINE_FALL = 0.03;
const AKI_CREATININE_RISE = 5;
const AKI_POST_DIALYSIS_CREATININE_RISE = 10;
const AKI_CREATININE_LIMIT = 400;
const renalDischargeLimits = Object.freeze({
  observationSeconds: AKI_OBSERVATION,
  urineTarget: AKI_URINE_TARGET,
  severeOliguria: AKI_SEVERE_OLIGURIA,
  urineFall: AKI_URINE_FALL,
  creatinineRise: AKI_CREATININE_RISE,
  postDialysisCreatinineRise: AKI_POST_DIALYSIS_CREATININE_RISE,
  creatinineLimit: AKI_CREATININE_LIMIT,
});

function glucoseDischargeTarget(hasDka, includeDkaMinimum = false) {
  if (!hasDka) return `${DISCHARGE_GLUCOSE_MIN}–${DISCHARGE_GLUCOSE_MAX} mmol/L`;
  const minimum = includeDkaMinimum ? `≥${DISCHARGE_GLUCOSE_MIN} 且 ` : '';
  return `${minimum}<${DKA_DISCHARGE_GLUCOSE_MAX_EXCLUSIVE} mmol/L`;
}

function glucoseTargetSide(glucose, hasDka) {
  if (glucose == null) return null;
  if (glucose < DISCHARGE_GLUCOSE_MIN) return -1;
  const aboveTarget = hasDka ? glucose >= DKA_DISCHARGE_GLUCOSE_MAX_EXCLUSIVE : glucose > DISCHARGE_GLUCOSE_MAX;
  return aboveTarget ? 1 : 0;
}

function usesDkaGlucoseTarget(S) {
  return S.caseId === 'dka' || S.tags?.includes('dka');
}

function monitoredGlucose(S) {
  return Number.isFinite(S.glu) ? r1(S.glu) : null;
}

function assessDischargeGlucose(S) {
  const hasDka = usesDkaGlucoseTarget(S);
  const glucose = monitoredGlucose(S);
  return { glucose, target: glucoseDischargeTarget(hasDka, true), side: glucoseTargetSide(glucose, hasDka), hasDka };
}

function glucoseReviewStatus(S, startGlucose) {
  const { glucose, target, side, hasDka } = assessDischargeGlucose(S);
  const inTarget = side === 0;
  let reason = null;
  if (glucose == null) reason = 'missing';
  else if (inTarget) reason = 'target';
  else if (Number.isFinite(startGlucose)) {
    const start = r1(startGlucose);
    const startSide = glucoseTargetSide(start, hasDka);
    if (startSide && (side !== startSide || r1((glucose - start) * side) >= 2)) reason = 'worse';
  }
  return { glucose, target, inTarget, reason };
}

function temperatureStatus(temp) {
  if (!Number.isFinite(temp)) return '';
  if (temp < 35 || temp >= 39.5) return 'crit';
  return temp < WARMING_TARGET || temp > 37.5 ? 'warn' : '';
}

/* ---------------- 病例定义（旧版手工病例，保留兼容） ---------------- */
const CASES = {
  exploration: {
    id: 'exploration', name: '无病探索', exploration: true, diff: 1, cases: [], traits: [], tags: [], comorbidities: [],
    chief: '目前无不适。', complaint: '目前无不适，无已知急性疾病。',
    description: '从健康基线开始，观察检查和处置后的变化。',
    hint: '可观察健康基线及处置后的变化。', goals: [],
    get init() { return { ...(root.CASEGEN || require('./generator.js')).BASE }; },
  },
  hyperkalemia: {
    id: 'hyperkalemia',
    name: '高钾血症',
    comorbidities: ['慢性肾病'],
    age: 45, sex: '男', weight: 72, bloodType: 'A',
    chief: '心悸、乏力约 1 天',
      complaint: '2 天前起尿量明显减少，1 天前出现心悸、乏力并逐渐加重。既往慢性肾病 3 期。',
    init: {
      vol: 4.25, k: 6.8, na: 134, cl: 100, ca: 1.15, hco3: 14, lac: 3.4, glu: 5.6,
      cr: 268, bun: 18.2, hb: 112, wbc: 8.1, plt: 210,
      temp: 37.8, gcs: 13,
      hr: 131, sv: 44, svr: 13.6, cvp: 3,
      rr: 28, pao2: 62, paco2: 31, spo2: 91,
      uo: 0.3,
      kProd: 0.160, lactProd: 0.02, insulinBase: 0.55, contractility: 0.74,
      ecfVd: 12, renalFactor: 0.30,
    },
    goals: [`血钾维持 ${potassiumTarget}`, '收缩压维持 ≥ 90', '避免心脏骤停'],
    hint: '高钾的心电图改变先于症状。先保护心肌，再想办法把钾挪走。',
  },
  dka: {
    id: 'dka', name: '糖尿病酮症酸中毒',
    comorbidities: ['1 型糖尿病'],
    age: 23, sex: '女', weight: 58, bloodType: 'O',
    chief: '恶心、呕吐约 1 天',
      complaint: '3 天前起多饮、多尿，1 天前出现恶心、呕吐，今晨嗜睡。1 型糖尿病，自行停用胰岛素。',
    init: {
      vol: 3.6, k: 4.9, na: 130, cl: 98, ca: 1.12, hco3: 8, lac: 2.6, glu: 28.5,
      cr: 156, bun: 14.5, hb: 128, wbc: 14.2, plt: 260,
      temp: 37.2, gcs: 12,
      hr: 118, sv: 50, svr: 11.4, cvp: 2,
      rr: 30, pao2: 88, paco2: 27, spo2: 96,
      uo: 1.6, kProd: 0.012, lactProd: 0.03, insulinBase: 0.12,
      contractility: 0.8, ketoneProd: 0.16, ecfVd: 11,
    },
    goals: [`血糖 ${glucoseDischargeTarget(true)}`, 'pH 升至 7.30 以上', `血钾维持 ${potassiumTarget}`],
    hint: '补液是第一位的。胰岛素要小剂量持续，补钾要跟得上——治着治着血钾会掉。',
  },
  bleed: {
    id: 'bleed', name: '上消化道大出血',
    comorbidities: ['消化性溃疡'],
    age: 61, sex: '男', weight: 78, bloodType: 'B',
    chief: '黑便约 1 天，伴呕血',
      complaint: '1 天前起呕血 2 次、排黑便，起身时晕厥 1 次。长期服用阿司匹林。',
    init: {
      vol: 3.9, k: 4.1, na: 138, cl: 104, ca: 1.18, hco3: 21, lac: 2.9, glu: 7.2,
      cr: 96, bun: 24.5, hb: 78, wbc: 11.5, plt: 180,
      temp: 36.6, gcs: 14,
      hr: 124, sv: 48, svr: 9.6, cvp: 2,
      rr: 26, pao2: 78, paco2: 37, spo2: 94,
      uo: 0.4, kProd: 0.010, lactProd: 0.02, insulinBase: 0.9,
      contractility: 0.85, bleedRate: 0.012, ecfVd: 12,
    },
    goals: ['收缩压 ≥ 90 且心率 < 120', '血红蛋白 ≥ 80 g/L', '止血'],
    hint: '先补容量再谈输血。升压药不能替代容量。',
    extra: (S, issue = reason => reason) => {
      const out = [];
      if (!S.bleedStopped) out.push(issue('出血未止'));
      if (S.hb < 80) out.push(issue(`血红蛋白 ${Math.round(S.hb)}`, S.hb < 60));
      return out;
    },
  },
  sepsis: {
    id: 'sepsis', name: '感染性休克',
    comorbidities: ['肺部感染'],
    age: 67, sex: '男', weight: 70, bloodType: 'O',
    chief: '发热、咳嗽约 3 天',
      complaint: '3 天前起发热、咳嗽，1 天前出现意识模糊、尿量减少，皮肤花斑。',
    init: {
      vol: 3.70, k: 4.3, na: 132, cl: 98, ca: 1.15, hco3: 17, lac: 5.8, glu: 8.2,
      cr: 186, bun: 24.0, hb: 108, wbc: 19.5, plt: 140,
      temp: 39.2, gcs: 12,
      hr: 128, sv: 52, svr: 9.2, cvp: 2,
      rr: 28, pao2: 68, paco2: 30, spo2: 91,
      uo: 0.25, kProd: 0.012, lactProd: 0.06,
      insulinBase: 0.8, contractility: 0.80, infection: 0.78, ecfVd: 12,
    },
    goals: ['平均动脉压 ≥ 65', '乳酸下降', '感染控制'],
    hint: '先补液，再上血管活性药；抗生素越早越好，每拖一小时病死率都在涨。',
    extra: (S, issue = reason => reason) => {
      const out = [];
      if ((S.infection || 0) > 0.25) out.push(issue('感染未控制', S.infection > 0.5));
      if (S.temp > 38.0) out.push(`仍发热 ${S.temp.toFixed(1)}℃`);
      return out;
    },
  },
  opioid: {
    id: 'opioid', name: '阿片类药物过量',
    comorbidities: [],
    age: 29, sex: '女', weight: 55, bloodType: 'A',
    chief: '被发现呼之不应约 1 小时',
      complaint: '1 小时前被发现倒在房间内，呼之不应，呼吸浅慢，双侧瞳孔针尖样缩小。',
    init: {
      vol: 4.30, k: 4.2, na: 138, cl: 102, ca: 1.18, hco3: 26, lac: 1.6, glu: 5.4,
      cr: 78, bun: 4.5, hb: 128, wbc: 7.2, plt: 230,
      temp: 36.2, gcs: 5,
      hr: 58, sv: 62, svr: 14, cvp: 3,
      rr: 8, pao2: 45, paco2: 64, spo2: 78,
      uo: 0.5, kProd: 0.010, lactProd: 0.02,
      insulinBase: 0.9, contractility: 0.90, ecfVd: 12,
      preload: [['morphine', 12]],
      opioidTox: true,
    },
    goals: ['自主呼吸频率 ≥ 12', '意识恢复', '室内空气血氧 ≥ 94%', '完成阿片暴露后的观察'],
    hint: '呼吸抑制是致命的。纳洛酮起效快但半衰期短，可能需要重复给。',
  },
};

/* ---------------- 药物库（旧版手工药物，保留兼容；生成器走 SUBSTANCES） ---------------- */
const DRUGS = {
  calcium: { cost: 45, name: '葡萄糖酸钙', unit: 'mL', defaultDose: 10, routes: ['静推'],
    ke: 1.2, dur: 45,
    desc: '提高心肌阈电位，拮抗高钾的心脏毒性。起效 1–3 min，持续 30–60 min。不降钾。',
    apply: (S, dose) => { S.caProtectUntil = S.t + 45 * 60; S.log.push(['给药', '葡萄糖酸钙 10 mL 静推', 'good']); } },
  insulin: { cost: 28, name: '胰岛素', unit: 'U', defaultDose: 10, routes: ['静推', '输液', '泵入'],
    ke: 0.045, dur: 300,
    desc: '促钾向细胞内转移，同时降糖。起效 15–30 min，峰值 30–60 min，持续 4–6 h。必须配伍葡萄糖。',
    apply: (S, dose) => {
      S.eff.insulin = Math.min(3.5, S.eff.insulin + dose / 10);
      S.log.push(['给药', `胰岛素 ${dose} U`, 'good']);
    } },
  dextrose: { cost: 18, name: '50% 葡萄糖', unit: 'mL', defaultDose: 25, routes: ['静推'],
    ke: 1.5, dur: 30,
    desc: '高渗葡萄糖。配伍胰岛素防低血糖。单独使用不降钾。',
    apply: (S, dose) => {
      S.glu += dose * 0.5 * 50 / 10.8 / 10;
      S.log.push(['给药', `50% 葡萄糖 ${dose} mL 静推`, 'good']);
    } },
  bicarb: { cost: 22, name: '碳酸氢钠', unit: 'mL', defaultDose: 100, routes: ['静滴', '静推'],
    ke: 0.3, dur: 60,
    desc: '纠正代谢性酸中毒。仅在合并酸中毒时对降钾有效；过量致碱中毒、低钾、低钙抽搐。',
    apply: (S, dose, log = true, route = '静滴') => {
      /* 碳酸氢钠现在直接加 HCO₃ 状态量（替代原来加 hco3Extra 再被每拍重算覆盖） */
      const add = dose * (S.ph < 7.20 ? 0.055 : 0.030);
      S.hco3 = clamp(S.hco3 + add, 2, 40);
      if (S.tca > 0) applyDelta(S, 'tca', -0.12 * dose / 150);
      if (log) S.log.push(['给药', `碳酸氢钠 ${dose} mL ${route}`, S.ph < 7.20 ? 'good' : 'warn']);
    } },
  kcl: { cost: 12, name: '氯化钾', unit: 'mmol', defaultDose: 20, routes: ['静滴', '口服'],
    ke: 0.25, dur: 60,
    desc: '补充钾储备。禁止静脉推注。外周浓度 ≤40 mmol/L，速度 ≤10 mmol/h。',
    apply: (S, dose, log = true) => {
      S.k = clamp(S.k + dose / 12 * 0.45, 1.5, 9.5);
      if (log) S.log.push(['给药', `氯化钾 ${dose} mmol`, 'warn']);
    } },
  norepi: { cost: 60, name: '去甲肾上腺素', unit: 'μg/min', defaultDose: 8, routes: ['泵入'],
    ke: 1.6, dur: 8,
    desc: 'α₁ 激动，收缩血管提升血压。起效 1–2 min。单次医嘱按有限药效模拟。外渗可致组织坏死。',
    apply: (S, dose) => {
      const drug = DRUGS.norepi;
      const scale = dose / drug.defaultDose;
      S.pk ||= [];
      S.given ||= [];
      S.pk.push({ id: 'norepi', n: drug.name, t: S.t, route: drug.routes[0], onset: 1,
                  dur: drug.dur * (S.pkScale || 1), eff: { svr: 6, hr: 2 }, scale });
      S.given.push({ id: 'norepi', n: drug.name, d: dose, unit: drug.unit, route: drug.routes[0], t: S.t });
      S.eff.norepi += scale;
      if (scale > 0) markCirculatorySupport(S);
      S.log.push(['给药', `去甲肾上腺素 ${dose} μg/min 泵入`, 'good']);
    } },
  amiodarone: { cost: 88, name: '胺碘酮', unit: 'mg', defaultDose: 150, routes: ['静推'],
    ke: 0.12, dur: 240,
    desc: '多通道阻滞，延长动作电位时程。静推需缓慢，可致低血压。',
    apply: (S, dose) => { S.eff.amio += dose / 150; S.log.push(['给药', `胺碘酮 ${dose} mg`, 'good']); } },
  furosemide: { cost: 9, name: '呋塞米', unit: 'mg', defaultDose: 20, routes: ['静推'],
    ke: 0.5, dur: 120,
    desc: '袢利尿剂，促钾与水排出。肾功能不全时效果下降。',
    apply: (S, dose) => {
      S.diuresis = clamp((S.diuresis || 0) + dose / 20 * 2.0, 0, 9);
      S.log.push(['给药', `呋塞米 ${dose} mg`, 'good']);
    } },
  saline: { cost: 26, name: '生理盐水', unit: 'mL', defaultDose: 500, routes: ['静滴'],
    ke: 2.0, dur: 30,
    desc: '等渗晶体液，扩容。快速大量可致高氯性酸中毒。',
    apply: (S, dose, log = true) => {
      /* 晶体液按 30% 留血管内 / 70% 进组织间液分布（替代原来全额加到 vol） */
      applyDelta(S, 'vol', dose / 1000);
      S.cl = clamp(S.cl + dose * 0.0025, 95, 118);
      if (log) S.log.push(['给药', `生理盐水 ${dose} mL`, 'good']);
    } },
  prbc: { cost: 520, name: '浓缩红细胞', unit: 'U', defaultDose: 2, routes: ['输血'],
    ke: 1.0, dur: 60,
    desc: '提升携氧能力。1 U 约提升 Hb 10 g/L。',
    apply: (S, dose, log = true) => {
      /* 输血增加红细胞质量而不是直接写 hb（替代原来 S.hb += dose*10） */
      S.rbcMass += dose * 10 * S.vol;
      applyDelta(S, 'vol', dose * 0.25);
      if (log) S.log.push(['给药', `红细胞 ${dose} U`, 'good']);
    } },
  ppi: { cost: 35, name: '质子泵抑制剂', unit: 'mg', defaultDose: 80, routes: ['静推'],
    ke: 0.2, dur: 240,
    desc: '抑酸，稳定血凝块。上消化道出血的基础用药。',
    apply: (S, dose) => { S.eff.ppi += dose / 80; S.log.push(['给药', `PPI ${dose} mg`, 'good']); } },
};

// 手工药物库在物质目录未加载时也要走相同的输注时长。
const LEGACY_INFUSIONS = {
  insulin: { r: '输液', infusionMinutes: 60 },
  bicarb: { r: '静滴', infusionMinutesPerUnit: 0.1 },
  kcl: { r: '静滴', infusionMinutes: 30 },
  saline: { r: '静滴', infusionMinutesPerUnit: 0.03 },
  prbc: { r: '输血', infusionMinutesPerUnit: 10 },
};

/* ---------------- 操作 ---------------- */
const DELIVERY_DURATION = 10 * 60;
const CPR_ROUND_SECONDS = 120;
const ECPR_FLOW = 3;
const DEFIB_ENERGIES = Object.freeze([120, 150, 200]);
const DEFAULT_DEFIB_ENERGY = 200;
const DEFIB_CHARGE_SECONDS = Object.freeze({ 120: 5, 150: 7, 200: 10 });

function defibChargeSeconds(joules) {
  return DEFIB_CHARGE_SECONDS[joules];
}

function defibChargeStart(S) {
  return Math.max(S.defibChargeStartedAt ?? -Infinity, S.lastDefibrillationAt ?? -Infinity,
    S.lastCardioversionAt ?? -Infinity);
}

function defibChargeRemaining(S) {
  const duration = defibChargeSeconds(S.defibEnergy ?? DEFAULT_DEFIB_ENERGY);
  const start = defibChargeStart(S);
  if (!Number.isFinite(start)) return duration;
  const remaining = duration - Math.max(0, S.t - start);
  return remaining > 1e-7 ? remaining : 0;
}

function setDefibEnergy(S, joules) {
  if (!DEFIB_ENERGIES.includes(joules)) return false;
  if (S.defibEnergy !== joules && Number.isFinite(defibChargeStart(S))) {
    const charged = defibChargeSeconds(S.defibEnergy ?? DEFAULT_DEFIB_ENERGY) - defibChargeRemaining(S);
    S.defibChargeStartedAt = S.t - Math.min(charged, defibChargeSeconds(joules));
  }
  S.defibEnergy = joules;
  return true;
}

function arrestSupportPrompt(S) {
  return circuitFlowVA(S) >= ECPR_FLOW ? '维持 VA-ECMO 支持并复评灌注' : '继续按压';
}
const PROCEDURE_REVIEW_SECONDS = 10 * 60;

function caseDifficulty(S) {
  return S.diff ?? S.cas?.diff ?? S.intake?.difficulty ?? 1;
}

function allowsRiskyActions(S) {
  return S.cas?.exploration === true || caseDifficulty(S) >= 6;
}

function procedureRisk(S, baseRisk) {
  if (caseDifficulty(S) < 6) return 0;
  // ACS NSQIP motivates case- and procedure-specific risk. These coefficients model immediate
  // technical/physiologic failure in the game, not a clinical risk of complications or death.
  const circulatory = 0.22 * clamp((75 - S.map) / 45, 0, 1)
    + (S.rhythm === 'sinus' ? 0 : 0.12);
  const oxygenation = 0.13 * clamp((94 - S.spo2) / 25, 0, 1);
  const metabolic = 0.13 * clamp((7.30 - S.ph) / 0.45, 0, 1);
  const bleeding = 0.11 * clamp((0.85 - coagulation(S)) / 0.65, 0, 1)
    + 0.08 * clamp((100 - S.hb) / 65, 0, 1);
  return clamp(baseRisk + circulatory + oxygenation + metabolic + bleeding, 0, 0.85);
}

function procedureRoll(S, id, attemptNumber) {
  const patient = S.patient;
  const key = JSON.stringify([S.seed ?? S.cas?.seed ?? S.caseId, id, patient.name, patient.age, patient.weight, attemptNumber]);
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  return ((hash ^ (hash >>> 13)) >>> 0) / 2 ** 32;
}

function procedureRetryBlock(S, id, baseRisk) {
  const last = S.procedures?.[id]?.at(-1);
  if (last?.outcome !== 'failed') return null;
  const elapsed = S.t - last.t;
  if (elapsed >= PROCEDURE_REVIEW_SECONDS - 1e-7 || (elapsed > 1e-7 && procedureRisk(S, baseRisk) < last.risk - 0.01)) return null;
  return { reportId: last.reportId, reason: '先纠正上次失败时的风险因素，或间隔 10 个模拟分钟后复评再试' };
}

function chargeProcedure(S, amount, essential) {
  S.cost += amount;
  if (essential) S.essentialProcedureCost = (S.essentialProcedureCost || 0) + amount;
}

function deductActionScore(S, points, reason, severity = 'warn') {
  const receipt = ['操作', reason, severity, S.t];
  if (!S.cas?.exploration) {
    const deductions = S.actionDeductions ??= [];
    const previous = deductions.find(item => item.reason === reason);
    if (previous) {
      previous.count++;
      previous.points += points;
    } else deductions.push({ reason, points, count: 1 });
    receipt[6] = points;
  }
  S.log.push(receipt);
}

function resolveProcedure(S, id, name, cost, baseRisk, { alreadyCharged = false, essential = false } = {}) {
  if (!S.running || S.death || S.discharged || S.dischargeOutcome) {
    S.log.push(['操作', '当前病例已结束', 'warn']);
    return { ok: false, executed: false };
  }
  const risk = procedureRisk(S, baseRisk);
  if (risk === 0) {
    if (essential && !alreadyCharged) chargeProcedure(S, cost, essential);
    return { ok: true };
  }
  const blocked = alreadyCharged ? null : procedureRetryBlock(S, id, baseRisk);
  if (blocked) {
    S.log.push([fmt(S.t), `${name}暂缓重试，${blocked.reason}`, 'warn', S.t, blocked.reportId ?? null, true]);
    return { ok: false, executed: false, reportId: blocked.reportId };
  }
  // Each eligible attempt gets a fixed draw derived from its persisted sequence number.
  // Unfinished operations bill a simplified exploration/materials fee using game prices.
  const attempts = (S.procedures ??= {})[id] ??= [];
  const attemptNumber = attempts.length + 1;
  const roll = procedureRoll(S, id, attemptNumber);
  const success = roll >= risk;
  const charge = success || alreadyCharged ? cost : Math.round(cost * 0.45);
  const attempt = { t: S.t, attemptNumber, risk, roll, cost: charge, outcome: success ? 'completed' : 'failed' };
  attempts.push(attempt);
  if (!alreadyCharged) chargeProcedure(S, charge, essential);
  if (success) return { ok: true };

  const report = appendReport(S, { type: id, kind: 'procedure', name,
    sampledAt: S.t, reportedAt: S.t, rows: [
      { label: '术中结局', value: '本次操作失败，原治疗目标未达成', flag: '异常' },
      { label: '后续处置', value: '继续复苏并复评循环、氧合、酸碱和凝血状态' },
      { label: '本次计费', value: `¥${charge}${alreadyCharged ? '（介入已执行）' : '（探查与已用耗材）'}` },
    ] });
  attempt.reportId = report.id;
  S.log.push([fmt(S.t), `${name} → 术中失败，需继续复苏并复评`, 'bad', S.t, report.id, true]);
  return { ok: false, executed: true, reportId: report.id };
}

function setBleedingRate(S, site, rate) {
  S.bleedingSites[site] = rate;
  S.bleedRate = Object.values(S.bleedingSites).reduce((sum, value) => sum + value, 0);
  S.bleedStopped = S.bleedRate === 0;
}

function restoreBleeding(S, saved) {
  // Older saves have only one total rate. Preserve the amount and any completed hemostasis.
  if (saved.bleedingSites) return;
  const sites = Object.entries(S.bleedingSites);
  const total = sites.reduce((sum, [, rate]) => sum + rate, 0);
  if (!total) return;
  const remaining = saved.bleedStopped ? 0 : (saved.bleedRate ?? total);
  for (const [site, rate] of sites) setBleedingRate(S, site, remaining * rate / total);
}

function craniotomyAssessment(S) {
  if (!S.running) return { ok: false, status: 'ended', reason: '当前病例已结束' };
  if (S.cranied) return { ok: false, status: 'postoperative', reason: '血肿已清除，请继续术后观察' };
  const ct = reports(S, 'cthead').at(-1);
  const pending = S.tests?.cthead && !S.tests.cthead.done
    ? { ok: false, status: 'pending', reason: '头颅 CT 待回报，请继续监护并复评意识、瞳孔' } : null;
  if (!ct || S.t - (ct.sampledAt ?? ct.reportedAt ?? -Infinity) > 30 * 60) {
    const reason = ct ? '上次头颅 CT 距今超过 30 分钟，请紧急复查' : '请先取得急诊头颅 CT 报告';
    return pending ?? { ok: false, status: 'requiresCT', reason };
  }

  const volume = ct.values?.epiduralHematomaVolume;
  // 旧报告只有文字，仍可使用其已记录的出血及脑组织受压所见。
  const legacyFinding = volume == null && ct.rows?.find(row => row.label === '颅内')?.value;
  const legacyBlood = legacyFinding === '左颞部颅骨内板下见双凸形高密度影';
  const legacyCompression = volume == null && ct.rows?.some(row => row.label === '占位效应' && row.value === '可见邻近脑组织受压');
  if (volume > 30 || (legacyBlood && legacyCompression)) return { ok: true, status: 'indicated' };
  if (volume === 0 || legacyFinding === '未见明确急性出血影') {
    return pending ?? { ok: false, status: 'contraindicated', reason: '最近的头颅 CT 未见可清除的急性血肿；若病情进展，请复查 CT' };
  }
  if (volume == null && !legacyBlood) {
    return pending ?? { ok: false, status: 'requiresCT', reason: '旧报告未记录影像所见，请复查头颅 CT' };
  }

  const consciousness = reports(S, 'neuro').at(-1);
  const pupils = reports(S, 'pupils').at(-1);
  if (!Number.isFinite(consciousness?.values?.gcs) || S.t - consciousness.sampledAt > 5 * 60 ||
      !Number.isFinite(pupils?.values?.anisocoria) || S.t - pupils.sampledAt > 5 * 60) {
    return { ok: false, status: 'requiresExam', reason: 'CT 显示小血肿，请复评 GCS 和双侧瞳孔以判断手术指征' };
  }
  if (consciousness.values.gcs <= 8 && pupils.values.anisocoria === 1) return { ok: true, status: 'indicated' };
  return pending ?? { ok: false, status: 'contraindicated', reason: 'CT 显示小血肿，本次神经查体未达到手术指征；请继续严密观察及复查 CT' };
}

function ercpAssessment(S) {
  if (!S.running || S.death || S.discharged || S.dischargeOutcome) return { status: 'ended', reason: '当前病例已结束' };
  if (!TESTS.biliary_us.visible(S)) return { status: 'unavailable', reason: '本床未开放 ERCP 取石' };
  if (S.bileDuctStoneRemoved) return { status: 'completed', reason: '胆总管结石已取出' };
  const report = reports(S, 'biliary_us').at(-1);
  if (report?.values?.bileDuctStone === 1) return { status: 'indicated', reason: '本床肝胆超声已证实胆总管结石' };
  if (S.tests?.biliary_us && !S.tests.biliary_us.done) return { status: 'pending', reason: '肝胆超声待回报' };
  if (report?.values?.bileDuctStone === 0) return { status: 'contraindicated', reason: '本床肝胆超声未见胆总管结石' };
  return { status: 'requiresImaging', reason: '请先取得本床肝胆超声报告' };
}

const ACTIONS = {
  ...EMERGENCY_CASES?.actions({ setBleedingRate, resolveProcedure }),
  ...CARDIAC_EMERGENCIES?.actions({ hasPulse, bp, restoreSinusRhythm, refreshCardiacCirculation, updateCirculation,
    allowsRiskyActions, deductActionScore }),
  delivery: {
    name: '启动分娩流程', cost: 1600,
    desc: '启动重度子痫前期的产科处置。模拟流程耗时 10 分钟，胎盘娩出后母体血管痉挛才开始缓解。',
    apply: (S) => {
      if (!S.running) { S.log.push(['操作', '当前病例已停止推进', 'warn']); return; }
      if (!S.tags.includes('preeclampsia')) { S.log.push(['操作', '当前病例无分娩处置指征', 'warn']); return; }
      if (S.delivered) { S.log.push(['操作', '分娩流程已完成', 'warn']); return; }
      if (Number.isFinite(S.deliveryStartedAt)) { S.log.push(['操作', '分娩流程进行中', 'warn']); return; }
      S.deliveryStartedAt = S.t;
      S.log.push([fmt(S.t), '已启动分娩流程，预计 10 分钟后完成', 'good']);
    },
  },

  catheter: {
    name: '留置导尿', cost: 80,
    desc: '留置导尿管以监测尿量，急性尿潴留时可引流并为膀胱减压。',
    apply: (S) => {
      if (S.urineDrained) { S.log.push(['操作', '导尿管已在位', 'info']); return; }
      S.urineDrained = true;
      if (!S.tags.includes('bph')) {
        S.log.push(['操作', '留置导尿管，开始监测尿量', 'good']);
        return;
      }
      /* 膀胱内的潴留尿已经与循环分离，减压后逐步恢复尿量与肾清除。 */
      if (!S.tags.includes('aki')) S.renalFactor = Math.min(1, (S.renalFactor ?? 0.35) + 0.25);
      S.uo = urineOutput(S, clamp(computeMap(S) / 85, 0.12, 1.25));
      S.log.push(['操作', '留置导尿，引流潴留尿液并为膀胱减压', 'good']);
    },
  },

  pci: {
    name: '急诊 PCI（冠脉再通）', cost: 2600,
    desc: '急性 ST 段抬高心梗的确定性治疗：开通罪犯血管、挽救濒死心肌。时间就是心肌。',
    apply: (S) => {
      if (CORONARY_EMERGENCIES?.applyPci(S, resolveProcedure, ACTIONS.pci, appendReport)) return;
      if (S.reperfused) { S.log.push(['操作', '冠脉已再通，继续术后观察', 'info']); return; }
      if ((S.stemi || 0) > 0.1) {
        if (!resolveProcedure(S, 'pci', ACTIONS.pci.name, ACTIONS.pci.cost, 0.07).ok) return;
        S.stemi = Math.max(0, (S.stemi || 0) * 0.15);
        S.reperfused = true;
        S.reperfusionAt = S.t;
        S.log.push(['操作', '急诊 PCI → 罪犯血管开通，ST 段回落', 'good']);
      } else {
        deductActionScore(S, 4, '急诊 PCI 未启动：无急性冠脉闭塞证据');
      }
    },
  },

  craniotomy: {
    name: '开颅血肿清除', cost: 1800,
    desc: '根据急诊头颅 CT 和神经查体判断手术指征，清除血肿、缓解脑压迫。',
    apply: (S) => {
      const indication = craniotomyAssessment(S);
      if (!indication.ok) {
        const message = '开颅手术未启动：' + indication.reason;
        if (indication.status === 'contraindicated') deductActionScore(S, 5, message);
        else S.log.push(['操作', message, indication.status === 'postoperative' ? 'info' : 'warn']);
        return;
      }
      if (!resolveProcedure(S, 'craniotomy', ACTIONS.craniotomy.name, ACTIONS.craniotomy.cost, 0.09).ok) return;
      S.hematoma = 0;
      S.cranied = true;
      S.craniotomyAt = S.t;
      S.icp = Math.max(0, (S.icp || 0) - 0.5);
      S.log.push(['操作', '开颅血肿清除 → 脑压迫缓解', 'good']);
    },
  },

  lavage: {
    name: '洗胃', cost: 120,
    desc: '仅用于少数近期严重口服中毒。先评估摄入时间、禁忌和气道保护，短程清除部分未吸收的胃内毒物。',
    apply: startLavage,
  },
  hemoperfusion: {
    name: '血液灌流', cost: 900,
    desc: '通过吸附柱清除特定毒物。三环类抗抑郁药中毒不推荐血液灌流。',
    apply: (S) => {
      const reason = S.tca > 0 ? '三环类抗抑郁药中毒不推荐体外清除' : '当前无血液灌流指征';
      deductActionScore(S, 3, '血液灌流未启动：' + reason);
    },
  },

  pericardialDrain: {
    name: '心包引流管留置', cost: 320,
    desc: '穿刺只能救急；留置引流管持续引流，才能防止凝血性积血再次压塞。',
    apply: (S) => {
      if ((S.tamponade || 0) > 0.05 || S.pericDrain) {
        if (S.pericDrain) { S.log.push(['操作', '心包引流管已在位', 'info']); return; }
        if (!resolveProcedure(S, 'pericardialDrain', ACTIONS.pericardialDrain.name, ACTIONS.pericardialDrain.cost, 0.04).ok) return;
        S.pericDrain = 1;
        S.log.push(['操作', '心包引流管留置 → 持续引流，防止再填塞', 'good']);
      } else {
        deductActionScore(S, 3, '未留置心包引流管：无填塞证据');
      }
    },
  },

  pericardio: {
    name: '心包穿刺引流', cost: 460,
    desc: '心包填塞的救命操作：抽出积血后心室才能舒张。超声引导下剑突下穿刺。',
    apply: (S) => {
      if ((S.tamponade || 0) > 0.05) {
        if (!resolveProcedure(S, 'pericardio', ACTIONS.pericardio.name, ACTIONS.pericardio.cost, 0.04).ok) return;
        S.tamponade = Math.min(S.tamponade, Math.max(0.20, S.tamponade - 0.60));
        S.log.push(['操作', '心包穿刺 → 抽出不凝血，心包内压下降', 'good']);
      } else {
        deductActionScore(S, 3, '未启动心包穿刺：未见心包积液');
      }
    },
  },

  intubate: {
    name: '气管插管 + 机械通气', cost: 380,
    desc: '意识≤8 分、呼吸衰竭，或符合洗胃指征且需保护气道时插管。随后可调节机控频率、吸气流量和吸入氧浓度。',
    apply: (S) => {
      if (S.vent) { S.log.push(['操作', '已在机械通气中', 'warn']); return; }
      if (allowsRiskyActions(S) || S.gcs <= 8 || S.rr < 8 || S.spo2 < 88 || (S.airwayResistance || 0) > 0.55 ||
          (hasPulse(S) && lavageAssessment(S).status === 'airway')) {
        recordProcedureStimulus(S, '插管');
        S.vent = 1;
        const fio2 = S.ventFio2 ?? Math.max(S.fio2, VENT_DEFAULT_FIO2);
        syncVentilator(S, ventilatorSettings(S, { fio2 }));
        S.hadOxygenSupport = true;
        S.roomAirStableSince = null;
        S.log.push(['操作', `气管插管成功 → 机械通气，FiO₂ ${Math.round(S.fio2 * 100)}%`, 'good']);
      } else {
        deductActionScore(S, 3, '气管插管 → 当前有自主呼吸且意识尚可，暂不插管');
      }
    },
  },
  extubate: {
    name: '撤除机械通气', cost: 0,
    desc: '气道通畅、意识与自主呼吸恢复后拔管，继续观察呼吸与血氧。',
    apply: (S) => {
      if (!S.vent) { S.log.push(['操作', '当前未使用机械通气', 'info']); return; }
      const rr = S.spontaneousRr;
      const assessmentAge = S.t - S.respiratoryAssessmentAt;
      if (!allowsRiskyActions(S) && (S.gcs < 13 || isArrest(S) || S.map < 65 || !(assessmentAge >= 0 && assessmentAge <= 10) ||
          !(rr >= 10 && rr <= 25) || (S.airwayResistance || 0) > 0.25 || !(S.spontaneousCO2 <= 55) ||
          roomAirSaturation(S, S.spontaneousCO2) < 92)) {
        S.log.push(['操作', '撤机评估：气道、自主通气、氧合或循环尚未恢复，继续支持', 'warn']);
        return;
      }
      S.vent = 0;
      S.rr = hasPulse(S) ? S.spontaneousRr ?? S.rr : 0;
      S.oxygenFlow = oxygenFlowForFraction(S, S.fio2);
      updateOxygenSupply(S);
      S.hadOxygenSupport = true;
      S.roomAirStableSince = null;
      const support = S.oxygenFlow ? `继续以 ${S.oxygenFlow} L/min 吸氧并观察` : '改室内空气观察';
      monitorLavage(S);
      S.log.push(['操作', `撤除机械通气，${support}`, 'good']);
    },
  },
  pace: {
    name: '临时起搏', cost: 520,
    desc: '用于有自主脉搏、伴灌注不良的心动过缓，或三度房室传导阻滞伴严重缓慢逸搏。起搏后复评心率、血压与中央脉搏。',
    apply: (S) => {
      if (!S.running) return;
      if (S.paced) { S.log.push(['操作', '起搏器工作中', 'warn']); return; }
      if (!hasPulse(S)) { S.log.push(['操作', '未启动起搏。当前无自主脉搏，请按骤停节律评估抢救。', 'warn']); return; }
      const pressure = bp(S);
      const poorPerfusion = pressure.sys < 90 || pressure.map < 65 || S.gcs < 13;
      const slowEscape = S.rhythm === 'complete_block' && S.hr < 40;
      const slowRhythm = ['sinus', 'complete_block', 'af'].includes(S.rhythm) && S.hr < 50;
      if (!slowEscape && !(slowRhythm && poorPerfusion)) {
        S.log.push(['操作', '未启动起搏。当前未见伴低灌注的缓慢心律或严重缓慢逸搏。', 'warn']);
        return;
      }
      S.paced = 1;
      S.pacingStartedAt = S.t;
      if (S.rhythm === 'complete_block') {
        refreshCardiacCirculation(S);
        S.log.push(['操作', '临时起搏已启动，心室率 70 次/分。请查中央脉搏确认机械夺获。', 'good']);
      } else {
        S.hr = Math.max(S.hr, 62);
        updateCirculation(S);
        S.log.push(['操作', '临时起搏器置入 → 心率托底 62 次/分', 'good']);
      }
    },
  },

  needle: {
    name: '针刺减压', cost: 60,
    desc: '张力性气胸的救命操作：锁骨中线第二肋间粗针穿刺，减压后才谈得上循环。',
    apply: (S) => {
      if ((S.tensionPTX || 0) > 0.05) {
        relievePleuralPressure(S, Math.max(0.05, S.tensionPTX - 0.72));
        S.log.push(['操作', '针刺减压 → 胸腔内压下降，回心血量回升', 'good']);
      } else {
        deductActionScore(S, 3, '针刺减压 → 未见张力性气胸，操作无益');
      }
    },
  },
  chestTube: {
    name: '胸腔闭式引流', cost: 220,
    desc: '张力性气胸的确定性处理；减压后仍需引流，否则会复发。',
    apply: (S) => {
      if ((S.tensionPTX || 0) > 0) {
        if (!resolveProcedure(S, 'chestTube', ACTIONS.chestTube.name, ACTIONS.chestTube.cost, 0.04).ok) return;
        recordProcedureStimulus(S, '胸腔引流');
        relievePleuralPressure(S, 0);
        S.chestTubePlaced = true;
        S.log.push(['操作', '胸腔闭式引流完成 → 气胸解除', 'good']);
      } else {
        deductActionScore(S, 2, '胸腔闭式引流未启动：无气胸证据');
      }
    },
  },
  tourniquet: {
    name: '止血带 / 加压包扎', cost: 30,
    desc: '控制可见的肢体出血；内出血无效。压迫后仍要尽快手术或输血。',
    apply: (S) => {
      if (S.bleedingSites.trauma > 0 && S.externalBleed) {
        if (S.tourniquetApplied) { S.log.push(['操作', '外出血已加压包扎', 'info']); return; }
        S.tourniquetApplied = true;
        setBleedingRate(S, 'trauma', S.bleedingSites.trauma * 0.18);
        S.log.push(['操作', '止血带加压 → 外出血明显减少', 'good']);
      } else if (S.bleedRate && !S.bleedStopped) {
        deductActionScore(S, 3, '压迫止血 → 这是内出血，压迫无效');
      } else {
        S.log.push(['操作', '压迫止血 → 当前无明显出血', 'warn']);
      }
    },
  },
  surgery: {
    name: '急诊手术止血', cost: 1800,
    scope: '脾破裂、宫外孕破裂或肢体创伤出血',
    desc: '控制脾破裂、宫外孕破裂或肢体创伤的活动性出血，同时进行容量复苏。',
    apply: (S) => {
      const sites = ['trauma', 'ectopic', 'spleen'].filter(site => S.bleedingSites[site] > 0);
      if (sites.length) {
        if (!resolveProcedure(S, 'surgery', ACTIONS.surgery.name, ACTIONS.surgery.cost, 0.08).ok) return;
        for (const site of sites) setBleedingRate(S, site, 0);
        S.surgicalHemostasisAt = S.t;
        S.log.push(['操作', '急诊手术 → 出血点已控制', 'good']);
      } else {
        deductActionScore(S, 4, '急诊手术止血未启动。本术式处理脾破裂、宫外孕破裂或肢体创伤出血。坠落多发伤的腹腔出血见「创伤手术止血」。');
      }
    },
  },

  defib: {
    name: '电除颤', cost: 0,
    desc: '用于室颤或无脉性室速。120、150、200 J 分别需充电 5、7、10 个模拟秒，充满后确认放电。',
    apply: (S) => {
      if (!S.running) { S.log.push(['操作', '当前病例已结束', 'warn']); return; }
      const manualOverride = allowsRiskyActions(S);
      const shockable = S.rhythm === 'vf' || S.rhythm === 'pulseless_vt';
      const joules = S.defibEnergy ?? DEFAULT_DEFIB_ENERGY;
      if (shockable || manualOverride) {
        const remaining = defibChargeRemaining(S);
        if (remaining > 0) {
          const active = Number.isFinite(defibChargeStart(S));
          if (!active) S.defibChargeStartedAt = S.t;
          S.log.push(['操作', `除颤仪${active ? '正在重新充电' : '开始充电'} · ${joules} J，剩余 ${Math.ceil(remaining - 1e-7)} 秒`, 'info']);
          return;
        }
        S.lastDefibrillationAt = S.t;
      }
      if (shockable) {
        const early = Math.max(0, 1 - ((S._vfMin || 0) / 3.5));
        const timedEpinephrine = (S.pk || []).reduce((activity, order) => order.id === 'epi' && order.infusionMinutes
          ? activity + order.dose / 8 * infusionResponse(order, S.t) : activity, 0);
        const pressorActivity = Math.max((S.eff.norepi || 0) + timedEpinephrine, pumpEffect(S, 'norepi'), pumpEffect(S, 'dopamine'));
        const amiodarone = Math.max(S.eff.amio || 0, drugActivity(S, 'amiodarone'));
        const drugBonus = (amiodarone > 0.2 ? 0.15 : 0) + (pressorActivity > 0.3 ? 0.1 : 0);
        // 本轮低灌注缩短早期复律优势，之前各轮留下的心肌损伤也会影响本次电击。
        const metabolicStress = Math.max(clamp((7.1 - S.ph) / 0.3, 0, 1),
          clamp((S.k - 6.5) / 2, 0, 1), clamp((3 - S.k) / 1.2, 0, 1),
          clamp(((S.tca || 0) - 0.45) / 0.8, 0, 1));
        const earlyAdvantage = S.rhythm === 'pulseless_vt' ? 0.74 : 0.39;
        const fullEnergyChance = clamp(0.22 + earlyAdvantage * early + drugBonus
          - 0.20 * ischemicPerfusionStress(S) - 0.38 * arrestMyocardialInjury(S) - 0.12 * metabolicStress, 0.06, 0.97);
        const energyFactor = 0.68 + 0.32 * (joules - 120) / 80;
        if (Math.random() < fullEnergyChance * energyFactor) {
          finishDefibrillation(S);
        } else {
          S.log.push(['操作', `电除颤 ${joules} J → 未成功，${arrestSupportPrompt(S)}`, 'warn']);
        }
      } else if (manualOverride) {
        if (isArrest(S)) {
          deductActionScore(S, 5, `已释放非适应证电击 ${joules} J → ${S.rhythm === 'asystole' ? '心静止持续' : '心脏骤停持续'}`, 'bad');
          return;
        }
        S.inappropriateShockUntil = S.t + 120;
        S.sv = Math.max(8, S.sv * 0.82);
        S._vfRisk = (S._vfRisk || 0) + 0.42;
        if (S._vfRisk > VF_RISK_THRESHOLD) triggerVf(S);
        else updateCirculation(S);
        deductActionScore(S, 5, `已误用非同步电击 ${joules} J → ${S.rhythm === 'vf' ? '诱发室颤' : '心肌收缩暂时减弱'}`, 'bad');
      } else if (isArrest(S)) {
        deductActionScore(S, 5, S.rhythm === 'asystole' ? '电除颤 → 无效（心静止不能除颤）' : '电除颤 → 无效，当前为非可除颤节律', 'bad');
      } else {
        deductActionScore(S, 3, '电除颤 → 当前心律无非同步电击适应证');
      }
    },
  },
  cpr: {
    name: '胸外按压', cost: 0,
    desc: '提供一轮两分钟的按压灌注支持。保持气道通畅并评估通气。',
    apply: (S) => {
      if (!S.running) { S.log.push(['操作', '当前病例已结束', 'warn']); return; }
      const unnecessary = hasPulse(S) || circuitFlowVA(S) >= ECPR_FLOW;
      if (unnecessary && !allowsRiskyActions(S)) {
        S.log.push(['操作', hasPulse(S) ? '当前有自主循环，无胸外按压指征' : 'VA-ECMO 已建立足够流量，停止胸外按压', 'warn']);
        return;
      }
      if (S.cprUntil > S.t) {
        S.log.push(['操作', '当前胸外按压轮次仍在进行', 'info']);
        return;
      }
      S.cppProgress = (S.cppProgress || 0) + 1;
      S.mapBoost = 25;
      S.cprUntil = S.t + CPR_ROUND_SECONDS;
      S.cprUnnecessary = unnecessary;
      if (isArrest(S)) applyArrestPhysiology(S);
      if (unnecessary) {
        deductActionScore(S, 5, '已开始无指征按压，有胸壁损伤风险', 'bad');
      } else S.log.push(['操作', '开始胸外按压', 'good']);
    },
  },
  dialysis: {
    name: '血液透析', cost: 1800,
    desc: '3 个模拟小时内清除钾、尿素和肌酐，逐步补碱并调节其他电解质，容量过多时进行超滤。',
    apply: (S) => {
      const reason = dialysisStartBlocker(S);
      if (reason) {
        S.log.push(['操作', reason, S.dialysisUntil > S.t ? 'info' : 'warn']);
        return;
      }
      S.dialysisUntil = S.t + 180 * 60;
      if (S.tags.includes('aki')) S.akiObservation = null;
      S.log.push(['操作', '开始血液透析（预计 3 h），可通过床旁快速血气复查血钾', 'good']);
    },
  },
  oxygen: {
    name: '高流量吸氧', cost: 0,
    desc: '以最大供氧流量启动氧疗。机械通气时提高 FiO₂。',
    apply: (S) => {
      if (!S.vent) {
        if (!setOxygenFlow(S, OXYGEN_MAX_FLOW)) S.log.push(['操作', `当前供氧流量已为 ${OXYGEN_MAX_FLOW} L/min`, 'info']);
        return;
      }
      if (!setVentilatorSettings(S, { fio2: 1 })) S.log.push(['操作', '呼吸机 FiO₂ 已为 100%', 'info']);
    },
  },
  oxygen_off: {
    name: '停止吸氧', cost: 0,
    desc: '将供氧流量调至 0 L/min。使用呼吸机时只将 FiO₂ 调至 21%。',
    apply: (S) => {
      if (!S.vent) {
        if (!setOxygenFlow(S, 0)) S.log.push(['操作', '当前已改室内空气（0 L/min）', 'info']);
        return;
      }
      if (!setVentilatorSettings(S, { fio2: ROOM_AIR_OXYGEN })) {
        S.log.push(['操作', '呼吸机 FiO₂ 已为 21%，继续机械通气', 'info']);
      }
    },
  },
  hyponatremia_care: {
    name: '停用噻嗪并限制饮水', cost: 0,
    desc: '解除噻嗪与过量饮水引起的水潴留，配合复测血钠，按限额分阶段纠正。',
    apply: (S) => {
      if (!S.tags.includes('hypona')) { S.log.push(['操作', '当前病例无噻嗪相关低钠指征', 'info']); return; }
      S.hyponatremiaCauseControlled = true;
      S.log.push(['操作', '停用噻嗪并限制饮水，继续监测血钠', 'good']);
    },
  },
  ercp: {
    name: 'ERCP 取石', cost: 3200, visible: TESTS.biliary_us.visible,
    desc: '根据本床肝胆超声报告评估胆总管取石指征。',
    apply: (S) => {
      const { status, reason } = ercpAssessment(S);
      if (status !== 'indicated') {
        if (status === 'contraindicated') deductActionScore(S, 4, `ERCP 取石未启动：${reason}`);
        else S.log.push(['操作', reason, status === 'completed' ? 'info' : 'warn', S.t]);
        return;
      }
      chargeProcedure(S, ACTIONS.ercp.cost, true);
      S.bileDuctStoneRemoved = true;
      S.bileDuctStoneRemovedAt = S.t;
      const report = appendReport(S, { type: 'ercp', kind: 'procedure', name: ACTIONS.ercp.name,
        sampledAt: S.t, reportedAt: S.t, rows: [
          { label: '胆总管', value: '结石已取出，胆汁引流通畅' },
        ] });
      S.log.push(['操作', 'ERCP 取石成功，胆总管梗阻解除', 'good', S.t, report.id]);
    },
  },
  endoscopy: {
    name: '急诊内镜止血', cost: 2600,
    desc: '明确出血点并止血。需血流动力学相对稳定。',
    apply: (S) => {
      if (!(S.bleedingSites.bleed > 0)) { S.log.push(['操作', '内镜暂缓：无活动性消化道出血', 'warn']); return; }
      if (!allowsRiskyActions(S) && S.map < 65) {
        deductActionScore(S, 4, '内镜 → 血压过低，风险过高，暂缓', 'bad');
        return;
      }
      if (!resolveProcedure(S, 'endoscopy', ACTIONS.endoscopy.name, ACTIONS.endoscopy.cost, 0.05).ok) return;
      setBleedingRate(S, 'bleed', 0);
      const report = appendReport(S, { type: 'endoscopy', kind: 'procedure', name: '上消化道内镜',
        sampledAt: S.t, reportedAt: S.t, rows: [
          { label: '镜下所见', value: '上消化道内可见活动性出血', flag: '异常' },
          { label: '止血后复查', value: '本次内镜检查结束时未见继续出血' },
        ] });
      S.log.push(['操作', '内镜下止血成功', 'good', S.t, report.id]);
    },
  },
};

/* ---------------- 状态默认值 ---------------- */
function makeInsult() {
  return { hypox: 0, dysoxia: 0, acid: 0, hypercapnia: 0, shock: 0, hyperthermia: 0, hypogly: 0, icp: 0, hyperosmol: 0 };
}
function restoreMetabolicInjury(saved = {}) {
  const injury = {};
  for (const id of ['acid', 'hypogly', 'hyperthermia']) {
    const value = saved?.[id];
    injury[id] = Number.isFinite(value) ? clamp(value, 0, 1) : 0;
  }
  return injury;
}
function makeEnv() { return { heat: 0, cold: 0, exercise: 0, sleep: 0, cooling: 0, warming: 0 }; }
function makeMod() { return { hr: 0, svr: 0, sv: 0, rr: 0, spo2: 0, temp: 0, gcs: 0 }; }
function makeShunt() { return { airway: 0, clot: 0, edema: 0, op: 0, ptx: 0, other: 0 }; }

/* ---------------- 引擎主体 ---------------- */
function syncPatientFields(S) {
  const { sex, age, weight, height } = S.patient;
  Object.assign(S, { sex, age, weight, height });
}

function restorePatient(S, saved = S) {
  syncPatientFields(S);
  S.defibEnergy = DEFIB_ENERGIES.includes(saved.defibEnergy) ? saved.defibEnergy : DEFAULT_DEFIB_ENERGY;
  S.defibChargeStartedAt = Number.isFinite(saved.defibChargeStartedAt) ? Math.min(S.t, saved.defibChargeStartedAt) : null;
  // 旧版的 score 未参与结算。已生效的带教扣分及骤停计数仍由各自字段保存。
  delete S.score;
  restoreVascularAccess(S, saved.vascularAccess);
  ADVANCED.restore(S);
  if (S.death || S.discharged || S.dischargeOutcome) PE_INTERVENTION.finish(S);
  S.tpeBurdenRelief = Number.isFinite(saved.tpeBurdenRelief) ? clamp(saved.tpeBurdenRelief, 0, 1) : 0;
  if (S.traits && root.TRAITS) root.TRAITS.restore(S);
  // Keep the original clock/dose of pre-update orders; retire the former generic infection effect.
  for (const order of S.pk || []) {
    if (order.id === 'entecavir' && order.eff?.infection < 0) order.eff = { ...order.eff, infection: 0 };
  }
  /* 旧版高渗病例保存的 0.05 是增量。以重建病例的总肝糖输出为下限。 */
  if (S.tags?.includes('hhs')) S.glucoseIn = Math.max(S.glucoseIn || 0, S.cas?.init?.glucoseIn || 0);
  /* 旧版把肝损峰值和抽搐病程写进乳酸生成量。恢复病例基线，保留已积累的乳酸。 */
  if (!saved.lactateKineticsVersion && (saved.hepatotox > 0 || S.tags?.includes('seizure'))) {
    const baseline = S.cas?.init?.lactProd ?? 0.015;
    if (saved.lactProd > baseline) S.lactProd = baseline;
  }
  S.lactateKineticsVersion = 1;
  // 旧档仅保存总抽搐强度。无入院抽搐的病例可以恢复为药源性抽搐。
  const hasPrimarySeizure = S.tags?.includes('seizure') || S.cas?.init?.seizure > 0;
  const legacyDrugSeizure = hasPrimarySeizure ? 0 : S.seizure || 0;
  const drugSeizure = Number.isFinite(saved.drugSeizure) ? saved.drugSeizure : legacyDrugSeizure;
  S.drugSeizure = clamp(drugSeizure, 0, S.seizure || 0);
  // 旧档的累计预警暴露没有当前器官损伤信息，从恢复后的生理状态开始推进。
  S.metabolicInjury = restoreMetabolicInjury(saved.metabolicInjury);
  restoreGastricIngestions(S, saved);
  restoreCoagulation(S, saved);
  restoreKetoneBurden(S);
  restoreDiagnosticReports(S);
}

function restoreDrugCost(S, saved) {
  const hasDrugCost = Number.isFinite(saved.drugCost) && saved.drugCost >= 0;
  S.drugCost = hasDrugCost ? saved.drugCost : 0;
  // 旧档只保存诊疗总费用。从恢复时开始记录药费，保留原有总费用。
  S.drugCostPartial = hasDrugCost ? saved.drugCostPartial === true : saved.cost > 0;
}

function create(caseId, identity = IDENTITY) {
  const C = (caseId && typeof caseId === 'object') ? caseId : (CASES[caseId] || CASES.hyperkalemia);
  /* 病人身份：病例可提供，缺省则随机生成 */
  const randName = (sx) => {
    const SUR = ['王','李','张','刘','陈','杨','赵','黄','周','吴','徐','孙','马','朱','胡','郭','何','高','林','罗'];
    const MG = ['建国','志强','伟','磊','军','洋','勇','杰','涛','鹏','浩','宇','斌','超','明','刚','辉','强','东','峰'];
    const FG = ['秀英','丽','敏','静','娟','芳','燕','娜','婷','雪','琳','悦','慧','倩','萍','梅','兰','霞','洁','颖'];
    const p = sx === '女' ? FG : MG;
    return SUR[Math.floor(frand()*SUR.length)] + p[Math.floor(frand()*p.length)];
  };
  const frand = () => Math.random();
  const pt0 = { sex: C.sex, age: C.age, weight: C.weight, height: C.height, ...C.patient, ...identity };
  const sex0 = C.sexReq || pt0.sex || (frand() < 0.5 ? '男' : '女');
  const age0 = pt0.age ?? 20 + Math.floor(frand()*60);
  const wt0 = pt0.weight ?? (sex0 === '男' ? 62 : 55) + Math.round(frand()*28);
  const ht0 = pt0.height ?? Math.round((sex0 === '男' ? 172 : 160) + (frand()-0.5)*12);
  const patient = { name: pt0.name || C.patientName || randName(sex0), sex: sex0, age: age0, weight: wt0, height: ht0 };

  const S = {
    t: 0, speed: 1, running: true, patient,
    rhythm: 'sinus',
    drugs: [], eff: { insulin: 0, norepi: 0, amio: 0, furo: 0, ppi: 0 },
    pk: [], pumps: {}, benzoPkVersion: 1, mod: makeMod(), modBase: makeMod(),
    log: [], tests: {}, labSnap: {}, labPrevious: {}, lungExam: { latest: null, previous: null }, xrayReports: [],
    diagnosticReports: [],
    death: null, discharged: false, dischargeOutcome: null, defibEnergy: DEFAULT_DEFIB_ENERGY,
    criticalCondition: null, criticalCourses: {}, arrestStartedAt: null, arrestMechanism: null, arrestUnderlyingCause: null,
    arrestLowPerfusionSeconds: 0, arrestStablePerfusionSeconds: 0, arrestPerfusionRelapsedAt: null,
    arrestMyocardialBurden: 0, arrestMyocardialRecoveryMinutes: 0,
    delivered: false, deliveryStartedAt: null, deliveryAt: null,
    tpeBurdenRelief: 0,
    caProtectUntil: -1, dialysisUntil: -1, o2: 0, fio2: ROOM_AIR_OXYGEN, oxygenFlow: 0, mapBoost: 0,
    bleedStopped: false, cost: 0, drugCost: 0, drugCostPartial: false, events: [], arrests: 0, infection: 0,
    coag: 1.0, coagulationKineticsVersion: 1, tox: { benzo: 0, op: 0, apap: 0 }, env: makeEnv(),
    tensionPTX: 0, pleuralCollapseSince: null, reExpand: 0,
    bleedPressDep: 0, externalBleed: false, coHb: 0, vent: 0,
    ventFlow: VENT_DEFAULT_FLOW, ventRate: VENT_DEFAULT_RATE, ventFio2: null,
    paced: 0, tamponade: 0, tca: 0, hematoma: 0, stemi: 0, seizure: 0, drugSeizure: 0,
    addict: 0, lastOpioidAt: -1e9, withdraw: 0,

    /* ===== v0.3 新增状态量 ===== */
    interstitium: 11.0,          // 组织间液（L，正常 11）
    lungWater: 0.12,             // 肺水指数（0.12 = 正常，>0.5 = 肺水肿）
    pcwp: 9,                     // 肺毛细血管楔压（mmHg）
    rbcMass: null,               // 红细胞质量（hb = rbcMass / vol）
    naMass: null,                // 钠总量（mmol，ECF 内）
    freeWater: 0,                // ECF 游离水超出量（L）；na = naMass/(ecfVd+freeWater)
    sao2: 0.97, svo2: 0.72,
    shuntSrc: makeShunt(), shunt: 0,
    do2: 900, vo2: 250, do2Crit: 300, co: 5,
    opioidDepress: 0, naloxoneUntil: -1,
    airwayResistance: 0.05,      // 气道阻力（0–1）
    cholinergic: 0, acheActivity: 1, muscarinicBlock: 0,
    pvr: 1.8,                    // 肺血管阻力（Wood 单位量级）
    napqi: 0, gsh: 1, hepatotox: 0, lactateKineticsVersion: 1,
    svrDrive: 0, hrDrive: 0, tempDrive: 0, heatstrokeDrive: 0, thyroidHeatDrive: 0,
    icp: 0, naRate: 0, odsRisk: 0,
    vt: 450, vdvt: BASE_DEAD_SPACE, deadSpaceModelVersion: 1, vco2: 200,
    renalFactor: 1, crProd: 1.0, diuresis: 0,
    insulinLoad: 0, glucoseIn: 0,
    fatigue: 0, compReserve: 1,
    waterClear: 1,               // 自由水清除能力（SIADH 时下调）
    insult: makeInsult(),
    _naPrev: null,
  };
  /* 合并病例定义（后写覆盖前写） */
  Object.assign(S, C.init || {});
  S.hco3 += chronicRespiratoryBicarbonate(S);
  S.advancedCare = {};
  restoreVentilator(S, C.init ?? {});
  restoreOxygenFlow(S, C.init ?? {});
  S.bleedingSites = { ...(C.init?.bleedingSites || (C.id === 'bleed' ? { bleed: S.bleedRate } : {})) };
  if (Object.keys(S.bleedingSites).length) {
    S.bleedRate = Object.values(S.bleedingSites).reduce((sum, rate) => sum + rate, 0);
  }
  /* 嵌套对象必须逐个实例化，避免共享引用 */
  S.eff = Object.assign({ insulin: 0, norepi: 0, amio: 0, furo: 0, ppi: 0 }, C.init && C.init.eff || {});
  S.modBase = Object.assign(makeMod(), C.init && C.init.mod || {});
  S.mod = Object.assign({}, S.modBase);
  S.shuntSrc = Object.assign(makeShunt(), C.init && C.init.shuntSrc || {});
  S.insult = Object.assign(makeInsult(), C.init && C.init.insult || {});
  S.metabolicInjury = restoreMetabolicInjury();
  S.env = Object.assign(makeEnv(), C.init && C.init.env || {});
  S.tox = Object.assign({ benzo: 0, op: 0, apap: 0 }, C.init && C.init.tox || {});
  S.gastricIngestions = [];
  S.lavage = null;

  syncPatientFields(S);
  S.caseId = C.id;
  S.cas = C;
  S.vascularAccess = VASCULAR.createState(accessOrigin(S));
  if (root.TRAITS && C.traits) root.TRAITS.applyInit(S, C.traits, C.genVersion > 0 && C.genVersion < 4);
  // 本次胰岛素暴露后的入院读数已包含慢性糖代谢背景，保留体质对后续胰岛素储备的影响。
  if (C.init?.companionHypoglycemia) S.glu = C.init.glu;
  S.tags = C.tags || ({ hyperkalemia: ['highK'], dka: ['dka'], bleed: ['bleed'],
                        sepsis: ['sepsis'], opioid: ['opioid'] }[C.id] || []);
  if (hasAmnioticFluidEmbolism(S)) advanceAfePulmonaryLoad(S);
  /* 红细胞质量由初始 Hb 反推：之后 hb = rbcMass / vol（失血先丢全血、补液才稀释） */
  S.rbcMass = Math.max(20, S.hb * S.vol);
  /* 钠总量由初始 Na 反推 */
  S.cvp0 = S.cvp == null ? 4 : S.cvp;   // 基线 CVP
  S.naMass = S.na * (S.ecfVd + (S.freeWater || 0));
  if (S.na0 == null) S.na0 = S.na;
  S.hb = S.rbcMass / S.vol;
  // 肺淤血病例在首帧即按通气肺的氧分压混合分流血，与随后每拍的氧合计算一致。
  S.endCapillaryPo2 = S.tags.includes('edema')
    ? endCapillaryOxygenPressure(S, S.fio2 ?? 0.21, S.paco2)
    : S.pao2;
  updateOxygenation(S, S.svo2);
  S.pcwp = computePcwp(S);
  S.ph = computePh(S);
  S.history = [];
  if (S.preload && root.SUBSTANCES) {
    for (const [id, dose] of S.preload) give(S, id, dose, undefined, false);
    S.log = [];
    S.preload = null;
  }
  if (S.opioidTox) S.opioidDepress = 1;
  restoreKetoneBurden(S);
  /* 首帧自洽：跑一拍真实 tick（1 秒），再把时间/日志/给药记录回滚。
     这样所有代数式都走 tick 里的同一份代码，不会再出现"两份公式不同步"。 */
  (function settle() {
    const t0 = S.t, log0 = S.log.slice(), hist0 = (S.history || []).slice();
    const given0 = (S.given || []).slice(), pk0 = (S.pk || []).slice();
    const cost0 = S.cost, drugCost0 = S.drugCost, rescueDrugCost0 = S.rescueDrugCost;
    const coverageCost0 = S.coverageCost ? { ...S.coverageCost } : undefined;
    S.pk = pk0.filter(order => !order.infusionMinutes);
    try { tick(S, 1); } catch (err) { /* 首帧失败不影响创建 */ }
    S.t = t0; S.log = log0; S.history = hist0;
    S.given = given0; S.pk = pk0; S.cost = cost0; S.drugCost = drugCost0;
    S.rescueDrugCost = rescueDrugCost0;
    S.coverageCost = coverageCost0;
    S.death = null; S.discharged = false; S.running = true;
    S.criticalCondition = null; S.criticalCourses = {};
    S.arrestStartedAt = isArrest(S) ? S.t : null;
    S.arrestLowPerfusionSeconds = 0; S.arrestStablePerfusionSeconds = 0;
    S.arrestPerfusionRelapsedAt = null;
    S.arrestMyocardialBurden = 0;
    S.arrestMyocardialRecoveryMinutes = 0;
    if (S.severeHypotensionSince != null) S.severeHypotensionSince = S.t;
    if (S.severeHypoxemiaSince != null) S.severeHypoxemiaSince = S.t;
  })();
  // The settling tick must not consume the residual amount declared at admission.
  S.gastricIngestions = normalizeGastricIngestions(C.init?.gastricIngestions, S.t, true);

  if (S.tags.includes('aki')) {
    S.akiObservation = null;
    trackAkiObservation(S);
  }
  S._naPrev = S.na;
  return S;
}

/* ---------- 通用效应：把物质效应落到状态变量上 ---------- */
function applyDelta(S, key, d) {
  if (!d) return;
  switch (key) {
    case 'k':    S.k    = clamp(S.k + d, 1.2, 9.8); break;
    case 'na':
      /* 钠以"质量"存储：给 Na 量 → naMass，浓度由 naMass/(ecfVd+freeWater) 决定 */
      S.naMass = clamp((S.naMass || 0) + d * (S.ecfVd + (S.freeWater || 0)), 600, 3200);
      break;
    case 'cl':   S.cl   = clamp(S.cl + d, 85, 125); break;
    case 'ca':   S.ca   = clamp(S.ca + d, 0.5, 2.2); break;
    case 'hco3':
      /* HCO₃ 是真状态量：给药直接加，由 dHCO3/dt 自行代谢（替代原来的 hco3Extra） */
      S.hco3 = clamp(S.hco3 + d, 2, 40);
      break;
    case 'lac':  S.lac  = clamp(S.lac + d, 0.2, 25); break;
    case 'glu':  S.glu  = clamp(S.glu + d, 0.4, 45); break;
    case 'halfSaline':
    case 'vol': {
      /* 晶体液分布：只有 30% 留在血管内，70% 进组织间液（替代原来 vol 全额进血管）
         钠按"当前血钠浓度"同步带进/带出 —— 等渗液体不改变血钠；
         真正的自由水负荷由 freeWater 状态量表达（SIADH 模块走那条路）。 */
      const naNow = (S.naMass || 140 * (S.ecfVd || 12)) / Math.max(6, (S.ecfVd || 12) + (S.freeWater || 0));
      const dWater = d * 0.85;
      if (d > 0) {
        S.vol = clamp(S.vol + d * 0.30, 1.5, 7.8);
        S.interstitium = clamp(S.interstitium + d * 0.70, 8.5, 24);
      } else {
        S.vol = clamp(S.vol + d * 0.60, 1.5, 7.8);
        S.interstitium = clamp(S.interstitium + d * 0.40, 8.5, 24);
      }
      /* 水与钠成对进入 ECF：给药当刻血钠不变；之后的自由水清除会让血钠轻度上升（符合"补液后利尿"） */
      S.freeWater = clamp((S.freeWater || 0) + dWater, -3, 14);
      const fluidSodium = key === 'halfSaline' ? 77 : naNow;
      S.naMass = clamp((S.naMass || 0) + fluidSodium * dWater, 600, 3200);
      break;
    }
    case 'hb':
      /* 血红蛋白是导出量：改的是红细胞质量（替代原来直接写 S.hb） */
      S.rbcMass = Math.max(20, (S.rbcMass || 0) + d * S.vol);
      break;
    case 'freeWater':
      /* 口服水中的自由水部分进入稀释容积，不增加钠总量。 */
      S.freeWater = clamp((S.freeWater || 0) + d, -3, 14);
      break;
    case 'uo':
      /* 尿量效应落成"利尿状态"（替代原来加到一个每拍被重算覆盖的 uo 上） */
      S.diuresis = clamp((S.diuresis || 0) + d, 0, 9);
      break;
    case 'infection': S.infection = clamp((S.infection || 0) + d, 0, 1); break;
    case 'infectionExposure': S.infectionExposure = clamp((S.infectionExposure || 0) + d, 0, 1); break;
    case 'tca': S.tca = clamp((S.tca || 0) + d, 0, 1); break;
    case 'icp': S.icp = clamp((S.icp || 0) + d, 0, 2.2); break;
    case 'arrhythmiaRisk': S._vfRisk = Math.max(0, (S._vfRisk || 0) + d); break;
    case 'wbc': S.wbc = clamp((S.wbc ?? 7) + d, 0.2, 120); break;
    case 'plt': S.plt = clamp((S.plt ?? 240) + d, 1, 1500); break;
    case 'seizure': {
      const previous = S.seizure || 0;
      S.seizure = clamp(previous + d, 0, 1);
      if (S.drugSeizure > 0 && d < 0) {
        S.drugSeizure = previous > 0 ? Math.min(S.drugSeizure, previous) * (S.seizure / previous) : 0;
      }
      break;
    }
    case 'estrogen': S.estrogenExo = clamp((S.estrogenExo || 0) + d, -1, 1.5); break;
    case 'testosterone': S.testosteroneExo = clamp((S.testosteroneExo || 0) + d, -1, 1.5); break;
    case 'coag': S.coag = clamp((S.coag || 1) + d, 0.05, 2.0); break;
    case 'pao2': S.endCapillaryPo2 = clamp(S.endCapillaryPo2 + d, 25, 640); break;
    case 'cr':
      /* 肌酐不再被直接改写：nephrotoxin 通过降低肾清除表达（见 tick） */
      S.renalFactor = clamp((S.renalFactor || 1) * (1 - d / 400), 0.05, 1.5);
      break;
    default: root.SUBSTANCES?.applyRescueEffect?.(S, key, d); break;
  }
}

function computePh(S) {
  const pco2 = Math.max(10, S.paco2);
  const hco3 = Math.max(1, S.hco3);
  return clamp(6.1 + Math.log10(hco3 / (0.03 * pco2)), 6.4, 7.9);
}

function chronicRespiratoryBicarbonate(S) {
  /* 已知慢性高碳酸基线每升高 10 mmHg，HCO₃⁻ 约增加 3.5 mmol/L。 */
  return 0.35 * Math.max(0, (S.chronicPaco2 ?? 40) - 40);
}

/* 肺毛细血管楔压：容量负荷 + 左心功能 + 神经体液血管收缩 */
function computePcwp(S) {
  const contract = (S.contractility == null ? 0.92 : S.contractility) * (1 - 0.62 * (S.stemi || 0));
  return clamp(8
    + 5 * Math.max(0, S.vol - 4.6)
    + (1 - contract) * 18
    + (S.svrDrive || 0) * 0.55
    + Math.max(0, (S.interstitium || 11) - 11.5) * 1.5, 4, 42);
}

/* 模拟器在撤氧后拟合到室内空气；额外观察 5 分钟覆盖体征滞后。 */
const ROOM_AIR_OBSERVATION = 5 * 60;
const ROOM_AIR_OXYGEN = 0.21;
const OXYGEN_MAX_FLOW = 60;
/* 游戏内撤除循环支持后的连续稳定观察窗口。 */
const CIRCULATION_OBSERVATION = 15 * 60;
const CIRCULATION_MIN_SYSTOLIC = 90;
const CIRCULATION_MIN_MAP = 65;
const CIRCULATORY_PUMPS = new Set(['norepi', 'dobutamine', 'isoproterenol', 'vasopressin', 'dopamine']);
const TIMED_PRESSORS = new Set(['epi', 'dopamine', 'phenylephrine']);
const DAY = 24 * 60 * 60;
/* 血钠升幅按滚动 24 小时计算，游戏内超限后留观 2 个模拟小时。 */
const SODIUM_RISK_OBSERVATION = 2 * 60 * 60;
const SODIUM_REPEAT_RISE = 1;

/* 游戏内以每分钟通气量和约三分之一的吸气占比估算吸气流量。 */
function inspiratoryDemand(S) {
  return Math.max(20, S.rr * S.vt * 3 / 1000);
}

function updateOxygenSupply(S) {
  const flow = S.oxygenFlow;
  /* 供气越充分，混入的室内空气越少。满流量保留原高流量吸氧医嘱的氧合。 */
  const roomAirFlow = inspiratoryDemand(S) * (1 - flow / OXYGEN_MAX_FLOW);
  const oxygenShare = flow ? flow / (flow + roomAirFlow) : 0;
  S.fio2 = lerp(ROOM_AIR_OXYGEN, 1, oxygenShare);
  S.o2 = Number(flow > 0);
}

function oxygenFlowForFraction(S, fio2) {
  if (!(fio2 > ROOM_AIR_OXYGEN)) return 0;
  const oxygenShare = (Math.min(fio2, 1) - ROOM_AIR_OXYGEN) / (1 - ROOM_AIR_OXYGEN);
  const oxygenDemand = inspiratoryDemand(S) * oxygenShare;
  return Math.max(0.1, r1(oxygenDemand / (1 - oxygenShare + oxygenDemand / OXYGEN_MAX_FLOW)));
}

function restoreOxygenFlow(S, saved) {
  if (S.vent) {
    S.oxygenFlow = 0;
    return;
  }
  if (Number.isFinite(saved.oxygenFlow)) S.oxygenFlow = r1(clamp(saved.oxygenFlow, 0, OXYGEN_MAX_FLOW));
  else if (saved.fio2 > ROOM_AIR_OXYGEN) S.oxygenFlow = oxygenFlowForFraction(S, saved.fio2);
  else S.oxygenFlow = saved.o2 ? OXYGEN_MAX_FLOW : 0;
  updateOxygenSupply(S);
}

function oxygenSettings(S) {
  return { flow: S.oxygenFlow, minFlow: 0, maxFlow: OXYGEN_MAX_FLOW, fio2: S.fio2 };
}

function setOxygenFlow(S, flow) {
  if (S.vent || !Number.isFinite(flow)) return false;
  const nextFlow = r1(clamp(flow, 0, OXYGEN_MAX_FLOW));
  if (nextFlow === S.oxygenFlow) return false;
  S.oxygenFlow = nextFlow;
  updateOxygenSupply(S);
  S.hadOxygenSupport = true;
  S.roomAirStableSince = null;
  if (nextFlow === 0) S.log.push(['操作', '停止吸氧，改室内空气（0 L/min）', 'info']);
  else S.log.push(['操作', `供氧流量设为 ${nextFlow} L/min（估算 FiO₂ ${Math.round(S.fio2 * 100)}%）`, 'good']);
  return true;
}

function effectiveDeadSpace(S) {
  const baseline = S.vdvt ?? BASE_DEAD_SPACE;
  const obstruction = S.tags?.includes('asthma') ? S.asthmaResistance ?? S.airwayResistance ?? 0 : 0;
  const clot = S.tags?.includes('pe') ? S.clot ?? 0 : 0;
  const edema = Math.max(0, (S.lungWater ?? 0.12) - 0.25);
  return clamp(Math.max(baseline, BASE_DEAD_SPACE + 0.40 * obstruction,
    BASE_DEAD_SPACE + 0.35 * clot, BASE_DEAD_SPACE + 0.18 * edema,
    BASE_DEAD_SPACE + 0.25 * (S.afePulmonaryLoad || 0)), BASE_DEAD_SPACE, 0.80);
}

function endCapillaryOxygenPressure(S, fio2, co2, vdvt = effectiveDeadSpace(S)) {
  const ventilationDeficit = 5 + 25 * (vdvt - BASE_DEAD_SPACE);
  return clamp(fio2 * 713 - co2 / 0.8 - ventilationDeficit, 25, 640);
}

function oxygenCapacity(S) {
  return 1.34 * S.hb * (1 - (S.coHb || 0));
}

/* Hb 以 g/L 计，氧含量以 mL O₂/L 计。COHb 占用 Hb 位点，溶解氧仍由分压决定。 */
function oxygenContent(pressure, capacity) {
  return capacity * hill(pressure) + 0.031 * pressure;
}

function oxygenPressure(content, capacity, upperPressure) {
  let low = 0;
  let high = upperPressure;
  for (let i = 0; i < 16; i++) {
    const middle = (low + high) / 2;
    if (oxygenContent(middle, capacity) < content) low = middle;
    else high = middle;
  }
  return (low + high) / 2;
}

function venousOxygenContent(S, capillaryContent, capacity, flow = S.co) {
  /* CaO₂ = (1−f)·CcO₂ + f·CvO₂，且 Fick 给出 CaO₂−CvO₂ = VO₂/CO。 */
  const extraction = S.vo2 / (flow * (1 - S.shunt));
  return clamp(capillaryContent - extraction,
    Math.min(capillaryContent, oxygenContent(MIN_VENOUS_PO2, capacity)), oxygenContent(MAX_VENOUS_PO2, capacity));
}

function arterialOxygenPressure(shunt, capillaryPressure, capillaryContent, venousContent, capacity) {
  if (shunt <= 0) return capillaryPressure;
  const arterialContent = lerp(capillaryContent, venousContent, shunt);
  return oxygenPressure(arterialContent, capacity, capillaryPressure);
}

function updateOxygenation(S, initialVenousSaturation = null) {
  const capacity = oxygenCapacity(S);
  const capillaryPressure = S.endCapillaryPo2;
  const capillaryContent = oxygenContent(capillaryPressure, capacity);
  // 首帧或旧档中的静脉饱和度若高于肺毛细血管末端，按当前氧耗和血流重算。
  const savedSaturation = Number.isFinite(initialVenousSaturation) ? clamp(initialVenousSaturation, 0.15, 0.85) : null;
  const venousContent = savedSaturation != null && savedSaturation <= hill(capillaryPressure)
    ? oxygenContent(inverseHill(savedSaturation), capacity)
    : venousOxygenContent(S, capillaryContent, capacity);
  S.svo2 = hill(oxygenPressure(venousContent, capacity, MAX_VENOUS_PO2));
  S.pao2 = arterialOxygenPressure(S.shunt, capillaryPressure, capillaryContent, venousContent, capacity);
  const fraction = ADVANCED.hasEcmo(S) ? ecmoGasExchangeFraction(S) : 0;
  if (fraction > 0) {
    const oxygenatorPressure = 160;
    const arterial = oxygenContent(S.pao2, capacity);
    const circuit = oxygenContent(oxygenatorPressure, capacity);
    S.pao2 = oxygenPressure(lerp(arterial, Math.max(arterial, circuit), fraction), capacity,
      Math.max(S.pao2, oxygenatorPressure));
  }
  S.sao2 = hill(S.pao2);
  S.spo2 = S.sao2 * 100;
}

function roomAirSaturation(S, co2 = S.paco2) {
  const pressure = endCapillaryOxygenPressure(S, 0.21, co2);
  const capacity = oxygenCapacity(S);
  const capillaryContent = oxygenContent(pressure, capacity);
  const flow = ADVANCED.active(S, 'vaEcmo') ? nativeCardiacOutput(S) : S.co;
  const venousContent = venousOxygenContent(S, capillaryContent, capacity, flow);
  return hill(arterialOxygenPressure(S.shunt, pressure, capillaryContent, venousContent, capacity)) * 100;
}

function trackRoomAirObservation(S) {
  const supported = S.vent || S.fio2 > ROOM_AIR_OXYGEN || S.o2 || ADVANCED.hasEcmo(S);
  if (supported) S.hadOxygenSupport = true;
  if (!S.hadOxygenSupport) return;
  const inadequateVentilation = ADVANCED.hadEcmo(S) && (S.spontaneousCO2 > 55 || S.paco2 > 55);
  if (isArrest(S) || supported || inadequateVentilation || !(S.spo2 >= 94 && roomAirSaturation(S) >= 94)) {
    S.roomAirStableSince = null;
  } else S.roomAirStableSince ??= S.t;
}

function recordSodiumSample(correction, t, sodium) {
  const { samples } = correction;
  while (samples.length && t - samples[0].t > DAY) samples.shift();
  while (samples.length && samples[samples.length - 1].na >= sodium) samples.pop();
  samples.push({ t, na: sodium });
  return samples[0].na;
}

function updateSodiumCorrection(S, t, sodium, uncertainty = 0) {
  const correction = S.naCorrection;
  const nadir = recordSodiumSample(correction, t, sodium + uncertainty);
  const measuredSodium = sodium - uncertainty;
  const rise = r2(measuredSodium - nadir);
  const limit = t - correction.startedAt <= DAY ? 10 : 8;
  S.odsRisk = nadir < 130 ? clamp(rise / limit, 0, 1.5) : 0;
  if (nadir >= 130) correction.alertPeak = null;
  if (S.odsRisk <= 1) return;

  if (correction.alertPeak != null && r2(measuredSodium - correction.alertPeak) < SODIUM_REPEAT_RISE) {
    // 上次警报后重新跌入低钠，再从这个低点快速回升，也算新的超限事件。
    const relapse = correction.samples.find(sample => sample.t > S.naOvercorrectedAt);
    if (!relapse || relapse.na >= 130 || r2(measuredSodium - relapse.na) <= limit) return;
  }
  correction.alertPeak = sodium + uncertainty;
  S.naOvercorrectedAt = t;
  if (!uncertainty) {
    S.log.push([fmt(t), '血钠 24 h 内升幅过大（' + rise.toFixed(1) + ' mmol/L），需观察渗透性脱髓鞘风险', 'bad']);
  }
}

function trackSodiumCorrection(S) {
  // 保留 0.01 mmol/L 精度的滚动最低值，并限制长期存档的记录量。
  const sodium = r2(S.na);
  if (!S.naCorrection) {
    const baseline = S.na0 ?? sodium;
    if (Math.min(baseline, sodium) >= 130) return;
    S.naCorrection = { startedAt: baseline < 130 ? 0 : S.t, samples: [{ t: 0, na: baseline }], alertPeak: null };
  }
  updateSodiumCorrection(S, S.t, sodium);
}

function restoreDischargeObservation(S, saved) {
  S.hadCirculatorySupport = saved.hadCirculatorySupport ?? (
    S.advancedCare?.vaEcmo?.startedAt != null || S.advancedCare?.iabp?.startedAt != null ||
    Object.keys(S.pumps || {}).some(id => CIRCULATORY_PUMPS.has(id)) ||
    S.pk?.some(p => p.scale > 0 && isTimedCirculatorySupport(p)) ||
    S.given?.some(order => order.d > 0 && isTimedCirculatorySupport(order)) || false
  );
  if (S.hadCirculatorySupport) {
    const since = saved.circulationStableSince;
    S.circulationStableSince = Number.isFinite(since) && since >= 0 && since <= S.t ? since : null;
    trackCirculationObservation(S);
  }
  if (saved.respiratoryAssessmentAt == null) delete S.respiratoryAssessmentAt;
  S.hadOxygenSupport = saved.hadOxygenSupport ?? (ADVANCED.hadEcmo(S) ||
    saved.log?.some(([, text]) => /提高吸氧浓度至|供氧流量设为|停止吸氧|气管插管成功|撤除机械通气/.test(text)) || false);
  const roomAirSince = saved.hadOxygenSupport ? saved.roomAirStableSince : null;
  S.roomAirStableSince = Number.isFinite(roomAirSince) && roomAirSince >= 0 && roomAirSince <= S.t ? roomAirSince : null;
  trackRoomAirObservation(S);

  if (needsRenalObservation(S)) {
    // 旧趋势没有连续尿量或肌酐，读取存档后从当前开始留观。
    S.akiObservation = saved.akiObservation ?? null;
    const mild = S.akiObservation?.mildOliguria;
    if (mild?.creatinineNadir != null && mild.creatinineAlertLevel == null) {
      mild.creatinineAlertLevel = akiCreatinineAlertLevel(akiDialysisStoppedAt(S), mild.since, mild.creatinineNadir);
      delete mild.creatinineNadir;
    }
    trackAkiObservation(S);
  }
  restoreSodiumCorrection(S, saved);
}

function restoreSodiumCorrection(S, saved) {
  if (saved.naCorrection?.alertPeak !== undefined) return;
  const recordedAt = saved.naOvercorrectedAt;
  const hasRecordedAlert = Number.isFinite(recordedAt) && recordedAt >= 0 && recordedAt <= S.t;
  if (saved.naCorrection) {
    // 旧版每次超限都会刷新时间。沿用最近一次记录，从当时起最多留观 2 小时。
    S.naCorrection.alertPeak = hasRecordedAlert ? r2(S.na) : null;
    if (!hasRecordedAlert) delete S.naOvercorrectedAt;
    return;
  }
  delete S.naOvercorrectedAt;
  const previous = (saved.history || []).filter(sample => sample.t > 0 && sample.t <= S.t && Number.isFinite(sample.na));
  const firstLow = previous.find(sample => sample.na < 130);
  if (!(S.na0 < 130) && !firstLow && S.na >= 130 && !hasRecordedAlert) return;
  S.naCorrection = { startedAt: S.na0 < 130 ? 0 : firstLow?.t ?? S.t, samples: [], alertPeak: null };
  if (S.na0 < 130) recordSodiumSample(S.naCorrection, 0, S.na0);
  for (const sample of previous) {
    // 旧趋势只存整数。用其四舍五入范围，避免凭小数精度不足判定超限。
    updateSodiumCorrection(S, sample.t, sample.na, 0.5);
  }
  if (hasRecordedAlert && (S.naOvercorrectedAt == null || recordedAt > S.naOvercorrectedAt)) {
    S.naOvercorrectedAt = recordedAt;
    S.naCorrection.alertPeak = r2(S.na);
  }
  trackSodiumCorrection(S);
}

/* --- 环境与体温处置 --- */
function surfaceTemperatureBlocker(S, key) {
  if (key !== 'cooling' && key !== 'warming') return '';
  if (ADVANCED.temperatureDevice(S)) return '本床已有设备控温或正在复温';
  if (!Number.isFinite(S.temp)) return '需先取得核心体温读数';
  if (key === 'cooling' && S.temp <= COOLING_TARGET) return `体温高于 ${COOLING_TARGET}℃ 时可开启物理降温`;
  if (key === 'warming' && S.temp >= WARMING_TARGET) return `体温低于 ${WARMING_TARGET}℃ 时可开启被动保暖`;
  return '';
}

function setEnv(S, key, on) {
  S.env = S.env || {};
  if (key === 'reset') { S.env = makeEnv(); return S.env; }
  if (on && surfaceTemperatureBlocker(S, key)) return S.env;
  if (on && (key === 'heat' || key === 'cold')) { S.env.heat = 0; S.env.cold = 0; }
  if (on && key === 'cooling') S.env.warming = 0;
  if (on && key === 'warming') S.env.cooling = 0;
  S.env[key] = on ? 1 : 0;
  return S.env;
}

function restoreTemperature(S, saved) {
  if (saved.heatstrokeDrive != null && saved.thyroidHeatDrive != null) return;
  const heatstroke = S.tags.includes('heatstroke');
  const thyroid = S.tags.includes('thyroid');
  if (!heatstroke && !thyroid && !S.tags.includes('seizure')) return;
  // 旧复合病例只保存一份产热驱动，按各病因的初始占比分配现存负荷。
  const drive = Math.max(0, saved.tempDrive ?? 0);
  const heatShare = heatstroke && thyroid ? 1.3 / (1.3 + 0.7) : Number(heatstroke);
  S.heatstrokeDrive = drive * heatShare;
  S.thyroidHeatDrive = thyroid ? drive * (1 - heatShare) : 0;
  S.tempDrive = 0;
  S.env = Object.assign(makeEnv(), saved.env);
  if (heatstroke && S.env.cold) {
    S.env.cold = 0;
    S.env.cooling = Number(S.temp > COOLING_TARGET);
  }
  if (heatstroke && S.temp <= COOLING_TARGET) S.heatstrokeCooled = true;
}

// Administration records are timestamped in simulation seconds and doses in mg.
// A dosing-limit warning, a high-risk exposure and established poisoning are distinct.
function acetaminophenExposure(S) {
  const weight = S.weight > 0 ? S.weight : 70;
  let mg24h = 0, largestDose = 0;
  for (const dose of S.given || []) {
    if (dose.id !== 'acetaminophen' && dose.id !== 'paracetamol') continue;
    const age = S.t - dose.t;
    if (!(age >= 0 && age < 86400 && Number.isFinite(dose.d) && dose.d > 0)) continue;
    mg24h += dose.d;
    largestDose = Math.max(largestDose, dose.d);
  }
  return {
    mg24h,
    aboveLimit: largestDose > (weight < 50 ? 15 * weight : 1000) || mg24h > (weight < 50 ? 75 * weight : 4000),
    highRisk: mg24h >= Math.min(10000, 200 * weight),
    known: (S.apapLoad || 0) > 0 || (S.tags || []).includes('apap'),
  };
}

const BENZODIAZEPINES = new Set(['diazepam', 'lorazepam', 'midazolam', 'clonazepam']);

const LAVAGE_WINDOW_SECONDS = 60 * 60;
const LAVAGE_DURATION_SECONDS = 5 * 60;
// At most 60% of any gastric reservoir can be rinsed during the shared course.
const LAVAGE_REMOVAL_RATE = -Math.log(0.4) / LAVAGE_DURATION_SECONDS;
const GASTRIC_RESIDUE_THRESHOLD = 0.005;

// Simulated gastric absorption rates and the systemic compartment each poison feeds.
const GASTRIC_TOXINS = {
  apap: { halfLife: 25 * 60, absorb: (S, amount) => { S.apapLoad = (S.apapLoad || 0) + amount; } },
  tca: { halfLife: 35 * 60, absorb: (S, amount) => applyDelta(S, 'tca', amount) },
  benzo: { halfLife: 25 * 60, absorb: (S, amount) => { S.tox.benzo += 12 * amount; } },
  op: { halfLife: 15 * 60, absorb: (S, amount) => { S.tox.op += 5 * amount; } },
};

function normalizeGastricIngestions(entries, now, admission = false) {
  if (!Array.isArray(entries)) return [];
  const ingestions = [];
  for (const entry of entries) {
    if (entry?.route !== '口服') continue;
    const contraindicated = entry.contraindicated === true || ['corrosive', 'hydrocarbon'].includes(entry.id);
    if (!contraindicated && !Object.hasOwn(GASTRIC_TOXINS, entry.id)) continue;
    const secondsBefore = Number.isFinite(entry.minutesBefore) ? entry.minutesBefore * 60 : NaN;
    const declaredTime = admission ? now - secondsBefore : entry.ingestedAt;
    const hasTiming = Number.isFinite(declaredTime) && declaredTime <= now;
    if (!hasTiming && !contraindicated) continue;
    const ingestedAt = hasTiming ? declaredTime : null;
    const remaining = hasTiming && Number.isFinite(entry.remaining) ? Math.max(0, entry.remaining) : 0;
    const removed = !admission && Number.isFinite(entry.removed) ? Math.max(0, entry.removed) : 0;
    ingestions.push({ id: entry.id, route: entry.route, ingestedAt, remaining, removed, contraindicated });
  }
  return ingestions;
}

function restoreGastricIngestions(S, saved) {
  // Older ward saves have no gastric compartment. Their current toxic burden is already in systemic state.
  S.gastricIngestions = normalizeGastricIngestions(saved.gastricIngestions, S.t);
  const savedCourse = saved.lavage;
  S.lavage = null;
  if (!savedCourse || !S.gastricIngestions.length) return;
  const time = value => Number.isFinite(value) && value >= 0 && value <= S.t ? value : null;
  const finishedAt = time(savedCourse.finishedAt);
  const startedAt = finishedAt === null && S.running && !S.death && !S.discharged && !S.dischargeOutcome
    ? time(savedCourse.startedAt) : null;
  S.lavage = {
    startedAt, finishedAt, previousStopAt: time(savedCourse.previousStopAt),
    elapsedSeconds: Number.isFinite(savedCourse.elapsedSeconds) ? clamp(savedCourse.elapsedSeconds, 0, LAVAGE_DURATION_SECONDS) : 0,
    charged: savedCourse.charged === true,
  };
}

function lavageAssessment(S, now = S.t) {
  const course = S.lavage;
  const elapsedSeconds = course?.elapsedSeconds ?? 0;
  const previousStopAt = course?.previousStopAt ?? null;
  const charged = course?.charged === true;
  const result = (status, reason) => ({ ok: status === 'ready', status, reason, elapsedSeconds, previousStopAt, charged });
  if (!S.running || S.death || S.discharged || S.dischargeOutcome) return result('ended', '当前病例已结束');
  if (course?.finishedAt != null || elapsedSeconds >= LAVAGE_DURATION_SECONDS) {
    return result('completed', '本次去污已完成，继续复评中毒病情');
  }
  const ingestions = S.gastricIngestions || [];
  if (ingestions.some(entry => entry.contraindicated)) return result('contraindicated', '摄入物存在洗胃禁忌');
  if (!ingestions.length) return result('no-ingestion', '没有明确适合洗胃的口服中毒暴露');
  const recent = ingestions.filter(entry => now >= entry.ingestedAt && now < entry.ingestedAt + LAVAGE_WINDOW_SECONDS);
  if (!recent.length) return result('expired', '距口服摄入已超过本病例的洗胃时间窗');
  const targets = recent.filter(entry => entry.remaining >= GASTRIC_RESIDUE_THRESHOLD);
  if (!targets.length) return result('no-ingestion', '当前胃内无可有效清除的毒物残留');
  if (!hasPulse(S) || (!S.vent && (S.gcs < 13 || S.rr < 10 || S.seizure > 0.2))) {
    return result('airway', '气道保护不足或循环未恢复，先处理误吸及复苏风险');
  }
  if (course?.startedAt != null) {
    const expiresAt = Math.max(...targets.map(entry => entry.ingestedAt + LAVAGE_WINDOW_SECONDS));
    const remainingSeconds = Math.min(LAVAGE_DURATION_SECONDS - elapsedSeconds, expiresAt - now);
    return { ...result('running', '正在清除未吸收的胃内毒物'), startedAt: course.startedAt,
      remainingSeconds, completesAt: now + remainingSeconds };
  }
  return result('ready', previousStopAt === null ? '有近期严重口服暴露和胃内残留，可短程去污' : '仍有胃内残留，可继续原去污疗程');
}

function startLavage(S) {
  const assessment = lavageAssessment(S);
  if (!assessment.ok) {
    S.log.push(['操作', `洗胃暂缓：${assessment.reason}`, assessment.status === 'completed' ? 'info' : 'warn', S.t]);
    return assessment;
  }
  const course = S.lavage ??= { startedAt: null, finishedAt: null, previousStopAt: null, elapsedSeconds: 0, charged: false };
  const message = course.charged ? '继续洗胃，按原疗程清除胃内残留' : '开始短程洗胃，清除部分未吸收胃内毒物';
  if (!course.charged) chargeProcedure(S, ACTIONS.lavage.cost, false);
  course.charged = true;
  course.startedAt = S.t;
  S.log.push(['操作', message, 'good', S.t]);
  return { ...lavageAssessment(S), ok: true };
}

function finishLavage(S, at, reason) {
  S.lavage.startedAt = null;
  if (reason) S.lavage.previousStopAt = at;
  else S.lavage.finishedAt = at;
  const message = reason ? `洗胃已停止：${reason}` : '洗胃短程操作完成，继续复评中毒病情';
  S.log.push([fmt(at), message, reason ? 'info' : 'good', at, null, true]);
  return message;
}

function stopLavage(S) {
  if (S.lavage?.startedAt == null) return { ...lavageAssessment(S), ok: false };
  const reason = finishLavage(S, S.t, '保留已完成的去污进度');
  return { ...lavageAssessment(S), ok: true, status: 'stopped', reason };
}

function advanceGastricIngestions(S, startTime, seconds) {
  const ingestions = S.gastricIngestions;
  if (!ingestions?.length) return;
  const course = S.lavage;
  const assessment = course?.startedAt == null ? null : lavageAssessment(S, startTime);
  const rinseSeconds = assessment?.status === 'running' ? Math.min(seconds, assessment.remainingSeconds) : 0;
  for (const entry of ingestions) {
    if (!(entry.remaining > 0) || !Object.hasOwn(GASTRIC_TOXINS, entry.id)) continue;
    const { halfLife, absorb } = GASTRIC_TOXINS[entry.id];
    const absorptionRate = Math.LN2 / halfLife;
    const treated = entry.remaining >= GASTRIC_RESIDUE_THRESHOLD
      ? clamp(entry.ingestedAt + LAVAGE_WINDOW_SECONDS - startTime, 0, rinseSeconds) : 0;
    const concurrentLoss = entry.remaining * -Math.expm1(-(absorptionRate + LAVAGE_REMOVAL_RATE) * treated);
    const removed = concurrentLoss * LAVAGE_REMOVAL_RATE / (absorptionRate + LAVAGE_REMOVAL_RATE);
    const afterRinse = entry.remaining - concurrentLoss;
    const retained = afterRinse * Math.exp(-absorptionRate * (seconds - treated));
    const absorbed = entry.remaining - retained - removed;
    entry.remaining = retained;
    entry.removed += removed;
    if (absorbed > 0) absorb(S, absorbed);
  }
  if (!assessment) return;
  if (assessment.status !== 'running') {
    finishLavage(S, startTime, assessment.reason);
    return;
  }
  course.elapsedSeconds = Math.min(LAVAGE_DURATION_SECONDS, course.elapsedSeconds + rinseSeconds);
  const endTime = startTime + rinseSeconds;
  if (course.elapsedSeconds >= LAVAGE_DURATION_SECONDS - 1e-7) {
    course.elapsedSeconds = LAVAGE_DURATION_SECONDS;
    finishLavage(S, endTime);
  } else if (endTime >= assessment.completesAt - 1e-7) {
    finishLavage(S, endTime, '已到摄入后的去污时间窗上限');
  }
}

function monitorLavage(S) {
  if (S.lavage?.startedAt == null) return;
  const assessment = lavageAssessment(S);
  if (assessment.status !== 'running') finishLavage(S, S.t, assessment.reason);
}

// Normalized single-dose activity in the game's PK model; different drugs' mg are not additive.
function bolusActivity(p, now) {
  const elapsed = (now - p.t) / 60;
  const lag = (p.onset || 0) * 0.35;
  if (elapsed <= lag || elapsed > p.dur * 1.8) return 0;
  const age = elapsed - lag;
  const ramp = Math.min(1, age / Math.max(1, (p.onset || 1) * 0.8));
  return ramp * Math.exp(-Math.LN2 * age / Math.max(1, p.dur / 4.5));
}

function flumazenilBlock(S) {
  let block = 0;
  for (const p of S.pk || []) if (p.id === 'flumazenil') block += p.scale * bolusActivity(p, S.t);
  return Math.min(1, block);
}

function benzodiazepineExposure(S) {
  let load = (S.tox?.benzo || 0) / 5; // Legacy admission exposure, separate from ward administrations.
  let barbiturate = false;
  for (const p of S.pk || []) {
    if (BENZODIAZEPINES.has(p.id)) load += p.scale * bolusActivity(p, S.t);
    if (p.id === 'phenobarbital' && p.scale * bolusActivity(p, S.t) > 0.1) barbiturate = true;
  }
  load *= 1 - flumazenilBlock(S);
  const baseline = S.benzoBaseline;
  const depressed = (S.gcs <= 10 && (!baseline || S.gcs <= baseline.gcs - 2)) ||
    (S.rr < 10 && (!baseline || S.rr <= baseline.rr - 2));
  // The seizure scenario permits two rescue doses of twice the reference dose.
  // This is a game activity threshold, not a clinical toxic dose.
  const high = load > 4;
  return { load, high, overdose: high && depressed, sedated: load > 0.1 || barbiturate };
}

function restoreBenzodiazepines(S, saved) {
  if (saved.benzoPkVersion === 1) return;
  // Older saves counted ward doses twice (and even added phenobarbital) in this pool.
  if ((S.given || []).some(p => BENZODIAZEPINES.has(p.id) || p.id === 'phenobarbital')) {
    const admission = S.cas?.init?.tox?.benzo || 0;
    S.tox.benzo = Math.min(S.tox.benzo || 0, admission * Math.exp(-S.t / 3600));
  }
  for (const p of S.pk || []) {
    if (BENZODIAZEPINES.has(p.id)) {
      const drug = root.SUBSTANCES?.byId(p.id);
      if (drug) p.eff = drug.eff;
    }
  }
  S.benzoPkVersion = 1;
}

function infusionDetails(dose, unit, minutes) {
  return `总量 ${dose} ${unit}，输注 ${minutes} 分钟`;
}

// U can also mean insulin or heparin. Only transfusion routes use blood-unit precision.
function formattedBloodOrVolume(dose, route, unit) {
  if (!Number.isFinite(dose)) return null;
  if (unit === 'mL') return String(Math.round(dose));
  if (unit === 'U' && (route === '输血' || route === '输注')) return dose.toFixed(2);
  return null;
}

function infusionProgress(S, order) {
  const minutes = order?.infusionMinutes;
  if (!(minutes > 0)) return null;
  const totalDose = order.dose ?? order.d;
  const stoppedAt = order.stoppedAt ?? null;
  const completedAt = order.t + minutes * 60;
  const elapsedMinutes = clamp(((stoppedAt ?? S.t) - order.t) / 60, 0, minutes);
  const running = S.running !== false && stoppedAt === null && S.t >= order.t && S.t < completedAt;
  return { running, elapsedMinutes, deliveredDose: totalDose * (elapsedMinutes / minutes), totalDose,
           remainingMinutes: stoppedAt === null ? minutes - elapsedMinutes : 0, stoppedAt, completedAt };
}

function stopInfusion(S, order) {
  if (!S.pk?.includes(order)) return false;
  const progress = infusionProgress(S, order);
  if (!progress?.running) return false;
  let given = S.given?.[order.givenIndex];
  if (!given) {
    // 旧存档没有给药记录索引，同一时刻的相同医嘱按开单顺序匹配。
    const matches = p => p.id === order.id && p.t === order.t && p.route === order.route &&
      p.infusionMinutes === order.infusionMinutes && (p.dose ?? p.d) === order.dose;
    given = S.given?.filter(matches)[S.pk.filter(matches).indexOf(order)];
  }
  order.stoppedAt = S.t;
  if (given) given.stoppedAt = S.t;
  const amount = formattedBloodOrVolume(progress.deliveredDose, order.route, order.unit) ?? Number(progress.deliveredDose.toPrecision(6));
  const sequence = given ? `医嘱 #${S.given.indexOf(given) + 1}，` : '';
  const label = `停止${order.route} ${order.n}（${sequence}已输 ${amount} / ${progress.totalDose} ${order.unit}）`;
  S.log.push([fmt(S.t), label, 'good', S.t, null, true]);
  return true;
}

function infusionDeliveredMinutes(order) {
  return order.stoppedAt == null ? order.infusionMinutes : clamp((order.stoppedAt - order.t) / 60, 0, order.infusionMinutes);
}

// 恒速输入和一阶清除后剩余的比例，以本次医嘱的总量为 1。
function infusionActivity(elapsed, duration, ke, deliveredMinutes) {
  const supplied = clamp(elapsed, 0, deliveredMinutes);
  const timeAfter = Math.max(0, elapsed - deliveredMinutes);
  return -Math.expm1(-ke * supplied) * Math.exp(-ke * timeAfter) / (ke * duration);
}

// 病程内的解毒和溶栓用同一输注浓度，参考剂量在输注与起效延迟均结束时达峰。
function infusionResponse(order, now) {
  const age = (now - order.t) / 60 - Math.max(0, order.onset || 0) * 0.35;
  const ke = Math.LN2 / Math.max(1, order.dur / 4.5);
  const duration = order.infusionMinutes;
  const peak = infusionActivity(duration, duration, ke, duration);
  return infusionActivity(age, duration, ke, infusionDeliveredMinutes(order)) / peak;
}

function drugActivity(S, id, maxAge = Infinity, orderFilter = null) {
  let activity = 0;
  for (const p of S.pk || []) {
    if (p.id !== id || S.t - p.t >= maxAge * 60) continue;
    if (orderFilter && !orderFilter(p)) continue;
    const elapsed = (S.t - p.t) / 60;
    if (elapsed < 0 || (!p.infusionMinutes && elapsed > p.dur * 1.8)) continue;
    const response = p.infusionMinutes ? infusionResponse(p, S.t) :
      bolusEffectModifier(p, elapsed, (p.onset || 0) * 0.35, Math.LN2 / Math.max(1, p.dur / 4.5));
    activity += p.scale * response;
  }
  return clamp(activity, 0, 1);
}

const DELIVERY_EFFECTS = new Set(['vol', 'halfSaline', 'freeWater', 'hb', 'wbc', 'plt', 'coag',
  'k', 'na', 'cl', 'ca', 'hco3', 'glu', 'icp', 'uo']);

function applyInfusedDose(S, order, fraction) {
  if (!(fraction > 0)) return;
  const dose = order.dose * fraction;
  if (order.legacyInfusion) {
    if (order.id !== 'insulin') DRUGS[order.id].apply(S, dose, false);
    return;
  }
  if (order.id === 'nacetylcysteine') S.tox.apap = Math.max(0, S.tox.apap - (order.apapReduction || 0) * fraction);
  if (order.id === 'pralidoxime') S.tox.op = Math.max(0, S.tox.op - dose * 2);
  if (order.id === 'bicarb' && S.tca > 0) applyDelta(S, 'tca', -0.12 * order.scale * fraction);
}

function pumpRate(S, drugId) {
  return S.pumps?.[drugId]?.rate || 0;
}

const REFERENCE_DOSING_WEIGHT = 70;
const WEIGHT_BASED_PUMP_UNIT = 'μg/kg/min';

function dosingWeight(patient) {
  return Number.isFinite(patient?.weight) && patient.weight > 0 ? patient.weight : REFERENCE_DOSING_WEIGHT;
}

function drugPrice(sub, dose, patient) {
  // The first route defines the catalog price (one dose, or one hour for pump-only drugs).
  const referenceDose = sub?.dose ?? sub?.defaultDose;
  const quantity = dose ?? referenceDose;
  if (!(Number.isFinite(sub?.cost) && sub.cost > 0 && Number.isFinite(referenceDose) && referenceDose > 0 &&
        Number.isFinite(quantity) && quantity > 0)) return 0;
  // 按实际用量计价；体重相关医嘱以 70 kg 的实际用量为参考。
  const weightScale = /\/kg\b/.test(sub.unit || '') ? dosingWeight(patient) / REFERENCE_DOSING_WEIGHT : 1;
  const billedQuantity = sub.billingStep > 0 ? Math.ceil(quantity / sub.billingStep) * sub.billingStep : quantity;
  return sub.cost * (billedQuantity / referenceDose) * weightScale;
}

function chargeSubstance(S, sub, amount) {
  // 费用以元累计，保留每个模拟步长产生的亚分金额。
  S.cost += amount;
  FINANCE.recordCoverage(S, sub.coverage, amount);
  if (sub.kind === 'drug' || sub.cls === '血液成分' || sub.kind == null) S.drugCost += amount;
  if (sub.rescue && amount > 0) S.rescueDrugCost = (S.rescueDrugCost || 0) + amount;
}

function pumpOrder(name, action, rate, unit) {
  if (action === 'stop') return `停止泵入 ${name}（停泵前 ${rate} ${unit}）`;
  if (action === 'pause') return `暂停泵入 ${name}（暂停前 ${rate} ${unit}）`;
  if (action === 'resume') return `恢复泵入 ${name}（${rate} ${unit}）`;
  if (action === 'adjust') return `调整 ${name} 泵速至 ${rate} ${unit}`;
  return `开始持续静脉泵入 ${name}（${rate} ${unit}）`;
}

function pumpActivity(pump, route, time) {
  if (!pump) return 0;
  // 按默认泵速归一化，各次调速以调整时的实际药物浓度为起点。
  const decay = -Math.LN2 * Math.max(0, time - pump.t) / (60 * route.pumpHalfLife);
  return pump.activity * Math.exp(decay) + (pump.rate / route.d) * -Math.expm1(decay);
}

const INTERACTION_MIN_ACTIVITY = 0.02;

function hasInteractionExposure(S, name) {
  let activity = 0;
  for (const order of S.pk || []) {
    if (order.n !== name || order.t > S.t || !(order.scale > 0) || S.t >= drugCourseEndsAt(order)) continue;
    const elapsed = (S.t - order.t) / 60;
    const lag = Math.max(0, order.onset || 0) * 0.35;
    const ke = Math.LN2 / Math.max(1, order.dur / 4.5);
    if (order.infusionMinutes) {
      const delivered = infusionDeliveredMinutes(order);
      if (delivered <= 0) continue;
      // Keep the order-time warning while concentrations can still rise.
      if (elapsed < lag + delivered) return true;
      activity += order.scale * infusionActivity(elapsed - lag, order.infusionMinutes, ke, delivered);
    } else {
      if (elapsed < lag + Math.max(1, (order.onset || 1) * 0.8)) return true;
      const response = BENZODIAZEPINES.has(order.id)
        ? bolusActivity(order, S.t) : bolusEffectModifier(order, elapsed, lag, ke);
      activity += order.scale * response;
    }
  }
  for (const [id, pump] of Object.entries(S.pumps || {})) {
    const drug = root.SUBSTANCES.byId(id);
    if (drug?.n !== name) continue;
    const route = drug.routes.find(item => item.pumpHalfLife);
    if (!route) continue;
    if (pump.rate > 0) return true;
    activity += pumpActivity(pump, route, S.t);
  }
  return activity > INTERACTION_MIN_ACTIVITY;
}

function meetsInteractionConditions(S, interaction) {
  const course = interaction.acetaminophenCourse;
  if (!course) return true;
  const dailyTotals = Array(course.days).fill(0);
  for (const dose of S.given || []) {
    if (dose.id !== 'acetaminophen' && dose.id !== 'paracetamol') continue;
    const day = Math.floor((S.t - dose.t) / 86400);
    if (day >= 0 && day < course.days && Number.isFinite(dose.d) && dose.d > 0) dailyTotals[day] += dose.d;
  }
  return dailyTotals.every(total => total >= course.dailyMg);
}

// 在开单时提示共同暴露。实际相互作用由 tick 根据浓度计算。
function logInteractionWarnings(S, name) {
  const catalog = root.SUBSTANCES;
  for (const interaction of catalog.INTERACTIONS) {
    const { a, b, note } = interaction;
    if (name !== a && name !== b) continue;
    const key = [a, b].sort().join('|');
    if (S._ix?.[key]) continue;
    const other = name === a ? b : a;
    if (!hasInteractionExposure(S, other) || !meetsInteractionConditions(S, interaction)) continue;
    (S._ix ||= {})[key] = 1;
    S.log.push([fmt(S.t), '相互作用：' + a + ' + ' + b + ' —— ' + note, 'warn']);
  }
}

function pumpEffectScale(activity) {
  return 4 / (3 / activity + 1);
}

function pumpDelivery(S, drugId) {
  return S.pumps?.[drugId]?.delivery ?? null;
}

function heparinPumpLoad(S) {
  const pump = S.pumps?.heparin;
  if (!pump) return 0;
  const sub = root.SUBSTANCES?.byId('heparin');
  const route = sub?.routes?.find(rt => rt.pumpHalfLife);
  if (!route) return 0;
  // Convert steady-state input to a body burden in reference bolus doses.
  return pumpActivity(pump, route, S.t) * route.d * route.pumpHalfLife / (60 * Math.LN2 * sub.dose);
}

function heparinBolusRemaining(seconds) {
  return Math.exp(-Math.LN2 * seconds / 3600);
}

function heparinBolusLoad(order, time) {
  const elapsed = time - order.t;
  const absorbed = order.route === '皮下' ? 0.55 * -Math.expm1(-Math.LN2 * elapsed / 1800) : 1;
  const available = Math.max(0, order.scale * absorbed - (order.heparinNeutralized || 0));
  return available * heparinBolusRemaining(elapsed);
}

function heparinActivity(S) {
  let load = heparinPumpLoad(S);
  for (const order of S.pk || []) {
    if (order.id !== 'heparin' || order.t > S.t) continue;
    load += heparinBolusLoad(order, S.t);
  }
  return load;
}

function neutralizeHeparin(S, doseScale) {
  const load = heparinActivity(S);
  if (!(load > 0 && doseScale > 0)) return;
  const fraction = Math.min(1, doseScale / load);
  const pump = S.pumps?.heparin;
  if (pump) {
    const route = root.SUBSTANCES.byId('heparin').routes.find(route => route.pumpHalfLife);
    pump.activity = pumpActivity(pump, route, S.t) * (1 - fraction);
    pump.t = S.t;
  }
  // 仅中和已进入体内的肝素，后续泵入、皮下吸收和新的静推继续起效。
  for (const order of S.pk) {
    if (order.id !== 'heparin' || order.t > S.t) continue;
    const neutralized = fraction * heparinBolusLoad(order, S.t) / heparinBolusRemaining(S.t - order.t);
    order.heparinNeutralized = (order.heparinNeutralized || 0) + neutralized;
  }
}

function isHeparinAspirinInteraction({ a, b }) {
  return a === '阿司匹林' && b === '肝素';
}

function bolusEffectModifier(order, elapsed, lag, ke) {
  const ramp = Math.min(1, (elapsed - lag) / Math.max(1, (order.onset || 1) * 0.8));
  const plateau = elapsed <= lag + order.dur ? 1 : Math.exp(-ke * (elapsed - lag - order.dur));
  return Math.max(0, ramp) * plateau;
}

function recordProcedureStimulus(S, procedure) {
  if (isArrest(S)) return;
  let ketamine = 0, opioid = 0;
  for (const p of S.pk || []) {
    const sub = root.SUBSTANCES?.byId(p.id);
    if (p.id !== 'ketamine' && sub?.cls !== '阿片') continue;
    const age = (S.t - p.t) / 60;
    if (age < 0 || age > p.dur * 1.8) continue;
    const effect = p.scale * bolusEffectModifier(p, age, (p.onset || 0) * 0.35, Math.LN2 / Math.max(1, p.dur / 4.5));
    if (p.id === 'ketamine') ketamine += effect;
    else if (!(S.naloxoneUntil > S.t)) opioid += effect;
  }
  const awake = clamp((S.gcs - 6) / 7, 0, 1);
  const strength = awake * (1 - clamp(ketamine + opioid * 0.6, 0, 1));
  if (strength > 0) S.procedureStress = { t: S.t, strength };
  if (ketamine >= 0.2 || strength >= 0.3) {
    const response = ketamine >= 0.2 ? '氯胺酮已起效，操作刺激减轻' : '出现短时操作应激，可复评心率和血压';
    S.log.push([fmt(S.t), procedure + ' · ' + response, 'info', S.t, null, true]);
  }
}

const AFE_VISIBLE_BLEED_RATE = 0.008; // L/min
const AFE_STABLE_SECONDS = 10 * 60;

function hasAmnioticFluidEmbolism(S) {
  return S.tags?.includes('amnioticFluidEmbolism');
}

function advanceAfePulmonaryLoad(S) {
  const severity = S.afeSeverity ?? 1;
  const minutes = S.t / 60;
  // Early pulmonary vasoconstriction drives RV afterload and ventilation/perfusion mismatch.
  const load = severity * (minutes <= 5 ? 0.87 + 0.026 * minutes : Math.exp(-(minutes - 5) / (16 * severity)));
  S.afePulmonaryLoad = load;
  S.pvr = 1.8 + 9.2 * load;
  S.shuntSrc.afe = 0.20 * load;
}

function afeConsumptionDrive(S) {
  const severity = S.afeSeverity ?? 1;
  const minutes = S.t / 60;
  const onset = -Math.expm1(-Math.max(0, minutes - 1) / 3.5);
  const recovery = Math.exp(-Math.max(0, minutes - 20 * severity) / (18 * severity));
  return clamp(0.97 * severity * onset * recovery, 0, 1);
}

function afeVisibleBleeding(S) {
  return S.afeBleedRate >= AFE_VISIBLE_BLEED_RATE;
}

function advanceAfeBleeding(S, dtMin, clotting) {
  const placentaSite = Math.exp(-S.t / (55 * 60));
  const fibrinogenDeficit = clamp((2.2 - (S.fibrinogen ?? 2.6)) / 1.3, 0, 1);
  const plateletDeficit = clamp((110 - S.plt) / 85, 0, 1);
  const factorDeficit = clamp((0.85 - clotting) / 0.55, 0, 1);
  const impairment = 0.58 * fibrinogenDeficit + 0.18 * plateletDeficit + 0.24 * factorDeficit;
  const rate = 0.170 * (S.afeSeverity ?? 1) * placentaSite * impairment ** 1.5;
  const wasVisible = afeVisibleBleeding(S);
  S.afeBleedRate = rate < 0.0005 ? 0 : rate;
  if (afeVisibleBleeding(S) !== wasVisible) {
    const message = wasVisible ? '产垫新鲜血迹明显减少' : '产垫新鲜血迹持续增多';
    S.log.push([fmt(S.t), message, wasVisible ? 'info' : 'warn', S.t]);
  }
  const lost = S.afeBleedRate * dtMin;
  S.afeBloodLoss = (S.afeBloodLoss || 0) + lost;
  return lost;
}

function dicFactorDeficit(S) {
  const threshold = hasAmnioticFluidEmbolism(S) ? 0.15 : 0.30;
  return 0.7 * Math.max(0, (S.dicBurden || 0) - threshold);
}

const AFE_TRANSFUSIONS = new Set(['prbc', 'c_rbc', 'c_plt', 'ffp', 'c_plasma', 'cryoprecipitate', 'fibrinogenConcentrate']);

function afeHemostasisStable(S) {
  return !S.afeBleedRate && !S.visibleDIC && S.fibrinogen >= 2 && S.plt >= 100 &&
    dicFactorDeficit(S) <= 0.15 && S.hb >= 80;
}

function afeObservationReady(S) {
  const support = activeCirculationSupport(S);
  const transfusion = S.pk?.some(p => AFE_TRANSFUSIONS.has(p.id) && infusionProgress(S, p)?.running);
  return afeHemostasisStable(S) && S.afePulmonaryLoad < 0.2 && circulationStable(S, bp(S)) &&
    S.sao2 >= 0.94 && !S.vent && !S.oxygenFlow && !ADVANCED.hasEcmo(S) && !hasMechanicalCirculatorySupport(S) &&
    !support.running.length && !support.timed.length && !transfusion;
}

function trackAfeObservation(S) {
  S.afeStableSince = afeObservationReady(S) ? S.afeStableSince ?? S.t : null;
}

// Keep consumptive coagulopathy separate from anticoagulant activity and underlying liver disease.
function advanceDic(S, dtMin) {
  const shock = clamp((58 - S.map) / 23, 0, 1);
  const infection = clamp(((S.infection || 0) - 0.65) / 0.3, 0, 1);
  const heat = clamp((S.temp - 40.2) / 1.4, 0, 1);
  const inflammation = S.tags?.includes('pancreatitis') ? clamp(((S.lac || 0) - 4) / 6, 0, 1) : 0;
  const systemicInfection = S.tags?.includes('sepsis') ? 0.72 : 0.4;
  const afe = hasAmnioticFluidEmbolism(S);
  const obstetricDrive = afe ? afeConsumptionDrive(S) : 0;
  const drive = Math.max(shock, infection * (systemicInfection + (1 - systemicInfection) * shock), heat, inflammation, obstetricDrive);
  const previous = S.dicBurden || 0;
  if (!previous && !drive) return;
  const timescale = drive > previous ? (obstetricDrive >= drive && afe ? 3.5 : 14) : 35;
  const next = previous + (drive - previous) * -Math.expm1(-dtMin / timescale);
  S.dicBurden = next < 0.0001 && !drive ? 0 : next;
  const depletion = Math.max(0, S.dicBurden - 0.15);
  const change = depletion - Math.max(0, previous - 0.15);
  const fibrinogenBaseline = S.cas?.init?.fibrinogen ?? 2.6;
  const plateletBaseline = S.cas?.init?.plt ?? 240;
  const fibrinogenConsumption = afe ? 2.85 : 2.4;
  const plateletConsumption = afe ? 230 : 205;
  if (change) {
    S.fibrinogen = clamp((S.fibrinogen ?? fibrinogenBaseline) - fibrinogenConsumption * change, 0.2,
      Math.max(S.fibrinogen ?? fibrinogenBaseline, fibrinogenBaseline));
    S.plt = clamp((S.plt ?? plateletBaseline) - plateletConsumption * change, 5,
      Math.max(S.plt ?? plateletBaseline, plateletBaseline));
  }
  // Ongoing consumption gradually uses replacement products while the insult persists.
  if (drive > 0.6 && S.dicBurden > 0.45) {
    const turnover = -Math.expm1(-dtMin * drive / 22);
    const plateletTarget = Math.max(5, plateletBaseline - plateletConsumption * depletion);
    const fibrinogenTarget = Math.max(0.2, fibrinogenBaseline - fibrinogenConsumption * depletion);
    S.plt -= Math.max(0, S.plt - plateletTarget) * turnover;
    S.fibrinogen -= Math.max(0, S.fibrinogen - fibrinogenTarget) * turnover;
    if (S.plasmaFactorSupport > 0) S.plasmaFactorSupport *= 1 - turnover;
  }
  const visible = S.dicBurden >= (S.visibleDIC ? 0.45 : 0.60) &&
    (S.fibrinogen < (S.visibleDIC ? 1.75 : 1.55) || S.plt < (S.visibleDIC ? 110 : 90));
  if (visible !== !!S.visibleDIC) {
    const findings = afe ? '静脉穿刺点及黏膜出现持续渗血' : '多处穿刺点及黏膜出现弥漫性渗血';
    S.log.push([fmt(S.t), visible ? findings : '多处弥漫性渗血已缓解', visible ? 'warn' : 'info', S.t]);
  }
  S.visibleDIC = visible;
}

function coagulation(S) {
  const heparin = heparinActivity(S);
  let aspirin = 0;
  let thrombolysis = 0;
  for (const order of S.pk || []) {
    if (order.id !== 'alteplase' && !(heparin > 0 && order.id === 'aspirin')) continue;
    const elapsed = (S.t - order.t) / 60;
    const lag = Math.max(0, order.onset || 0) * 0.35;
    if (elapsed < lag || S.t > drugCourseEndsAt(order)) continue;
    if (order.id === 'alteplase' && order.infusionMinutes) {
      const activity = infusionResponse(order, S.t);
      thrombolysis += (order.eff?.coag ?? 0) * pumpEffectScale(order.scale * activity);
      continue;
    }
    const modifier = bolusEffectModifier(order, elapsed, lag, Math.LN2 / Math.max(1, order.dur / 4.5));
    if (order.id === 'alteplase') thrombolysis += (order.eff?.coag ?? 0) * pumpEffectScale(order.scale) * modifier;
    else aspirin += order.scale * modifier;
  }
  const interaction = aspirin > 0 ? root.SUBSTANCES?.INTERACTIONS.find(isHeparinAspirinInteraction)?.eff.coag ?? 0 : 0;
  const heparinEffect = -0.35 * pumpEffectScale(heparin) + interaction * Math.min(1, aspirin, heparin);
  return clamp((S.coag ?? 1) + (S.plasmaFactorSupport || 0) + heparinEffect + thrombolysis - dicFactorDeficit(S), 0.05, 2);
}

function restoreCoagulation(S, saved) {
  if (saved.coagulationKineticsVersion === 1) return;
  S.coagulationKineticsVersion = 1;
  const substances = root.SUBSTANCES;
  if (!substances || !Number.isFinite(saved.coag) || S.bleedRate > 0 || S.warfarinLoad > 0 || S.dabigatranLoad > 0 ||
      saved.given?.some(order => order.id === 'protamine')) return;

  // 旧版把临时抗凝、溶栓效应积分进凝血基线。按给药记录估算可恢复部分，并保留基础病和肝损的限制。
  let legacyLoss = 0;
  for (const order of saved.given || []) {
    if ((order.id !== 'heparin' && order.id !== 'alteplase') || order.pumpAction ||
        !Number.isFinite(order.t) || !(order.d > 0)) continue;
    const drug = substances.byId(order.id);
    const route = drug.routes?.find(route => route.r === order.route);
    if (route?.pumpHalfLife) continue;
    const duration = (route?.du ?? drug.dur) * (S.pkScale || 1);
    const lag = (route?.on ?? drug.onset) * 0.35;
    const elapsed = Math.min((S.t - order.t) / 60, duration * 1.8);
    const integrated = -Math.expm1(-Math.LN2 * Math.max(0, elapsed - lag) / Math.max(1, duration / 4.5));
    legacyLoss -= drug.eff.coag * order.d / (route?.d ?? drug.dose) * integrated;
  }
  const interaction = substances.INTERACTIONS.find(isHeparinAspirinInteraction);
  legacyLoss -= (interaction?.eff.coag ?? 0) * clamp(saved._ixAcc?.['阿司匹林|肝素'] ?? 0, 0, 1);
  const ceiling = Math.min(S.cas?.init?.coag ?? 1, 1 - 0.78 * (S.hepatotox || 0));
  S.coag = Math.max(saved.coag, Math.min(ceiling, saved.coag + legacyLoss));
}

function isTimedCirculatorySupport(order) {
  return CIRCULATORY_PUMPS.has(order.id) ||
    (order.route === '泵入' && TIMED_PRESSORS.has(order.id)) ||
    (order.route === '静推' && (order.id === 'epi' || order.id === 'milrinone'));
}

function markCirculatorySupport(S) {
  S.hadCirculatorySupport = true;
  S.circulationStableSince = null;
}

function circulationStable(S, pressure) {
  return hasPulse(S) && pressure.sys >= CIRCULATION_MIN_SYSTOLIC && pressure.map >= CIRCULATION_MIN_MAP;
}

function hasMechanicalCirculatorySupport(S) {
  return ADVANCED.active(S, 'vaEcmo') || ADVANCED.active(S, 'iabp');
}

function activeCirculationSupport(S) {
  const running = Object.keys(S.pumps || {}).filter(id => CIRCULATORY_PUMPS.has(id) && pumpRate(S, id) > 0);
  // 旧版泵入医嘱仍走原有 PK 时程，维持和衰减直到该条 PK 记录移除。
  const timed = (S.pk || []).filter(p => p.scale > 0 && isTimedCirculatorySupport(p) &&
    (!p.infusionMinutes || infusionDeliveredMinutes(p) > 0) && S.t + 1e-7 < drugCourseEndsAt(p));
  return { running, timed };
}

function drugCourseEndsAt(order) {
  return order.t + (order.dur * 1.8 + (order.infusionMinutes ? infusionDeliveredMinutes(order) : 0)) * 60;
}

function trackCirculationObservation(S) {
  if (!S.hadCirculatorySupport) return;
  const support = activeCirculationSupport(S);
  if (hasMechanicalCirculatorySupport(S) || support.running.length || support.timed.length || !circulationStable(S, bp(S))) {
    S.circulationStableSince = null;
  } else S.circulationStableSince ??= S.t;
}

function aorticBypassIndicated(S) {
  return EMERGENCY_CASES?.aorticBypassIndicated?.(S) === true;
}

function aorticPerfusionStable(S) {
  const pressure = bp(S);
  return S.rhythm === 'sinus' && circulationStable(S, pressure) && pressure.sys <= 160 && S.hr >= 50 && S.hr <= 110 && S.spo2 >= 92;
}

function aorticBypassReady(S) {
  return aorticBypassIndicated(S) &&
    ADVANCED.aorticStableSeconds(S, aorticPerfusionStable(S)) >= ADVANCED.AORTIC_PREP_STABILITY - 1e-7;
}

function dialysisStartBlocker(S) {
  if (!accessOpen(S)) return '本例已结束';
  if (ADVANCED.active(S, 'tpe')) return '请先结束血浆置换，释放中心静脉通路';
  if (ADVANCED.active(S, 'crrt')) {
    return S.advancedCare.crrt.trial ? '本床 CRRT 正在试撤，确认停机后可开始血液透析' : '本床正在运行 CRRT';
  }
  if (S.dialysisUntil > S.t) {
    const minutes = Math.ceil((S.dialysisUntil - S.t) / 60);
    return `血液透析进行中，预计还需 ${minutes} 分钟`;
  }
  return '';
}

function stopDialysis(S) {
  if (!accessOpen(S) || !(S.dialysisUntil > S.t)) return false;
  S.dialysisUntil = S.t;
  if (needsRenalObservation(S)) {
    S.akiObservation = null;
    trackAkiObservation(S);
  }
  S.log.push([fmt(S.t), '血液透析已提前终止，需复查电解质、酸碱及肾功能，观察血钾反跳', 'info', S.t, null, true]);
  return true;
}

function tpeResumeBlocker(S) {
  if (!accessOpen(S)) return '本例已结束';
  if (!S.advancedCare?.tpe?.trial) return '当前没有暂停的血浆置换';
  return ADVANCED.tpeAccessBlocker(S);
}

function advancedDevice(S, id) {
  const status = ADVANCED.status(S, id);
  if (id === 'iabp') {
    return { ...status, ratio: status.active ? status.trial ? '1:2' : '1:1' : null,
      ...iabpEffects(S) };
  }
  if (id === 'tpe') {
    const durationSeconds = ADVANCED.DEVICES.tpe.durationSeconds;
    const phase = status.active ? status.trial ? 'paused' : 'running' : status.seconds >= durationSeconds ? 'completed'
      : status.startedAt != null ? 'stopped' : 'idle';
    const reason = phase === 'running' ? '' : phase === 'paused' ? tpeResumeBlocker(S) : ADVANCED.tpeStartBlocker(S);
    return { ...status, status: phase, elapsedMinutes: status.seconds / 60, durationMinutes: durationSeconds / 60,
      remainingMinutes: (durationSeconds - status.seconds) / 60, reason,
      canStart: !status.active && !reason, canResume: phase === 'paused' && !reason,
      canPause: phase === 'running' && accessOpen(S), canStop: status.active && accessOpen(S) };
  }
  if (id !== 'aorticBypass') return status;
  return { ...status,
    stableSeconds: ADVANCED.aorticStableSeconds(S, aorticPerfusionStable(S)),
    stableSecondsRequired: ADVANCED.AORTIC_PREP_STABILITY,
    ready: aorticBypassReady(S),
  };
}

function vaEcmoReadings(S) {
  const { sys, dia, map } = bp(S);
  const spo2 = pulseOximetry(S);
  const pressure = sys === dia ? `平均动脉压 ${map} mmHg（无搏动波形）`
    : `血压 ${sys}/${dia} mmHg（MAP ${map}）`;
  return `${pressure}，血氧 ${spo2 == null ? '无脉氧信号' : `SpO₂ ${spo2}%`}，心率 ${Math.round(S.hr)} 次/分，末梢灌注 ${supportPerfusionReading(S, map)}`;
}

function supportPerfusionReading(S, map) {
  if (map < 45 || S.do2 < 0.5 * S.do2Crit) return '明显受损';
  return map < CIRCULATION_MIN_MAP || S.do2 < S.do2Crit ? '再充盈延迟' : '再充盈无明显延迟';
}

function iabpReadings(S) {
  const { active, ratio, synchronized, diastolicAugmentation, systolicUnloading } = advancedDevice(S, 'iabp');
  const { sys, dia, map } = bp(S);
  const mode = !active ? '反搏已停止' : synchronized ? `反搏 ${ratio}，已同步自主搏动`
    : `反搏 ${ratio}，等待自主搏动同步`;
  const pressure = hasPulse(S) ? `血压 ${sys}/${dia} mmHg（MAP ${map}）`
    : `平均动脉压 ${map} mmHg（无自主搏动）`;
  const augmentation = synchronized ? `，反搏增强压 ${r1(dia + diastolicAugmentation)} mmHg（辅助搏动舒张峰压）` +
    `，辅助搏动舒张增压 ${r1(diastolicAugmentation)} mmHg、收缩卸载 ${r1(systolicUnloading)} mmHg` : '';
  return `${mode}，${pressure}${augmentation}，心率 ${Math.round(S.hr)} 次/分，末梢灌注 ${supportPerfusionReading(S, map)}`;
}

function reportedDeviceValue(result, label, unit) {
  if (!result) return `${label} 待查`;
  const time = result.sampledAt;
  const sampled = Number.isFinite(time) ? `采样 ${fmt(time)}:${String(Math.floor(time % 60)).padStart(2, '0')}` : '采样时间未记录';
  return `${label} ${result.value}${unit ? ' ' + unit : ''}（${sampled}）`;
}

function advancedDeviceReadings(S, id) {
  if (id === 'iabp') return iabpReadings(S);
  if (id === 'vaEcmo') return vaEcmoReadings(S);
  if (id === 'vvEcmo') {
    const spo2 = pulseOximetry(S);
    const co2 = reportedDeviceValue(knownResults(S).paco2, 'PaCO₂', 'mmHg');
    return `血氧 ${spo2 == null ? '无脉氧信号' : `SpO₂ ${spo2}%`}，呼吸 ${Math.round(S.rr)} 次/分，${co2}`;
  }
  if (id === 'eeg') {
    const reading = ADVANCED.eegReading(S);
    const seizure = reading.lastSeizureAt == null ? '' : ` 最近发作样活动 ${fmt(reading.lastSeizureAt)}。`;
    return reading.text + seizure;
  }
  const state = S.advancedCare?.[id];
  if (id === 'tpe') {
    const progress = advancedDevice(S, id);
    const activities = { idle: '未开始', running: '正在置换', paused: '置换暂停', completed: '疗程完成', stopped: '提前结束' };
    const values = knownResults(S);
    return [`${activities[progress.status]}，已置换 ${Math.floor(progress.elapsedMinutes)}/${progress.durationMinutes} 模拟分钟`,
      `GCS ${S.gcs}`, `MAP ${S.map} mmHg`, reportedDeviceValue(values.coag, '凝血指数', ''),
      reportedDeviceValue(values.inr, 'INR', ''), reportedDeviceValue(values.ca, '离子钙', 'mmol/L')].join('，');
  }
  if (id === 'crrt') {
    const activity = state?.trial ? '净化暂停' : state?.active ? '正在净化' : '净化已停止';
    const values = knownResults(S);
    const urine = S.urineDrained ? `尿量 ${r1(S.uo * 60)} mL/h` : '尿量 待观察';
    const thermal = !state?.active || state.trial ? '回路控温已暂停' :
      ADVANCED.temperatureDevice(S) ? '体温由专用控温设备管理' : `回路控温目标 ${CRRT_TEMPERATURE_TARGET} ℃`;
    return [activity, reportedDeviceValue(values.k, '血钾', 'mmol/L'), reportedDeviceValue(values.cr, '肌酐', 'µmol/L'),
      reportedDeviceValue(values.bun, '尿素氮', 'mmol/L'), reportedDeviceValue(values.na, '血钠', 'mmol/L'),
      reportedDeviceValue(values.hco3, '碳酸氢根', 'mmol/L'), urine, `核心体温 ${S.temp.toFixed(1)} ℃`, thermal].join('，');
  }
  if (id === 'ttm' || id === 'aorticBypass') {
    const temperature = `核心体温 ${Number.isFinite(S.temp) ? `${S.temp.toFixed(1)} ℃` : '未取得读数'}`;
    const activity = state?.trial ? '控温暂停' : state?.phase === 'rewarming' ? '受控复温中'
      : state?.active ? '正在控温' : '控温已结束';
    const target = state?.active ? `，目标 ${state.target} ℃` : '';
    const readings = `${activity}，${temperature}${target}`;
    return id === 'aorticBypass' ? `${readings}，${vaEcmoReadings(S)}` : readings;
  }
  return '';
}

function ttmStartBlocker(S) {
  if (!S.running || S.death || S.discharged || S.dischargeOutcome) return '本例已结束';
  if (ADVANCED.active(S, 'ttm')) return `${ADVANCED.DEVICES.ttm.name} 已启用`;
  if (!Number.isFinite(S.temp)) return '需先取得核心体温读数';
  if (ADVANCED.temperatureDevice(S)) return '本床已有设备控温或正在复温';
  const indicated = hasPulse(S) && (S.roscAt != null || S.arrests > 0) && S.gcs <= 8;
  return indicated || allowsRiskyActions(S) ? '' : '适用于心脏骤停复苏后仍昏迷的患者';
}

function iabpStartBlocker(S) {
  if (!accessOpen(S)) return '本例已结束';
  if (ADVANCED.active(S, 'iabp')) return '本床已启用 IABP';
  const ascendingDissection = S.aorticSurgeryCompletedAt == null &&
    EMERGENCY_CASES?.hasEvidence(S, 'aorta_cta', 'ascendingAortaDissection');
  const descendingDissection = S.tevarCompletedAt == null &&
    EMERGENCY_CASES?.hasEvidence(S, 'aorta_cta', 'descendingAortaDissection');
  return ascendingDissection || descendingDissection ? '主动脉 CTA 已证实夹层，禁止启动 IABP' : '';
}

function advancedDeviceAction(S, id, enable) {
  if (id === 'ttm' && enable === true) {
    const reason = ttmStartBlocker(S);
    if (reason) return { ok: false, reason };
  }
  if (id === 'iabp' && enable === true) {
    const reason = iabpStartBlocker(S);
    if (reason) return { ok: false, reason };
  }
  if (id === 'aorticBypass') {
    if (enable === true && !ADVANCED.active(S, id)) {
      if (!Number.isFinite(S.temp)) return { ok: false, reason: '需先取得核心体温读数' };
      if (!aorticBypassIndicated(S)) return { ok: false, reason: '需先由主动脉 CTA 证实 A 型夹层累及主动脉弓' };
    } else if ((enable === false || enable === 'trial') &&
               S.aorticSurgeryStartedAt != null && S.aorticSurgeryCompletedAt == null) {
      return { ok: false, reason: '主动脉弓修复正在进行，完成后由手术团队开始受控复温' };
    } else if (enable === 'trial' && S.aorticSurgeryCompletedAt != null) {
      return { ok: false, reason: '主动脉弓修复已完成，术后进入受控复温' };
    }
  }
  const vaEcmo = id === 'vaEcmo';
  const trialChange = enable === 'trial' || enable === 'restore';
  const trialStop = id !== 'tpe' && enable === false && S.advancedCare?.[id]?.trial;
  const before = trialChange || trialStop ? advancedDeviceReadings(S, id) : null;
  const result = trialChange ? ADVANCED.trialAction(S, id, enable === 'trial', before) : ADVANCED.action(S, id, enable, fmt);
  if (!result.ok) return result;
  if (vaEcmo || id === 'vvEcmo') {
    if (vaEcmo) {
      markCirculatorySupport(S);
      if (enable && circuitFlowVA(S) >= ECPR_FLOW) stopCompressions(S);
    }
    S.hadOxygenSupport = true;
    S.roomAirStableSince = null;
    updateCirculation(S);
    updateOxygenation(S);
    updateCirculation(S);
  }
  if (id === 'iabp') {
    if (enable) markCirculatorySupport(S);
    updateCirculation(S);
    trackCirculationObservation(S);
  }
  if (id === 'crrt') S.akiObservation = null;
  if (before != null) {
    const restored = { eeg: '结束试撤，恢复采集', tpe: '继续置换' }[id] || '结束试撤，恢复原支持';
    const action = id === 'tpe' && enable === 'trial' ? '暂停置换'
      : trialStop ? ADVANCED.active(S, id) ? '试撤后开始受控复温' : '试撤后确认停机'
        : enable === 'trial' ? '开始试撤' : restored;
    S.log.push([fmt(S.t), `${ADVANCED.DEVICES[id].name} ${action}｜操作前 ${before}｜操作后 ${advancedDeviceReadings(S, id)}`,
      'good', S.t, null, true]);
  }
  return result;
}

function changePump(S, sub, route, rate, pause = false) {
  const previous = S.pumps?.[sub.id];
  const oldRate = previous?.rate || 0;
  const pausedRate = previous?.pausedRate || 0;
  if (pause ? !route.pumpPause || !oldRate : rate === oldRate && !(rate === 0 && pausedRate)) return null;
  const action = pause ? 'pause' : rate === 0 ? 'stop' : oldRate ? 'adjust' : pausedRate ? 'resume' : 'start';
  const unit = route.unit || sub.unit;
  const recordedRate = rate || oldRate || pausedRate;
  const record = { id: sub.id, n: sub.n, d: recordedRate, unit, route: route.r, t: S.t, pumpAction: action };
  const pump = { rate, activity: pumpActivity(previous, route, S.t), t: S.t };
  S.given ||= [];
  let segment;
  if (route.pumpPause) {
    const pumpDoseUnit = unit === WEIGHT_BASED_PUMP_UNIT ? 'mg' : sub.unit;
    segment = S.given[previous?.givenIndex];
    if (segment) segment.endedAt = S.t;
    if (pause) pump.pausedRate = oldRate;
    if (rate > 0) {
      pump.givenIndex = S.given.length;
      Object.assign(record, { pumpSeconds: 0, pumpDose: 0, pumpDoseUnit, cost: 0 });
    }
    pump.delivery = action === 'start' ? { startedAt: S.t, seconds: 0, dose: 0, unit: pumpDoseUnit, cost: 0 } : previous.delivery;
    if (action === 'adjust') pump.delivery.adjustedAt = S.t;
  }
  S.pumps ||= {};
  S.pumps[sub.id] = pump;
  if (CIRCULATORY_PUMPS.has(sub.id)) {
    if (rate > 0) markCirculatorySupport(S);
    else trackCirculationObservation(S);
  }
  S.given.push(record);
  if (action === 'start' && root.TRAITS) root.TRAITS.onDrug(S, sub, rate);
  if (rate > 0 && S.lastGiven !== undefined) S.lastGiven = sub.id;
  const details = segment?.pumpSeconds > 0
    ? ` · 上段已泵入 ${Math.round(segment.pumpDose * 1000) / 1000} ${segment.pumpDoseUnit || sub.unit}，药费 ¥${r2(segment.cost).toFixed(2)}` : '';
  S.log.push([fmt(S.t), pumpOrder(sub.n, action, recordedRate, unit) + details, 'good', S.t, null, true]);
  if (rate > 0) logInteractionWarnings(S, sub.n);
  return recordedRate;
}

function stopPump(S, drugId) {
  const sub = root.SUBSTANCES?.byId(drugId);
  const route = sub?.routes?.find(rt => rt.pumpHalfLife);
  return route ? changePump(S, sub, route, 0) : null;
}

function pausePump(S, drugId) {
  const sub = root.SUBSTANCES?.byId(drugId);
  const route = sub?.routes?.find(rt => rt.pumpPause);
  return route ? changePump(S, sub, route, 0, true) : null;
}

function finishPumps(S) {
  for (const [id, pump] of Object.entries(S.pumps || {})) {
    if (pump.rate > 0 || pump.pausedRate > 0) stopPump(S, id);
  }
  if (!S.running) closeVascularAccess(S);
}

function pumpEffect(S, drugId) {
  const sub = root.SUBSTANCES?.byId(drugId);
  const route = sub?.routes?.find(rt => rt.pumpHalfLife);
  return route ? pumpEffectScale(pumpActivity(S.pumps?.[sub.id], route, S.t)) : 0;
}

const EFFECT_DECAY_MINUTES = 90;
const DIURESIS_DECAY_MINUTES = 60;
const KETONE_PRODUCTION_REFERENCE = 0.25;

function insulinActivity(S) {
  let activity = S.eff?.insulin ?? 0;
  for (const p of S.pk || []) {
    if (p.id === 'insulin' && p.infusionMinutes) {
      activity += p.scale * infusionActivity((S.t - p.t) / 60, p.infusionMinutes, 1 / EFFECT_DECAY_MINUTES,
        infusionDeliveredMinutes(p));
    }
  }
  return Math.min(3.5, activity);
}

function recordAdverseExposure(exposures, substance, activity) {
  if (!substance?.adverse || !(activity > 0)) return;
  exposures.set(substance, (exposures.get(substance) || 0) + activity);
}

const ADVERSE_EFFECT_RESPONSE_MINUTES = 8;
const DRUG_SEIZURE_DECAY_MINUTES = 30;

function advanceDrugSeizure(S, drive, minutes) {
  if (!(S.drugSeizure > 0 || drive > 0)) return;
  const severity = S.seizure || 0;
  const previous = clamp(S.drugSeizure || 0, 0, severity);
  const primary = severity - previous;
  // 超过毒性阈值时加入发作驱动，药源性部分随模拟时间消退。
  const lostFraction = -Math.expm1(-minutes / DRUG_SEIZURE_DECAY_MINUTES);
  const input = drive * (DRUG_SEIZURE_DECAY_MINUTES / ADVERSE_EFFECT_RESPONSE_MINUTES) * lostFraction;
  const remaining = clamp(previous * (1 - lostFraction) + input, 0, 1 - primary);
  S.drugSeizure = drive === 0 && remaining < 0.001 ? 0 : remaining;
  S.seizure = primary + S.drugSeizure;
}

function applyAdverseEffects(S, exposures, changes, minutes) {
  const absorbed = 1 - Math.exp(-minutes / ADVERSE_EFFECT_RESPONSE_MINUTES);
  let seizureDrive = 0;
  for (const [substance, activity] of exposures) {
    const { threshold, eff } = substance.adverse;
    const excess = Math.max(0, activity - threshold);
    if (!excess) continue;
    const response = pumpEffectScale(excess);
    for (const [key, amount] of Object.entries(eff)) {
      const effect = amount * response;
      if (MOD_KEYS.includes(key)) changes[key] += effect;
      else if (key === 'seizure' && effect > 0) seizureDrive += effect;
      else applyDelta(S, key, effect * absorbed);
    }
  }
  advanceDrugSeizure(S, seizureDrive, minutes);
}

function ketoneProduction(S, insulinEffect) {
  // 胰岛素储备不足时，感染或低灌注等应激可进一步驱动脂解。血糖本身不驱动产酮。
  const reserve = S.insulinBase ?? 0.9;
  const relativeDeficit = clamp((0.75 - reserve) / 0.4, 0, 1);
  const absoluteDeficit = clamp((0.35 - reserve) / 0.3, 0, 1);
  const stress = Math.max(clamp(S.infection || 0, 0, 1), clamp((70 - (S.map ?? 85)) / 25, 0, 1));
  const secondary = KETONE_PRODUCTION_REFERENCE * Math.max(absoluteDeficit, relativeDeficit * stress);
  const drive = Math.max(S.ketoneProd || 0, secondary);
  return drive * (1 - 0.90 * clamp(insulinEffect + (S.insulinLoad || 0) * 0.5, 0, 1));
}

function restoreKetoneBurden(S) {
  if (!Number.isFinite(S.ketoneBurden)) {
    // 已有入院酮症的病例带入基线。继发负荷从病程逐步累积，兼容没有此字段的旧档。
    const baseline = S.ketoneProd > 0 ? ketoneProduction(S, insulinActivity(S)) : 0;
    S.ketoneBurden = clamp(baseline / KETONE_PRODUCTION_REFERENCE, 0, 1);
  }
}

function logInfusionStart(S, order) {
  const label = `开始${order.route} ${order.n}（${infusionDetails(order.dose, order.unit, order.infusionMinutes)}）`;
  S.log.push([fmt(S.t), label, 'good', S.t, null, true]);
}

function give(S, drugId, dose, route, bill = true) {
  if (dose != null && !(Number.isFinite(dose) && dose > 0)) return null;
  const SUB = root.SUBSTANCES;
  if (SUB) {
    const s = SUB.byId(drugId);
    if (s) {
      const selectedRoute = s.routes?.find(x => x.r === (route || s.route));
      const pumpRoute = selectedRoute?.pumpHalfLife ? selectedRoute :
        route === '泵入' ? s.routes?.find(rt => rt.pumpHalfLife) : undefined;
      if (pumpRoute) {
        const rate = dose ?? pumpRoute.d;
        if (!(Number.isFinite(rate) && rate > 0) || rate > (pumpRoute.maxDose ?? Infinity)) return null;
        return changePump(S, s, pumpRoute, rate);
      }
      if (!selectedRoute && route && route !== s.route) return null;
      const timedRoute = selectedRoute?.infusionMinutes || selectedRoute?.infusionMinutesPerUnit;
      const d = dose ?? (selectedRoute?.d ?? s.dose);
      if (s.id === 'ketamine' && (!selectedRoute || !(Number.isFinite(d) && d > 0))) return null;
      if (timedRoute && (!(Number.isFinite(d) && d > 0) || d > (selectedRoute.maxDose ?? Infinity))) return null;
      if ((s.id === 'heparin' || s.id === 'bicarb') && !(Number.isFinite(d) && d > 0)) return null;
      const infusionMinutes = timedRoute ? SUB.infusionMinutesFor(selectedRoute, d) : undefined;
      if (timedRoute && (!(infusionMinutes > 0) || !Number.isFinite(infusionMinutes))) return null;
      const cost = bill ? drugPrice(s, d, S.patient) : 0;
      chargeSubstance(S, s, cost);
      const on = selectedRoute?.on ?? s.onset;
      const du = selectedRoute?.du ?? s.dur;
      // 静滴按该途径的默认总量换算强度；旧胰岛素有限泵入沿用 10 U 标尺。
      const refDose = s.id === 'insulin' && infusionMinutes ? s.dose : (selectedRoute?.d ?? s.dose);
      // 凝血因子补充和 MTX 裂解先接收总量，再由救援模型按体重换算浓度。
      const totalAmountScale = s.eff.warfarinFactors || s.eff.mtxCleavage
        ? dosingWeight(S.patient) / REFERENCE_DOSING_WEIGHT : 1;
      const scale = d / (refDose || 1) * totalAmountScale;
      const pkMul = root.TRAITS?.pkDurationMultiplier?.(S, s.id) || S.pkScale || 1;
      S.pk = S.pk || [];
      S.given = S.given || [];
      if (BENZODIAZEPINES.has(s.id) && benzodiazepineExposure(S).load <= 0.1) {
        S.benzoBaseline = { gcs: S.gcs, rr: S.rr };
      }
      const order = { id: s.id, n: s.n, t: S.t, route: selectedRoute?.r || s.route,
                      onset: on, dur: du * pkMul, eff: s.eff, scale,
                      ...(infusionMinutes ? { infusionMinutes, dose: d, unit: s.unit, givenIndex: S.given.length,
                        doseEffectsOnDelivery: true } : {}) };
      if (infusionMinutes && s.id === 'nacetylcysteine') order.apapReduction = (S.tox.apap || 0) * d / refDose;
      S.pk.push(order);
      if (s.id === 'protamine') neutralizeHeparin(S, scale);
      if (scale > 0 && isTimedCirculatorySupport(order)) markCirculatorySupport(S);
      S.given.push({ id: s.id, n: s.n, d, unit: s.unit, route: route || s.route, t: S.t, cost,
                     ...(infusionMinutes ? { infusionMinutes } : {}) });
      if (!infusionMinutes) root.TRAITS?.onDrug(S, s, d);
      /* 性激素类药物：给药后进入体内激素库（12 h 半衰期），由 tick 里的激素段合并到 S.estrogen/testosterone */
      if (s.eff && s.eff.estrogen) S.estrogenExo = clamp((S.estrogenExo || 0) + s.eff.estrogen * scale, -1, 1.6);
      if (s.eff && s.eff.testosterone) S.testosteroneExo = clamp((S.testosteroneExo || 0) + s.eff.testosterone * scale, -1, 1.6);
      logInteractionWarnings(S, s.n);
      /* —— 特殊机制 —— */
      if (s.cls === '阿片') { S.lastOpioidAt = S.t; S.addict = clamp((S.addict || 0) + d / 60, 0, 1); }
      if (s.id === 'paracetamol' || s.id === 'acetaminophen') S.tox.apap += d;
      if (s.id === 'nacetylcysteine' && !infusionMinutes) S.tox.apap = 0;
      if (s.id === 'organophosphate') S.tox.op += d;
      if (s.id === 'pralidoxime' && !infusionMinutes) S.tox.op = Math.max(0, S.tox.op - d * 2);
      if (s.id === 'atropine' && S.tox.op > 0) S.tox.op = Math.max(0, S.tox.op - d);
      if (infusionMinutes) logInfusionStart(S, order);
      else {
        const label = `给予 ${s.n} ${d}${s.unit}（${route || s.route || '静推'}${s.id === 'ketamine' ? '，共 ' + r1(d * S.patient.weight) + ' mg' : ''}）`;
        S.log.push([fmt(S.t), label, 'good', S.t, null, true]);
      }
      if (s.id === 'calcium' || s.id === 'calcium_cl') S.caProtectUntil = S.t + (s.dur || 45) * 60;
      if (s.id === 'insulin' && !infusionMinutes) S.eff.insulin = Math.min(3.5, S.eff.insulin + d / 10);
      /* 苯二氮卓：终止癫痫发作（但也会压低意识——这是本病例的教学点） */
      if ((s.id === 'diazepam' || s.id === 'lorazepam' || s.id === 'midazolam') && (S.seizure || 0) > 0)
        applyDelta(S, 'seizure', -0.55 * (d / 10));
      /* 碳酸氢钠：三环类中毒的解毒机制（碱化血液 + 钠负荷，窄化 QRS） */
      if (s.id === 'bicarb' && !infusionMinutes && S.tca > 0) applyDelta(S, 'tca', -0.12 * scale);
      /* 儿茶酚胺的"在体"标记：供除颤成功率等旧逻辑使用（SVR 走 S.mod.svr 的乘法路径） */
      if (!infusionMinutes && (s.id === 'norepi' || s.id === 'epi' || s.id === 'dopamine')) {
        S.eff.norepi = Math.min(2, (S.eff.norepi || 0) + d / 8);
      }
      if (s.id === 'naloxone') {
        S.naloxoneGiven = true;
        /* 纳洛酮半衰期短：只拮抗 45 分钟，之后呼吸抑制重新出现（所以需要重复给药）
           —— 替代原来直接把 mod.rr / mod.gcs 写死加回来的做法 */
        S.naloxoneUntil = S.t + 45 * 60;
        S.lastNaloxoneAt = S.t;
        S.log.push([fmt(S.t), '纳洛酮拮抗阿片作用', 'good']);
      }
      CARDIAC_EMERGENCIES?.medication(S, s.id, d, { restoreSinusRhythm, refreshCardiacCirculation, fmt, deductActionScore });
      if (S.lastGiven !== undefined) S.lastGiven = s.id;
      return d;
    }
  }
  const D = Object.hasOwn(DRUGS, drugId) ? DRUGS[drugId] : null;
  if (!D) return null;
  const d = (dose == null ? D.defaultDose : dose);
  const timedRoute = Object.hasOwn(LEGACY_INFUSIONS, drugId) ? LEGACY_INFUSIONS[drugId] : null;
  const selectedRoute = route || D.routes[0];
  if (!D.routes.includes(selectedRoute)) return null;
  const scheduled = timedRoute?.r === selectedRoute || (drugId === 'insulin' && selectedRoute === '泵入');
  if ((scheduled || drugId === 'norepi' || drugId === 'bicarb') && !(Number.isFinite(d) && d > 0)) return null;
  const infusionMinutes = scheduled ? timedRoute.infusionMinutes ?? d * timedRoute.infusionMinutesPerUnit : undefined;
  if (scheduled && (!(infusionMinutes > 0) || !Number.isFinite(infusionMinutes))) return null;
  const cost = bill ? drugPrice(D, d, S.patient) : 0;
  if (bill) chargeSubstance(S, D, cost);
  if (scheduled) {
    const { name: n, unit } = D;
    const t = S.t;
    S.pk ||= [];
    S.given ||= [];
    const order = { id: drugId, n, dose: d, unit, t, route: selectedRoute, infusionMinutes,
                    dur: drugId === 'insulin' ? D.dur : 0, scale: d / D.defaultDose,
                    givenIndex: S.given.length, legacyInfusion: true };
    S.pk.push(order);
    S.given.push({ id: drugId, n, d, unit, t, route: selectedRoute, infusionMinutes, cost });
    logInfusionStart(S, order);
    return d;
  }
  D.apply(S, d, true, selectedRoute);
  return d;
}

function accessOrigin(S) {
  return { seed: S.seed ?? S.cas?.seed, prehospitalAccess: S.cas?.prehospitalAccess };
}

function accessOpen(S) {
  return S.running && !S.death && !S.discharged && !S.dischargeOutcome;
}

function accessContext(S) {
  return { patient: S.cas, actual: S, difficulty: caseDifficulty(S), now: S.t, sedated: benzodiazepineExposure(S).sedated };
}

function restoreVascularAccess(S, saved) {
  const state = VASCULAR.restoreState(saved, accessOrigin(S));
  S.vascularAccess = state;
  if (!accessOpen(S)) {
    state.attempt = null;
    return;
  }
  if (Array.isArray(saved?.lines) || VASCULAR.hasAccess(state)) return;
  // Older saves may already be delivering medication when no access state was recorded.
  const continuousPump = Object.values(S.pumps || {}).some(pump => pump.rate > 0 || pump.pausedRate > 0);
  const timedPump = (S.pk || []).some(order => order.route?.includes('泵入') && infusionProgress(S, order)?.running);
  if (continuousPump || timedPump) VASCULAR.addLegacyLine(state);
}

function accessState(S) {
  const { lines, attempt } = S.vascularAccess;
  return { lines, attempt, available: VASCULAR.hasAccess(S.vascularAccess) };
}

function medicationOrder(id, dose, route) {
  const drug = root.SUBSTANCES?.byId(id);
  const legacy = Object.hasOwn(DRUGS, id) ? DRUGS[id] : null;
  const routeName = route || drug?.route || legacy?.routes[0];
  const routes = drug?.routes || (drug ? [{ r: drug.route, d: drug.dose }] : []);
  const selected = routes.find(item => item.r === routeName) ||
    (routeName === '泵入' ? routes.find(item => item.pumpHalfLife) : null);
  if (drug ? !selected : !legacy?.routes.includes(routeName)) return null;
  const amount = dose ?? selected?.d ?? legacy?.defaultDose;
  if (!(Number.isFinite(amount) && amount > 0) || amount > (selected?.maxDose ?? Infinity)) return null;
  const actualRoute = selected?.r ?? routeName;
  return { id: drug?.id ?? id, dose: amount, route: actualRoute,
    vascular: /静|输血|输注|输液|泵入/.test(actualRoute) };
}

function orderMedication(S, id, dose, route) {
  if (!accessOpen(S)) return { ok: false, status: 'invalid', reason: '当前病例已结束' };
  const order = medicationOrder(id, dose, route);
  if (!order) return { ok: false, status: 'invalid', reason: '给药途径或剂量无效' };
  if (order.vascular && !VASCULAR.hasAccess(S.vascularAccess)) {
    return { ok: false, status: 'access', reason: '未建立血管通路' };
  }
  const logIndex = S.log.length;
  if (give(S, order.id, order.dose, order.route) == null) {
    return { ok: false, status: 'invalid', order, reason: '医嘱未执行，请检查当前设置' };
  }
  const entries = S.log.slice(logIndex);
  const entry = entries.findLast(item => item[5]) ?? entries.at(-1);
  return { ok: true, status: 'given', order, entry };
}

function accessOptions(S) {
  const options = VASCULAR.getOptions(S.vascularAccess, accessContext(S));
  if (!accessOpen(S)) return options.map(option => ({ ...option, enabled: false, reason: '当前病例已结束' }));
  if (!ADVANCED.active(S, 'tpe')) return options;
  return options.map(option => option.type === 'cvc' ? option
    : { ...option, enabled: false, reason: '血浆置换正在占用中心静脉通路' });
}

function startAccess(S, type) {
  if (!accessOpen(S)) return { ok: false, reason: '当前病例已结束' };
  if (type !== 'cvc' && ADVANCED.active(S, 'tpe')) return { ok: false, reason: '血浆置换正在占用中心静脉通路' };
  const result = VASCULAR.start(S.vascularAccess, { ...accessContext(S), type });
  if (result.ok) {
    const { name, seconds } = result.attempt;
    S.log.push([fmt(S.t), `操作 开始${name}（预计 ${seconds} 模拟秒）`, 'info', S.t, null, true]);
  }
  return result;
}

function accessRemaining(S) {
  return VASCULAR.getRemaining(S.vascularAccess, S.t);
}

function completeAccess(S, now) {
  const result = VASCULAR.advance(S.vascularAccess, now);
  if (!result) return;
  const { success, attempt, cost } = result;
  chargeProcedure(S, cost, true);
  S.log.push([fmt(S.t), `操作 ${attempt.name}${success ? '成功' : '失败'}（费用 ¥${cost}）`,
    success ? 'good' : 'warn', S.t, null, true]);
}

function closeVascularAccess(S) {
  if (S.vascularAccess) S.vascularAccess.attempt = null;
}

function drugInducedDiuresis(S) {
  const dopamine = S.pumps?.dopamine && root.SUBSTANCES?.byId('dopamine');
  return (S.diuresis || 0) + (dopamine ? dopamine.eff.uo * pumpEffect(S, 'dopamine') : 0);
}

function urineOutput(S, renalPerf, includeOsmoticDiuresis = true, drugDiuresis = drugInducedDiuresis(S)) {
  const volFactor = clamp((S.vol - 2.3) / 2.1, 0.02, 1.6);
  const osmoticDiuresis = includeOsmoticDiuresis ? clamp((S.glu - 12) * 0.28, 0, 4.5) : 0;
  const renalCapacity = clamp(S.renalFactor ?? 1, 0.05, 1);
  const nativeCapacity = S.tags.includes('aki') ? renalCapacity : 1;
  const outflowLimit = S.tags.includes('bph') && !S.urineDrained ? 0.08 : 10;
  const nativeOutput = (0.95 * renalPerf * volFactor + osmoticDiuresis) * nativeCapacity;
  const produced = (nativeOutput + drugDiuresis * renalCapacity) * (1 - 0.50 * heatInjuryEffect(S));
  return clamp(produced, 0, outflowLimit);
}

function akiUrineRates(S) {
  const weight = S.patient?.weight ?? S.weight;
  const measured = 60 * S.uo;
  const renalPerf = clamp(computeMap(S) / 85, 0.12, 1.25);
  const spontaneous = Number.isFinite(S.uo) && weight > 0
    ? Math.min(measured, 60 * urineOutput(S, renalPerf, false, 0)) / weight : null;
  return { measured, spontaneous, weight };
}

function canObserveMildOliguria(S, spontaneous) {
  const potassium = r1(S.k);
  const creatinineLimit = S.cas?.apapRenalDischargeLimit ?? AKI_CREATININE_LIMIT;
  if (!(spontaneous >= AKI_SEVERE_OLIGURIA && S.cr <= creatinineLimit &&
      potassium >= DISCHARGE_K_MIN && potassium <= DISCHARGE_K_MAX &&
      S.hco3 >= 14 && S.ph >= 7.28 && circulationStable(S, bp(S)))) return false;
  if (!S.hadCirculatorySupport) return true;
  const { running, timed } = activeCirculationSupport(S);
  return !hasMechanicalCirculatorySupport(S) && !running.length && !timed.length;
}

function akiDialysisStoppedAt(S) {
  return Math.max(S.dialysisUntil ?? -1, S.advancedCare?.crrt?.stoppedAt ?? -1);
}

function akiCreatinineAlertLevel(dialysisStoppedAt, sampleTime, creatinine) {
  // 停透后的首个留观窗口允许小幅再平衡，后续新样本恢复通常的趋势容差。
  const postDialysisRebound = dialysisStoppedAt >= 0 && sampleTime + 1e-7 >= dialysisStoppedAt &&
    sampleTime + 1e-7 < dialysisStoppedAt + AKI_OBSERVATION;
  return creatinine + (postDialysisRebound ? AKI_POST_DIALYSIS_CREATININE_RISE : AKI_CREATININE_RISE);
}

function akiObservationWorsened(window, spontaneous, creatinine) {
  return window.urinePeak - spontaneous >= AKI_URINE_FALL ||
    creatinine >= window.creatinineAlertLevel;
}

function needsRenalObservation(S) {
  return S.tags?.includes('aki') || S.advancedCare?.crrt?.startedAt != null || S.cas?.apapRenalDischargeLimit != null;
}

function trackAkiObservation(S, previousTime = S.t) {
  // 跨过透析结束的这一拍仍含透析效应，以本拍结束为最早观察起点。
  if (ADVANCED.active(S, 'crrt') || S.dialysisUntil > S.t || !Number.isFinite(S.cr)) {
    S.akiObservation = null;
    return;
  }
  if (S.dialysisUntil > previousTime) S.akiObservation = null;
  const observation = S.akiObservation ??= { samples: [], urineStableSince: null };
  const { spontaneous } = akiUrineRates(S);
  observation.urineStableSince = spontaneous >= AKI_URINE_TARGET ? (observation.urineStableSince ?? S.t) : null;

  // 轻度少尿沿用同一个留观窗口，按每拍估算的自身尿量和肌酐判断是否恶化。
  if (canObserveMildOliguria(S, spontaneous)) {
    const creatinineAlertLevel = akiCreatinineAlertLevel(akiDialysisStoppedAt(S), S.t, S.cr);
    let window = observation.mildOliguria;
    if (!window || akiObservationWorsened(window, spontaneous, S.cr)) {
      window = { since: S.t, urinePeak: spontaneous, creatinineAlertLevel };
      observation.mildOliguria = window;
    } else {
      window.urinePeak = Math.max(window.urinePeak, spontaneous);
      window.creatinineAlertLevel = Math.min(window.creatinineAlertLevel, creatinineAlertLevel);
    }
  } else {
    observation.mildOliguria = null;
  }

  const { samples } = observation;
  const cutoff = S.t - AKI_OBSERVATION;
  while (samples.length > 1 && samples[1].t <= cutoff) samples.shift();
  const last = samples.at(-1);
  if (!last || S.t - last.t >= 60 - 1e-7) samples.push({ t: S.t, cr: S.cr });
}

/* =========================================================================
 * 每帧推进
 * ========================================================================= */
function finishDelivery(S) {
  if (!S.running || S.delivered || !Number.isFinite(S.deliveryStartedAt)) return;
  const dueAt = S.deliveryStartedAt + DELIVERY_DURATION;
  /* 0.2 秒模拟步长反复相加会在边界处产生微小舍入误差。 */
  if (S.t < dueAt - 1e-7) return;
  S.delivered = true;
  S.deliveryAt = dueAt;
  const pressure = bp(S);
  const saturation = pulseOximetry(S);
  const maternal = `胎盘已娩出，母体进入产后观察。血压 ${pressure.sys}/${pressure.dia} mmHg，SpO₂ ${saturation == null ? '无信号' : saturation + '%'}`;
  const newborn = '已交接新生儿科观察，后续结局待随访';
  S.deliveryRecord = { maternal, newborn };
  S.log.push([fmt(dueAt), maternal + '。新生儿' + newborn, 'good', dueAt, null, true]);
}

function lactateRates(S) {
  const oxygenDebt = clamp(1 - S.do2 / Math.max(120, S.do2Crit), 0, 1.8);
  const production = 0.015 + (S.lactProd ?? 0.015) + 0.30 * oxygenDebt
                   + 0.10 * (S.infection || 0) + 0.30 * (S.seizure || 0);
  const liverFunction = 1 - clamp(S.hepatotox || 0, 0, 1);
  // 保留肝外清除，肝清除随当前肝功能和氧输送恢复。
  const hepaticFraction = 0.75 * liverFunction * (1 - 0.5 * oxygenDebt);
  const hepaticClearanceRate = 0.04 * hepaticFraction;
  const clearanceRate = 0.04 * (0.25 + hepaticFraction);
  return { production, hepaticClearanceRate, clearanceRate };
}

function lactateReadings(S) {
  const { production, hepaticClearanceRate, clearanceRate } = lactateRates(S);
  return {
    production,
    hepaticClearanceRate,
    clearanceRate,
    hepaticClearance: hepaticClearanceRate * S.lac,
    totalClearance: clearanceRate * S.lac,
    raw: S.lac,
    displayed: snapshot(S).lac,
  };
}

function metabolicAcidemia(S) {
  return Math.max(0, 7.10 - S.ph) * clamp((18 - S.hco3) / 6, 0, 1);
}

function injuryEffect(load) {
  return clamp((load - 0.25) / 0.75, 0, 1);
}

function heatInjuryEffect(S) {
  return injuryEffect(S.metabolicInjury.hyperthermia) * (0.40 + 0.60 * clamp((S.temp - 39.5) / 1.5, 0, 1));
}

function metabolicInjuryEffects(S) {
  const { acid, hypogly } = S.metabolicInjury;
  return {
    acid: injuryEffect(acid) * (0.30 + 0.70 * clamp(metabolicAcidemia(S) / 0.18, 0, 1)),
    hypogly: injuryEffect(hypogly) * (0.20 + 0.80 * clamp((2.7 - S.glu) / 1.35, 0, 1)),
    heat: heatInjuryEffect(S),
  };
}

function advanceMetabolicInjury(S, dtMin) {
  const injury = S.metabolicInjury;
  // 储备先吸收短时异常。纠因后可恢复的损伤逐步消退，各通路独立推进。
  const advanceLoad = (load, rate, recoveryMinutes) => rate > 0
    ? Math.min(1, load + rate * dtMin)
    : load * Math.exp(-dtMin / recoveryMinutes);
  injury.acid = advanceLoad(injury.acid, 0.28 * metabolicAcidemia(S), 45);
  injury.hypogly = advanceLoad(injury.hypogly, 0.020 * Math.max(0, 2.7 - S.glu), 30);
  injury.hyperthermia = advanceLoad(injury.hyperthermia, 0.048 * Math.max(0, S.temp - 40.2), 65);
}

const PLEURAL_COLLAPSE_LOAD = 0.45;
const REEXPANSION_COLLAPSE_SECONDS = 90 * 60;
const REEXPANSION_PRESSURE_DROP = 0.35;
const REEXPANSION_RECOVERY_MINUTES = 30;

function relievePleuralPressure(S, remainingPressure) {
  const pressureDrop = S.tensionPTX - remainingPressure;
  const collapseSeconds = S.t - (S.pleuralCollapseSince ?? S.t);
  S.tensionPTX = remainingPressure;
  if (remainingPressure <= PLEURAL_COLLAPSE_LOAD) S.pleuralCollapseSince = null;
  if (collapseSeconds > REEXPANSION_COLLAPSE_SECONDS && pressureDrop > REEXPANSION_PRESSURE_DROP) {
    S.reExpand = 1;
    S.log.push(['体征', '肺长时间受压后已复张，需观察复张性肺水肿', 'warn']);
  }
}

function advanceReexpansionEdema(S, dtMin) {
  if (!(S.reExpand > 0)) return 0;
  const recovered = S.reExpand * -Math.expm1(-dtMin / REEXPANSION_RECOVERY_MINUTES);
  const remaining = S.reExpand - recovered;
  S.reExpand = remaining < 0.01 ? 0 : remaining;
  return 0.060 * REEXPANSION_RECOVERY_MINUTES * recovered;
}

function tick(S, dtSec) {
  if (!S.running || !Number.isFinite(dtSec) || dtSec <= 0) return S;
  const endsAt = S.vascularAccess?.attempt?.endsAt;
  if (!Number.isFinite(endsAt) || endsAt > S.t + dtSec + 1e-7) return advanceAcrossTpeEnd(S, dtSec);
  const beforeAccess = clamp(endsAt - S.t, 0, dtSec);
  if (beforeAccess > 1e-7) advanceAcrossTpeEnd(S, beforeAccess);
  if (S.running) completeAccess(S, Math.max(S.t, endsAt));
  const remaining = dtSec - beforeAccess;
  return remaining > 1e-7 ? advanceAcrossTpeEnd(S, remaining) : S;
}

function advanceAcrossTpeEnd(S, dtSec) {
  const remaining = ADVANCED.tpeRemainingSeconds(S);
  if (remaining >= dtSec) return advancePhysiology(S, dtSec);
  if (remaining > 0) advancePhysiology(S, remaining);
  return advancePhysiology(S, dtSec - remaining);
}

function advanceTpeSupport(previous, halfLife, fullCourse, delivered, seconds) {
  const rate = Math.LN2 / halfLife;
  const retained = previous * Math.exp(-rate * seconds);
  if (delivered === 0) return retained;
  // Integrate the steady input during exchange and decay across the entire step.
  const input = fullCourse * -Math.expm1(-rate * delivered) * Math.exp(-rate * (seconds - delivered))
    / (rate * ADVANCED.DEVICES.tpe.durationSeconds);
  return retained + input;
}

function advancePhysiology(S, dtSec) {
  if (!S.running) return S;
  const compressionSeconds = S.cprUntil - S.t;
  if (compressionSeconds > 0 && compressionSeconds < dtSec - 1e-7) {
    advancePhysiology(S, compressionSeconds);
    return advancePhysiology(S, dtSec - compressionSeconds);
  }
  const temperatureDevice = ADVANCED.temperatureDevice(S);
  if (temperatureDevice === 'aorticBypass' && S.aorticSurgeryCompletedAt != null &&
      S.advancedCare.aorticBypass.phase !== 'rewarming') ADVANCED.action(S, 'aorticBypass', false, fmt);
  if (S.circulationStableSince != null && !circulationStable(S, bp(S))) S.circulationStableSince = null;
  const dtMin = dtSec / 60;
  advanceCompressions(S, dtSec);
  const rhythmAtStepStart = S.rhythm;
  const nonShockableArrest = rhythmAtStepStart === 'asystole' || rhythmAtStepStart === 'pea';
  if (isArrest(S)) applyArrestPhysiology(S);
  const pleuralLoad = clamp(S.tensionPTX || 0, 0, 1);
  S.pleuralCollapseSince = pleuralLoad > PLEURAL_COLLAPSE_LOAD ? S.pleuralCollapseSince ?? S.t : null;
  const thyroidDepression = clamp(S.myxedemaSeverity || 0, 0, 1);
  const metabolic = metabolicInjuryEffects(S);
  const previousTime = S.t;
  S.t += dtSec;
  const afe = hasAmnioticFluidEmbolism(S);
  if (afe) advanceAfePulmonaryLoad(S);
  const tpeSeconds = ADVANCED.advanceTpe(S, dtSec);
  // Donor factors affect observed clotting while present, separately from endogenous synthesis.
  if (S.plasmaFactorSupport > 0 || tpeSeconds > 0) {
    S.plasmaFactorSupport = Math.min(1, advanceTpeSupport(S.plasmaFactorSupport || 0, 4 * 3600, 0.72, tpeSeconds, dtSec));
  }
  if (S.tpeBurdenRelief > 0 || tpeSeconds > 0) {
    S.tpeBurdenRelief = advanceTpeSupport(S.tpeBurdenRelief || 0, 2 * 3600, 0.80, tpeSeconds, dtSec);
  }
  if (tpeSeconds > 0) {
    // Compressed simulation of citrate-related ionized calcium loss.
    applyDelta(S, 'ca', -0.20 * tpeSeconds / ADVANCED.DEVICES.tpe.durationSeconds);
  }
  const tpeBurdenRelief = S.tpeBurdenRelief || 0;
  // 同一段合用只提示一次；任一药结束后允许下次合用重新提示。
  for (const pair of Object.keys(S._ix || {})) {
    if (!pair.split('|').every(name => hasInteractionExposure(S, name))) delete S._ix[pair];
  }
  ADVANCED.advance(S, dtSec);
  DIAGNOSTICS.advanceTroponin(S, dtMin);

  const env = S.env || {};
  const tox = S.tox || {};
  const coolingDepth = temperatureDevice ? clamp(36.5 - S.temp, 0, 4.5) : clamp(35 - S.temp, 0, 7);
  const shivering = env.cold && !temperatureDevice && !env.warming && S.gcs >= 13
    ? clamp(36.5 - S.temp, 0, 1) * clamp((S.temp - 32) / 2, 0, 1) : 0;
  const metabolicRate = 1 - 0.055 * coolingDepth + 0.20 * shivering;

  /* ---------- 0. 体质 / 中毒（沿用旧钩子，只作为驱动） ---------- */
  /* 病例原有的苯二氮卓负荷沿用 60 min 衰减时间常数，病房给药由下方 PK 单独推进。 */
  if (tox.benzo > 0) tox.benzo *= Math.exp(-dtMin / 60);
  advanceGastricIngestions(S, previousTime, dtSec);
  const benzoAvailable = 1 - flumazenilBlock(S);
  const benzoF = Math.min(1, (tox.benzo || 0) / 12) * benzoAvailable;
  const opF = Math.min(1, (tox.op || 0) / 5);
  if (root.TRAITS) root.TRAITS.tick(S, dtMin);
  const tm = root.TRAITS ? root.TRAITS.modifiers(S) : { svr: 0, rr: 0, spo2: 0, hr: 0 };
  const toxHr = -(benzoF * 10) - (opF * 22) + (tm.hr || 0);
  const toxRr = -(benzoF * 7) + (opF * 4);
  const toxGcs = -(benzoF * 9) - (opF * 5);
  const envHr = (env.heat ? 6 : 0) + (env.cold ? 7 : 0) + (env.exercise ? 20 : 0) - (env.sleep ? 8 : 0);
  const envRr = (env.exercise ? 7 : 0) + (env.heat ? 3 : 0) + (tm.rr || 0);
  const envTemp = (env.heat ? 1.3 : 0) - (env.cold ? 1.0 : 0) + (env.exercise ? 0.4 : 0) + 0.3 * shivering;
  const opioidIdle = (S.t - (S.lastOpioidAt ?? -1e9)) / 60;
  S.withdraw = (S.addict || 0) > 0.55 && opioidIdle > 120
    ? clamp(((S.addict || 0) - 0.55) * 40, 0, 1) : 0;
  const wdHr = S.withdraw * 18, wdGcs = -S.withdraw * 2;

  /* ---------- 1. 药代动力学 ----------
   * 体征类效应（hr/svr/sv/rr/temp/gcs）用"瞬时浓度"求和；
   * 替代 v0.1 的「累计积分 + 每 45 min 指数衰减」——旧写法在重复给药时
   * 会一路叠加到封顶（例如每 15 min 追加多巴酚丁胺 → HR +60，肺水肿永远压不下来）。 */
  const drugMod = makeMod();
  let feverReduction = 0;
  let clopidogrelDelta = 0;
  let opioidTone = 0;
  let arrestEpinephrine = 0;
  const opioidAntagonized = S.t < (S.naloxoneUntil || -1);
  const concOf = {};   /* 药名 → 当前有效浓度，供相互作用按 PK 时程缩放 */
  const adverseExposures = new Map();
  S.thyroidReplacement = 0;
  S.thyroidTherapyActivity = {};
  for (const [id, pump] of Object.entries(S.pumps || {})) {
    const sub = root.SUBSTANCES?.byId(id);
    const route = sub?.routes?.find(rt => rt.pumpHalfLife);
    if (!route) continue;
    if (pump.rate > 0 && dtSec > 0) {
      const cost = drugPrice(sub, pump.rate, S.patient) * dtSec / 3600;
      chargeSubstance(S, sub, cost);
      if (pump.delivery) {
        const dose = (route.unit || sub.unit) === WEIGHT_BASED_PUMP_UNIT
          ? pump.rate * dosingWeight(S.patient) * dtSec / 60000
          : pump.rate * dtSec / 3600;
        const segment = S.given[pump.givenIndex];
        pump.delivery.seconds += dtSec;
        pump.delivery.dose += dose;
        pump.delivery.cost += cost;
        segment.pumpSeconds += dtSec;
        segment.pumpDose += dose;
        segment.cost += cost;
      }
    }
    const activity = pumpActivity(pump, route, S.t);
    const effectScale = pumpEffectScale(activity);
    for (const key of MOD_KEYS) drugMod[key] += (sub.eff[key] || 0) * effectScale;
    concOf[sub.n] = activity;
    recordAdverseExposure(adverseExposures, sub, activity);
  }
  S.pk = S.pk || [];
  for (let i = S.pk.length - 1; i >= 0; i--) {
    const p = S.pk[i];
    const el = (S.t - p.t) / 60;                    // 给药后分钟数
    const hl = Math.max(1, p.dur / 4.5);            // 疗程 ≈ 4.5 个半衰期
    const ke = Math.LN2 / hl;
    const lag = Math.max(0, p.onset || 0) * 0.35;   // 起效延迟
    const sub = root.SUBSTANCES?.byId(p.id);
    const temporaryCoagulation = p.id === 'heparin' || p.id === 'alteplase' || p.id === 'protamine';
    const infusion = p.infusionMinutes;
    if (infusion) {
      const previousElapsed = (previousTime - p.t) / 60;
      const finishedAt = p.t + infusion * 60;
      if (p.stoppedAt == null && previousTime < finishedAt && S.t >= finishedAt) {
        S.log.push([fmt(finishedAt), `${p.n} ${p.route || '泵入'}完成（${infusionDetails(p.dose, p.unit, infusion)}）`, 'good', finishedAt, null, true]);
      }
      const deliveredMinutes = infusionDeliveredMinutes(p);
      const delivered = (clamp(el, 0, deliveredMinutes) - clamp(previousElapsed, 0, deliveredMinutes)) / infusion;
      if (p.doseEffectsOnDelivery || p.legacyInfusion) {
        if (sub && delivered > 0 && previousElapsed <= 0) root.TRAITS?.onDrug(S, sub, p.dose);
        applyInfusedDose(S, p, delivered);
      }
      if (p.legacyInfusion && p.id !== 'insulin') {
        if (el >= deliveredMinutes) S.pk.splice(i, 1);
        continue;
      }
      const age = el - lag;
      const previousAge = previousElapsed - lag;
      const active = infusionActivity(age, infusion, ke, deliveredMinutes);
      const supplied = (clamp(age, 0, deliveredMinutes) - clamp(previousAge, 0, deliveredMinutes)) / infusion;
      const released = Math.max(0, supplied - active + infusionActivity(previousAge, infusion, ke, deliveredMinutes));
      const effectScale = pumpEffectScale(p.scale * active);
      for (const key in p.eff) {
        if (key === 'coag' && temporaryCoagulation) continue;
        if (key === 'icp' && !p.doseEffectsOnDelivery) continue;
        if (MOD_KEYS.includes(key)) {
          const effect = p.eff[key] * effectScale;
          if (key === 'temp' && effect < 0 && ['NSAID', '解热镇痛', '糖皮质激素'].includes(sub?.cls)) feverReduction -= effect;
          else drugMod[key] += effect;
        } else {
          // 止惊效应随已送达剂量累积，避免把完整负荷量算成瞬时静推。
          const continuousEffect = key === 'seizure' || (p.doseEffectsOnDelivery && key === 'infection') ||
            root.SUBSTANCES?.isRescueInfusionEffect?.(key);
          const fraction = p.doseEffectsOnDelivery && DELIVERY_EFFECTS.has(key) ? delivered : continuousEffect ? supplied : released;
          const delta = p.eff[key] * p.scale * fraction;
          if (key === 'coag' && (p.id === 'ffp' || p.id === 'c_plasma')) {
            S.plasmaFactorSupport = Math.min(1, (S.plasmaFactorSupport || 0) + delta);
          } else applyDelta(S, key, delta);
        }
      }
      concOf[p.n] = (concOf[p.n] || 0) + p.scale * active;
      recordAdverseExposure(adverseExposures, sub, p.scale * active);
      if (el > deliveredMinutes + p.dur * 1.8) S.pk.splice(i, 1);
      continue;
    }
    if (el > p.dur * 1.8) { S.pk.splice(i, 1); continue; }
    if (el < lag) continue;
    const c = Math.exp(-ke * (el - lag));           // 归一化浓度
    const rate = ke * c;                            // ∫rate dt = 1 → 总量守恒
    /* 「体征类」效应用平台型时程：输注期间维持（泵入/持续静滴），停药后按半衰期消退。
       替代原来"一给就指数衰减、10 分钟后效应基本消失"的写法——
       那是去甲肾上腺素 32 μg/min 只升 4 mmHg 的原因。 */
    // 纳洛酮通过专用拮抗状态起效；旧存档中的通用兴奋效应也不再叠加。
    if (p.id === 'naloxone' || (sub?.cls === '阿片' && opioidAntagonized)) continue;
    const cMod = BENZODIAZEPINES.has(p.id) ? bolusActivity(p, S.t) * benzoAvailable : bolusEffectModifier(p, el, lag, ke);
    concOf[p.n] = (concOf[p.n] || 0) + p.scale * cMod;
    if (THYROID_THERAPY.has(p.id)) {
      const activity = (S.thyroidTherapyActivity[p.id] || 0) + p.scale * cMod;
      S.thyroidTherapyActivity[p.id] = clamp(activity, 0, 1);
    }
    if (p.id === 'levothyroxine') S.thyroidReplacement = Math.max(S.thyroidReplacement, p.scale * cMod);
    if (nonShockableArrest && p.id === 'epi' && p.route === '静推' && el <= p.dur) {
      arrestEpinephrine = Math.max(arrestEpinephrine, clamp(p.scale, 0, 1) * cMod);
    }
    /* 阿片类：记录当前最大的效应浓度（用于呼吸抑制深度） */
    if (sub?.cls === '阿片') {
      opioidTone = Math.max(opioidTone, p.scale * c);
    }
    recordAdverseExposure(adverseExposures, sub, p.scale * cMod);
    for (const key in p.eff) {
      if (key === 'coag' && temporaryCoagulation) continue;
      // 旧档中的利尿剂按实际尿量扣容量，甘露醇静滴的即时降颅压效应已经结算。
      if ((key === 'vol' && DIURETICS_WITH_LEGACY_VOLUME_EFFECT.has(p.id)) || (key === 'icp' && p.id === 'mannitol')) continue;
      if (MOD_KEYS.includes(key)) {
        /* Emax 饱和：E = Emax·D/(EC50+D)，取 EC50=3 使 D=1 时等于原有效应。
           替代线性放大——原来给 10 倍剂量就是 10 倍效应，10 mg 吗啡能把人打死。 */
        const sat = p.scale * 4 / (3 + p.scale);
        let effect = p.eff[key] * sat * cMod;
        if (p.id === 'ketamine' && (key === 'hr' || key === 'svr')) {
          // 循环代偿耗竭时交感效应减弱，失去对血压的支撑。
          effect *= 1.5 * (S.compReserve ?? 1) - 0.5;
        }
        if (key === 'temp' && effect < 0 && ['NSAID', '解热镇痛', '糖皮质激素'].includes(sub?.cls)) {
          feverReduction -= effect;
        } else {
          drugMod[key] = (drugMod[key] || 0) + effect;
        }
      } else if (key === 'na') {
        /* 钠在 ECF 内 15–20 min 就完成分布：用更快的速率投递，
           否则 3% 高渗盐水要 2 小时才把血钠抬起来（与临床不符） */
        const keNa = Math.LN2 / 4;
        const rNa = keNa * Math.exp(-keNa * Math.max(0, el - lag));
        applyDelta(S, 'na', p.eff[key] * p.scale * rNa * dtMin);
      } else if (key === 'estrogen' || key === 'testosterone') {
        /* 外源激素：按平台浓度在 30 分钟内累积到设定强度，之后维持（不是一次性注入） */
        applyDelta(S, key, p.eff[key] * p.scale * cMod * dtMin / 30);
      } else {
        const delta = p.eff[key] * p.scale * rate * dtMin;
        if (key === 'coag' && p.id === 'clopidogrel') clopidogrelDelta += delta;
        else applyDelta(S, key, delta);
      }
    }
  }
  // 奥美拉唑影响本步新活化的氯吡格雷，按两药实际暴露结算。
  if (clopidogrelDelta) {
    const activation = (S.clopidogrelResist ? 0.5 : 1) * (1 - 0.5 * clamp(concOf['奥美拉唑'] || 0, 0, 1));
    applyDelta(S, 'coag', clopidogrelDelta * activation);
  }
  // 静滴首剂可触发室颤，后续生命体征按给药后的节律计算。
  const inArrest = isArrest(S);
  if (S.tca > 0 && !S.tags.includes('tca')) S.tca *= Math.exp(-dtMin / 30);
  applyAdverseEffects(S, adverseExposures, drugMod, dtMin);
  /* 药物相互作用：体征随当前重叠浓度变化，其他效应按每段重叠暴露累计并封顶。 */
  try {
    if (root.SUBSTANCES) {
      const TBL = root.SUBSTANCES.INTERACTIONS || [];
      for (const it of TBL) {
        if (isHeparinAspirinInteraction(it)) continue;
        const key = it.a + '|' + it.b;
        const overlap = Math.min(1, concOf[it.a] || 0, concOf[it.b] || 0);
        if (overlap <= INTERACTION_MIN_ACTIVITY || !meetsInteractionConditions(S, it)) {
          if (S._ixAcc) delete S._ixAcc[key];
          continue;
        }
        const previous = S._ixAcc?.[key] || 0;
        const total = Math.min(1, previous + overlap * dtMin / 30);
        for (const [effect, amount] of Object.entries(it.eff)) {
          if (MOD_KEYS.includes(effect)) drugMod[effect] += amount * overlap;
          else {
            (S._ixAcc ||= {})[key] = total;
            applyDelta(S, effect, amount * (total - previous));
          }
        }
      }
    }
  } catch (err) {}

  for (const k of MOD_KEYS) S.mod[k] = (S.modBase[k] || 0) + (drugMod[k] || 0);

  /* 阿片呼吸抑制深度（0–1）：拮抗后迅速逆转，纳洛酮作用消退后重新出现
     —— 替代原来 "把 mod.rr / mod.gcs 直接钳到 -19 / -6" 的写法
     （那会让化学感受器照样把病人拉回来，而真实阿片中毒是"对 CO₂ 不再反应"） */
  if (S.opioidTox) {
    const sinceExposure = Math.max(0, S.t - (S.lastOpioidAt >= 0 ? S.lastOpioidAt : 0));
    const target = opioidAntagonized ? 0 : Math.exp(-Math.LN2 * sinceExposure / (45 * 60));
    S.opioidDepress = lerp(S.opioidDepress == null ? 1 : S.opioidDepress, target, clamp(0.30 * dtMin, 0, 1));
  }
  S._opioidTone = opioidTone;

  /* 效应室（旧版内部通道）指数衰减 */
  const effectDecay = Math.exp(-dtMin / EFFECT_DECAY_MINUTES);
  for (const k of Object.keys(S.eff)) {
    S.eff[k] *= effectDecay;
    if (S.eff[k] < 0.001) S.eff[k] = 0;
  }
  const insulinEffect = insulinActivity(S);
  S.insulinLoad = (S.insulinLoad || 0) * Math.exp(-dtMin / 25);
  // 用模拟时间常数衰减利尿效应，缓慢释放的口服利尿剂也能逐步起效。
  S.diuresis = (S.diuresis || 0) * Math.exp(-dtMin / DIURESIS_DECAY_MINUTES);

  /* ---------- 2. 体液分布：血浆 / 组织间液 / 肺水 ---------- */
  /* 组织间液经淋巴回流清除（替代原来"容量只有血管一个房室"的设定） */
  const lymph = 0.015 * Math.max(0, S.interstitium - 11) * dtMin;
  S.interstitium = clamp(S.interstitium - lymph, 8.5, 24);
  /* 低容量时毛细血管再充盈：把组织间液吸回血管（补液后 Hb 被稀释的机制） */
  if (S.vol < 4.2 && S.interstitium > 11.05) {
    const refill = Math.min(0.030 * (S.interstitium - 11), 0.02) * dtMin;
    S.interstitium -= refill; S.vol += refill;
  } else if (afe && S.afeBloodLoss > 0.2 && S.vol < 4.2 && S.interstitium > 10.4) {
    // Low capillary pressure mobilizes interstitial water after acute obstetric blood loss.
    const refill = Math.min(0.020 * (4.2 - S.vol) * dtMin, S.interstitium - 10.4);
    S.interstitium -= refill; S.vol += refill;
  }
  /* 尿量带走血管内水 */
  /* 利尿：60% 来自组织间液、40% 来自血浆——这是肺水肿"脱水救命但不塌血压"的机制 */
  /* 动脉性出血受血压调制：MAP 越高出得越快（这是"允许性低血压"的生理依据） */
  const pressF = 1 + (S.bleedPressDep || 0) * clamp(((S.map ?? 80) - 70) / 60, -0.45, 0.9);
  const uoVol = S.uo * dtMin / 1000;
  S.vol = clamp(S.vol - uoVol * 0.40, 1.5, 7.8);
  S.interstitium = clamp((S.interstitium || 11) - uoVol * 0.60, 8.5, 24);
  /* 维持水摄入：不喝水的人 7 h 也会浓缩；补上后 Hb/血钾不再漂 */
  const maintenanceReference = S.cas?.exploration === true ? 4.75 : 5.4;
  const maintenanceIntake = 0.0017 * clamp((maintenanceReference - S.vol) / 0.9, 0, 1);
  S.vol = clamp(S.vol + maintenanceIntake * dtMin, 1.5, 7.8);

  // 快进跨过常规透析结束时，只结算仍接通回路的时间。
  const dialysisMinutes = clamp(((S.dialysisUntil ?? previousTime) - previousTime) / 60, 0, dtMin);
  const crrtActive = ADVANCED.active(S, 'crrt') && !S.advancedCare.crrt.trial;
  const crrtMinutes = crrtActive ? dtMin : 0;
  const dialysisClearance = -Math.expm1(-Math.LN2 * (dialysisMinutes / 90 + crrtMinutes / 150));
  if (dialysisClearance > 0) {
    // 容量过多时进行等渗超滤，低容量或低血压时暂停净脱水。
    const congestion = Math.max((S.interstitium - 11) / 2, (S.lungWater - 0.25) / 0.4, (S.vol - 4.9) / 0.7);
    const volumeReserve = clamp((S.vol - 4.2) / 0.5, 0, 1);
    const pressureReserve = clamp(((S.map ?? 80) - 60) / 15, 0, 1);
    const requestedRemoval = (0.010 * dialysisMinutes + 0.0025 * crrtMinutes)
      * clamp(congestion, 0, 1) * volumeReserve * pressureReserve;
    const removable = Math.min(Math.max(0, S.vol - 4.2) / 0.60, Math.max(0, S.freeWater + 3) / 0.85);
    applyDelta(S, 'vol', -Math.min(requestedRemoval, removable));
  }

  /* ---------- 3. 血压（先用上一拍的状态，供灌注判定） ---------- */
  /* 心包填塞 / 张力性气胸都会抬高中心静脉压——这是「颈静脉怒张」的量化来源 */
  S.cvp = (S.cvp0 == null ? 4 : S.cvp0) + 10 * (S.tamponade || 0) + 4 * (S.tensionPTX || 0)
    + (CORONARY_EMERGENCIES?.rightAtrialPressureOffset(S) ?? 0) + 4 * (S.afePulmonaryLoad || 0);
  const mapNow = computeMap(S);
  S.map = Math.round(mapNow);

  /* ---------- 4. 肾脏：GFR、尿量、肌酐一阶滞后 ---------- */
  const renalPerf = clamp(mapNow / 85, 0.12, 1.25);
  const hypovol = clamp((S.vol - 1.6) / 2.9, 0.15, 1.15);
  if (S.tags.includes('aki') && S.renalFactor < 0.68 && !inArrest && mapNow >= 65 && S.vol >= 3.8 &&
      S.k <= DISCHARGE_K_MAX && S.hco3 >= 18 && (!S.tags.includes('bph') || S.urineDrained)) {
    // 灌注与代谢稳定后，急性损伤逐步恢复，保留病例的慢性肾病背景。
    S.renalFactor += (0.68 - S.renalFactor) * -Math.expm1(-dtMin / 75);
  }
  const gfrNow = clamp(110 * renalPerf * hypovol * clamp(S.renalFactor, 0.05, 1.5)
                       * (1 - 0.55 * (S.hepatotox || 0)) * (1 - 0.50 * metabolic.heat), 2, 135);
  S.gfr = gfrNow;
  /* 肌酐：生成恒定 − 清除 ∝ GFR，一阶滞后（替代原来"模块直接写 cr"） */
  S.cr = clamp(S.cr + (S.crProd - 0.0128 * (gfrNow / 110) * S.cr) * dtMin, 25, 1400);
  S.bun = clamp(S.bun + (S.cr * 0.045 + 1.2 - S.bun) * 0.004 * dtMin, 1.5, 160);
  const drugDiuresis = drugInducedDiuresis(S);
  S.uo = urineOutput(S, renalPerf, true, drugDiuresis);
  const drugUrine = drugDiuresis > 0 ? S.uo - urineOutput(S, renalPerf, true, 0) : 0;

  // 肺水由静水压和复张后的通透性共同增加，药物清除量取实际增加的尿量。
  S.pcwp = computePcwp(S);
  const filtrationPressure = S.pcwp - 13 + Math.max(0, (S.interstitium - 11) * 3);
  const lungWaterChange = (0.0018 * filtrationPressure - 0.012 - 0.014 * drugUrine) * dtMin;
  S.lungWater = clamp(S.lungWater + lungWaterChange + advanceReexpansionEdema(S, dtMin), 0.05, 1.5);
  if (dialysisClearance > 0) {
    // 体外清除作用于血中溶质，自身清除和产尿仍按肾灌注与损伤状态计算。
    S.cr -= Math.max(0, S.cr - 75) * dialysisClearance;
    S.bun -= Math.max(0, S.bun - 4.5) * dialysisClearance;
    applyDelta(S, 'cl', (103 - S.cl) * dialysisClearance);
    applyDelta(S, 'ca', (1.2 - S.ca) * dialysisClearance);
    if (S.dabigatranLoad > 0) {
      // 仅清除血中达比加群。CRRT 的额外清除慢于普通血透，药物本身的消退由病例推进。
      // https://pubmed.ncbi.nlm.nih.gov/23389759/ https://pubmed.ncbi.nlm.nih.gov/25661675/
      const cleared = S.dabigatranLoad * -Math.expm1(-Math.LN2 * (dialysisMinutes / 240 + crrtMinutes / 3600));
      S.dabigatranLoad -= cleared;
      S.coag = Math.min(2, S.coag + 0.63 * cleared);
    }
  }
  if (dialysisMinutes > 0 && S.t >= S.dialysisUntil) {
    S.log.push([fmt(S.dialysisUntil), '血液透析已结束，需复查电解质、酸碱及肾功能，观察血钾反跳', 'info', S.dialysisUntil, null, true]);
  }

  /* ---------- 5. 钠与水：渗透压由 Na 质量 / ECF 水决定 ---------- */
  const sodiumVolume = Math.max(6, S.ecfVd + S.freeWater);
  if (dialysisClearance > 0) {
    // 模拟调钠后的透析液，将回路对血钠的贡献限制在 24 h 内 6 mmol/L。
    const sodiumGradient = 140 - (S.naMass || 1680) / sodiumVolume;
    const sodiumLimit = 6 * (dialysisMinutes + crrtMinutes) / (24 * 60);
    applyDelta(S, 'na', clamp(sodiumGradient * dialysisClearance, -sodiumLimit, sodiumLimit));
  }
  S.na = clamp((S.naMass || 1680) / sodiumVolume, 100, 185);
  const naPrev = S._naPrev == null ? S.na : S._naPrev;
  S._naPrev = S.na;
  const dNa = (S.na - naPrev) / dtMin;                     // mmol/L/min
  S.naRate = lerp(S.naRate || 0, dNa, clamp(0.4 * dtMin, 0, 1));
  /* 自由水：模块给的水负荷 − 肾脏排水（SIADH 时 waterClear 被下调） */
  const extraWater = Math.max(0, S.freeWater);
  const clearedFraction = -Math.expm1(-0.0025 * (S.waterClear ?? 1) * dtMin);
  // 同一稀释容积可同时含清水和晶体液，仅超出入院基线的钠可随扩容量排出。
  const baselineMass = (S.na0 ?? 140) * S.ecfVd;
  const salineVolume = clamp((S.naMass - baselineMass) / S.na, 0, extraWater);
  const salineLoss = salineVolume * clearedFraction;
  // 高钠时保留纠正水缺失所需的水，超出的无电解质水才参与额外清除。
  const waterNeeded = Math.max(0, (S.naMass - salineVolume * S.na) / 140 - S.ecfVd);
  const waterLoss = Math.max(0, extraWater - salineVolume - waterNeeded) * clearedFraction;
  S.naMass = clamp(S.naMass - salineLoss * S.na, 600, 3200);
  S.freeWater = clamp(S.freeWater + (S.freeWaterRate || 0) * dtMin - salineLoss - waterLoss
      - S.uo * dtMin / 1000 * 0.35, -3, 14);
  /* 脑水肿：绝对低渗 + 血钠下降速率（dICP/dt ∝ -dNa/dt） + 严重高血压
     —— 替代原来模块里直接给 S.gcs 设上限的做法 */
  const icpDrive = 0.0018 * Math.max(0, 126 - S.na)         // 绝对低渗 → 水进入脑细胞
                 + 0.0060 * Math.max(0, -dNa * 60) * clamp((135 - S.na) / 8, 0, 1)   // 只有真正低钠时速率才致脑水肿
                 + 0.0040 * Math.max(0, mapNow - 140)       // 高血压脑病：阈值抬到 MAP 160
                 + 0.100 * (S.hematoma || 0)                 // 颅内血肿占位（硬膜外/下血肿）
                 - 0.030 * (S.icp || 0);                     // 脑脊液回吸收
  S.icp = clamp((S.icp || 0) + icpDrive * dtMin, 0, 2.2);
  /* 雌激素升高凝血因子（口服避孕药/激素替代的经典效应）：基线凝血倾向略高 */
  if ((S.estrogen || 0) > 0.5) S.coag = clamp((S.coag || 1) + 0.00004 * ((S.estrogen || 0) - 0.5) * dtMin, 0.15, 1.6);
  trackSodiumCorrection(S);


  /* ---------- 6. 钾 ---------- */
  const kClear = 0.062 * (gfrNow / 110);
  const dialClear = 0.20 * Math.max(0, S.k - 3.2) * (dialysisMinutes / dtMin);
  const crrtClear = crrtActive ? 0.14 * Math.max(0, S.k - 3.8) : 0;
  const insShift = (insulinEffect + S.insulinLoad * 0.4) * 0.080 * Math.max(0, S.k - 3.6);
  const acidShift = (S.ph < 7.30 ? (7.30 - S.ph) * 0.06 : -(S.ph - 7.30) * 0.04);
  const kExcrete = kClear * clamp((S.k - 3.7) / 1.3, 0, 2.2);   // 低钾时肾小管重吸收↑，排钾趋近 0
  const dk = (S.kProd - kExcrete - dialClear - crrtClear - insShift) / S.ecfVd
           + acidShift * 0.02;
  S.k = clamp(S.k + dk * dtMin, 1.2, 9.8);

  /* ---------- 7. 血糖 ---------- */
  const insEff = insulinEffect + (S.insulinLoad || 0) + (S.insulinBase || 0) * 0.30;
  /* 基础（胰岛素非依赖）摄取：脑组织每天约耗糖 120 g，折合约 0.10 mmol/min */
  const basalUptake = 0.10;
  const uptake = basalUptake + 0.0248 * S.glu * insEff * (1 + Math.max(0, S.glu - 10) * 0.085);
  const gprBase = S.glucoseIn || (S.tags.includes('dka') ? 0.32 : 0.14);
  /* 低血糖时升糖受"胰岛素过多"压制（替代原来模块里硬把 glu 封顶在 2.8） */
  const gpr = S.glu < 3.6
    ? 0.32 * clamp(0.30 + (1 - insEff) * 1.2, 0, 1.7)
    : gprBase;
  S.glu = clamp(S.glu + (gpr - uptake) / 10.8 * dtMin, 0.4, 45);

  /* ---------- 8. 气体交换：肺泡通气方程 + Hill + 分流 ---------- */
  /* 分流来源由各病理模块写入，引擎汇总并封顶 0.35（解剖+真性分流上限） */
  S.shuntSrc.edema = clamp((S.lungWater - 0.25) * 0.45, 0, 0.35);
  S.shuntSrc.ptx = 0.31 * pleuralLoad;   // 塌陷肺仍有部分血流通过
  let shuntSum = 0;
  for (const k in S.shuntSrc) shuntSum += S.shuntSrc[k];
  const oxygenationModifier = clamp(-((S.mod.spo2 || 0) + tm.spo2) * 0.018, -0.12, 0.25);
  S.shunt = clamp(shuntSum + oxygenationModifier, 0, 0.35);
  /* 根据当前各病理负荷估算死腔，肺水回落时有效肺泡通气随之恢复。 */
  const vdvtEff = effectiveDeadSpace(S);
  S.vco2 = (200 * (1 + 0.22 * (S.infection || 0)) + 9 * Math.max(0, S.temp - 37)) * metabolicRate;
  const airwayVolumeFactor = 1 - 0.38 * (S.airwayResistance || 0);
  let tidalVolume = S.vt;
  if (S.vent) {
    const settings = ventilatorSettings(S);
    syncVentilator(S, settings);
    /* 呼气按肺时间常数衰减。阻塞越重，呼气越慢，呼气时间不足时有效交换量减小。 */
    const expiratoryTimeConstant = 0.45 + 2.6 * (S.airwayResistance || 0) ** 2;
    tidalVolume = settings.deliveredTidalVolume * -Math.expm1(-settings.expiratoryTime / expiratoryTimeConstant);
  }
  const va = Math.max(0.35, tidalVolume * (1 - 0.40 * pleuralLoad) * (1 - vdvtEff) * S.rr / 1000);   // L/min
  /* PaCO₂ = 0.863 × VCO₂(mL/min) / VA(L/min) —— 肺泡通气方程 */
  const nativePaco2 = 0.863 * S.vco2 / va;
  const sweep = ADVANCED.hasEcmo(S) ? 10 * ecmoGasExchangeFraction(S) * Math.min(S.co / 3, 1) : 0;
  const co2Exchange = sweep * Math.max(0, nativePaco2 - 38) / (va + sweep);
  const paco2T = clamp(nativePaco2 - co2Exchange, 10, 135);
  S.paco2 = lerp(S.paco2, paco2T, clamp(0.5 * dtMin, 0, 1));
  if (!S.vent) updateOxygenSupply(S);
  /* 通气肺毛细血管先响应 FiO₂；与分流血按氧含量混合后，再求动脉 PaO₂ 和 SaO₂。 */
  const capillaryTarget = endCapillaryOxygenPressure(S, S.fio2 ?? 0.21, S.paco2, vdvtEff);
  S.endCapillaryPo2 = lerp(S.endCapillaryPo2, capillaryTarget, clamp(0.5 * dtMin, 0, 1));
  updateOxygenation(S);

  /* ---------- 9. 呼吸驱动 / 潮气量 ---------- */
  /* 气道阻力 + 胆碱能分泌物 + 肺水（僵硬肺）→ 呼吸做功
     —— 替代旧模块里直接给 rr 设"下限"的写法 */
  const workLoad = clamp((S.airwayResistance || 0) + 0.8 * (S.cholinergic || 0)
                         + 0.5 * Math.max(0, vdvtEff - 0.33)
                          + 0.6 * Math.max(0, S.lungWater - 0.30) + 0.55 * pleuralLoad
                          + 0.50 * (S.cprTrauma || 0), 0, 1.6);
  if (workLoad > 0.25) S.fatigue = clamp(S.fatigue + (0.005 + 0.020 * workLoad) * dtMin, 0, 1);
  else S.fatigue = Math.max(0, S.fatigue - 0.010 * dtMin);
  const fatigueF = 1 - 0.55 * S.fatigue;
  /* 阿片抑制的是"化学感受器对 CO₂/缺氧的反应"，不是简单平移 RR
     —— 替代原来 mod.rr = -19 的钳制 */
  /* 阿片让化学感受器不再对 CO₂ 反应：用真实血药浓度驱动（_opioidTone 之前空转）
     tone≈2（10 mg）→ depress 0.5 可救；tone≈4.35（30 mg）→ depress 1，呼吸停止 */
  const depress = clamp(Math.max(S.opioidTox ? (S.opioidDepress || 0) : 0, (S._opioidTone || 0) / 4), 0, 1);
  const thyroidDrive = 1 - 0.65 * thyroidDepression;
  const chemo = (clamp((7.40 - S.ph) * 55, 0, 18) + clamp((S.paco2 - 42) * 0.5, 0, 10))
              * (1 - 0.95 * depress) * thyroidDrive;
  const hypoxDrive = clamp((94 - S.spo2) * 0.55, 0, 12) * (1 - 0.80 * depress) * thyroidDrive;
  // 严重颅内压迫可抑制脑干呼吸驱动，机械通气仍可维持氧合。
  const brainstemDrive = 1 - 0.90 * clamp((S.icp - 0.95) / 0.70, 0, 1);
  const neuroglycopenicDrive = 1 - 0.96 * metabolic.hypogly;
  const rrT = clamp((12 - 8 * depress - 7 * thyroidDepression + (S.mod.rr || 0) + chemo + hypoxDrive + 30 * workLoad
                     + toxRr + envRr + (S.tags.includes('dka') ? 6 : 0)) * fatigueF * brainstemDrive * neuroglycopenicDrive, 3, 55);
  if (S.vent) {
    /* 机械通气消除呼吸肌疲劳。 */
    S.fatigue = 0;
  } else if (!inArrest) {
    S.rr = clamp(lerp(S.rr, rrT, clamp(0.35 * dtMin, 0, 1)), 3, 60);
  }
  /* 独立估算自主潮气量，供撤机评估及撤机后的自主呼吸使用。 */
  const spontaneousRate = S.vent ? rrT : S.rr;
  const vtT = clamp(450 * airwayVolumeFactor * (1 - 0.25 * S.fatigue)
                    * (1 - 0.45 * depress)
                    * clamp(1 - 0.012 * Math.max(0, spontaneousRate - 24), 0.6, 1), 150, 800);
  S.vt = lerp(S.vt, vtT, clamp(0.3 * dtMin, 0, 1));
  S.spontaneousRr = inArrest ? 0 : rrT;
  S.spontaneousCO2 = 0.863 * S.vco2 / Math.max(0.35, vtT * (1 - 0.40 * pleuralLoad) * (1 - vdvtEff) * S.spontaneousRr / 1000);
  S.respiratoryAssessmentAt = S.t;
  trackRoomAirObservation(S);
  /* 持续的大呼吸（Kussmaul / 代酸代偿）本身会消耗呼吸肌耐力
     —— 替代原来只有"气道阻力高才算做功"的写法 */
  if (!S.vent && S.rr > 32) S.fatigue = clamp(S.fatigue + (S.rr - 32) * 0.0008 * dtMin, 0, 1);

  /* ---------- 10. 心血管：Starling + 后负荷敏感（衰竭心肌） ---------- */
  /* 张力性气胸压迫腔静脉：每 1.0 的张力减少约 2.2 L 有效循环血量 */
  /* 心包填塞：心室舒张受限，同样表现为前负荷塌陷，但机制不同（心包内压） */
  /* 急性心梗：坏死心肌不收缩 → 有效收缩力下降 */
  const preload = cardiacPreload(S);
  S.cEff = effectiveContractility(S, metabolic);
  const cardiacRate = CARDIAC_EMERGENCIES?.rate(S);
  if (!inArrest && cardiacRate != null) S.hr = cardiacRate;
  const nativeSv = nativeStrokeVolume(S, preload);
  if (!inArrest) S.sv = nativeSv;

  /* 代偿储备：长期低灌注耗尽交感代偿（v0.2 已加，保留） */
  if (mapNow < 65) S.compReserve = Math.max(0, (S.compReserve == null ? 1 : S.compReserve) - 0.012 * dtMin);
  else if (mapNow > 74) S.compReserve = Math.min(1, (S.compReserve == null ? 1 : S.compReserve) + 0.012 * dtMin);
  const reserve = (S.compReserve == null ? 1 : S.compReserve);

  const hypovolemic = Math.max(0, (4.2 - S.vol) / 1.6);
  const symp = clamp((85 - mapNow) / 30 + hypovolemic * 0.8 + 0.15, 0, 2.2);
  const stress = S.procedureStress;
  const stimulus = stress ? stress.strength * clamp(1 - (S.t - stress.t) / 180, 0, 1) : 0;
  /* 高钾抑制心肌传导：K>5.5 起心率下降，K>7 可出现窦室传导甚至停搏（原来只有室颤一条路） */
  const kHr = S.k > 5.5 ? -clamp((S.k - 5.5) * 13, 0, 55) : 0;
  /* 高钾心电图：K>5.5 T 波高尖 → K>6.5 QRS 增宽 → K>7.5 正弦波 */
  S.qrsWide = Math.max(S.k > 6.2 ? clamp((S.k - 6.2) / 2.6, 0, 1) : 0, clamp(S.tca || 0, 0, 1));
  const hrTarget = clamp(78 + symp * 32 + 14 * stimulus + (S.hrDrive || 0) - 47 * (S.digoxinLoad || 0) + (S.mod.hr || 0) + toxHr + envHr + wdHr
                         - 55 * (S.cholinergic || 0) + clamp((S.temp - 37) * 8, 0, 26) + kHr - 32 * thyroidDepression
                          - 5 * coolingDepth - clamp(((S.icp || 0) - 0.60) * 70, 0, 40) + (S.flushHr || 0), 28, 200);
  if (!inArrest && cardiacRate == null) {
    const hrGo = S.paced ? Math.max(hrTarget, 62) : hrTarget;
    S.hr = lerp(S.hr, hrGo, clamp(0.55 * dtMin, 0, 1));
  }

  /* 压力反射：有饱和（最多 1.9 倍），不是可以无限拉回 85 的比例控制器 */
  const baro = Math.min(1.85, Math.pow(85 / Math.max(45, mapNow), 0.42));
  /* 升压药/扩血管药：药物的血管张力效应（S.mod.svr，单位≈SVR）做成乘法增益。
     替代原来 `+ S.eff.norepi * 8` 的加法路径——那条路径只被旧 DRUGS 表赋值，
     物质库给的去甲肾上腺素根本走不到，而且旧实现还有一个 ±10/±15 的上限，
     32 μg/min 与 8 μg/min 撞到同一个天花板，剂量-效应完全平掉。 */
  const vasoNet = (S.mod.svr || 0);
  const pressorGain = clamp(1 + (vasoNet - 0.55 * metabolic.acid * Math.max(0, vasoNet)) / 16, 0.30, 3.6);
  const toneTarget = clamp(17.5 * baro * (0.45 + 0.55 * reserve) * pressorGain + 1.5 * stimulus
      - (S.infection || 0) * 11.0
      - (S.hepatotox || 0) * 6.0 * (1 - tpeBurdenRelief)  // 肝衰竭所致的血管扩张
      - 6.0 * metabolic.heat
      - 4.0 * (S.afePulmonaryLoad || 0)
      + (S.svrDrive || 0)               // 病理模块的血管收缩驱动（替代旧的 svrFloor 直接钳制）
      + 6.0 * (S.cholinergic || 0)      // 胆碱能 → 血管扩张
      + clamp(((S.icp || 0) - 0.60) * 45, 0, 18)   // Cushing：颅压高 → 外周阻力升（封顶，避免 SVR 冲到 50+）
      - 1.6 * ((S.estrogen || 0) - 0.3)             // 雌激素 → NO 介导的血管舒张（SVR 略降）
      + 1.2 * ((S.testosterone || 0) - 0.4)         // 睾酮 → 肌肉量与血管张力略高
      + (tm.svr || 0), 4, 42);
  S.svr = lerp(S.svr, toneTarget, clamp(0.45 * dtMin, 0, 1));

  /* ---------- 11. 出血 / 红细胞质量 ---------- */
  advanceDic(S, dtMin);
  const focalBleed = S.bleedStopped ? 0 : (S.bleedRate || 0);
  const diffuseBleed = S.visibleDIC ? 0.007 * S.dicBurden : 0;
  const clotting = focalBleed || diffuseBleed || afe ? coagulation(S) * (1 - 0.045 * coolingDepth) : 1;
  const obstetricLoss = afe ? advanceAfeBleeding(S, dtMin, clotting) : 0;
  if (focalBleed || diffuseBleed || obstetricLoss) {
    /* 失血丢的是"全血"：红细胞质量与容量同比例下降 → Hb 不立刻掉，补液后才稀释
       （替代原来 S.hb -= bleedRate*22*dtMin 的即时贫血） */
    /* 出血受血压调制：MAP 越高出得越快 */
    // 抑酸只给上消化道出血有限的血凝块保护，保留内镜止血指征。
    const acidSuppression = clamp((concOf['泮托拉唑'] || 0) + (concOf['奥美拉唑'] || 0) + (S.eff.ppi || 0), 0, 1);
    const upperGiRate = Math.min(S.bleedingSites?.bleed || 0, S.bleedRate);
    const effectiveRate = focalBleed + diffuseBleed - 0.2 * Math.min(focalBleed, upperGiRate || 0) * acidSuppression;
    const lost = obstetricLoss + effectiveRate * pressF * dtMin / clamp(clotting, 0.15, 2.5);  // L
    const conc = S.rbcMass / Math.max(0.5, S.vol);        // g/L
    S.rbcMass = Math.max(20, S.rbcMass - lost * conc);
    S.vol = clamp(S.vol - lost, 1.5, 7.8);
    S.freeWater = clamp((S.freeWater || 0) - lost * 0.85, -3, 14);
    S.naMass = clamp((S.naMass || 0) - lost * 140 * 0.85, 600, 3200);
  }
  /* Hb 是导出量 */
  S.hb = clamp(S.rbcMass / Math.max(0.5, S.vol), 15, 210);

  /* ---------- 12. 阿片中毒：由 opioidDepress 驱动（见第 1 节的呼吸驱动），
     这里不再直接钳制 mod.rr / mod.gcs ---------- */

  /* —— 性别 / 年龄的内分泌背景 ——
     只做"有依据的方向"，幅度刻意保守：
       · 绝经前女性雌激素高 → 一氧化氮介导的血管舒张（SVR 略低）、凝血倾向略高
       · 男性睾酮维持肌肉量与血红蛋白（Hb 目标略高）
       · 年龄增长 → 免疫清除能力下降、肾功能与动脉顺应性变差
     这些值每拍按年龄/性别重算，不写进 init，避免被病例的 init 覆盖后失衡。 */
  {
    const pt = S.patient || {};
    const isF = pt.sex === '女';
    const age = pt.age != null ? pt.age : 50;
    const meno = isF && age >= 52;                       // 绝经
    /* 月经周期：育龄女性 28 天一周期（游戏时间推进），雌激素随相位起伏、排卵后基础体温升高 */
    let cycle = 0;
    S.cycleLuteal = 0;
    if (isF && age >= 12 && !meno) {
      S.cycleDay = ((S.cycleDay ?? 14) + dtMin / 1440) % 28;
      const d = S.cycleDay;
      cycle = d < 13 ? 0.15 : (d < 15 ? 0.35 : (d < 23 ? 0.10 : -0.05));   // 排卵前后一个小峰
      S.cycleLuteal = Number(d >= 15);
    }
    const baseE = isF ? (meno ? 0.15 + Math.max(0, (age - 75) * 0.002) : 0.55 - Math.max(0, age - 30) * 0.008)
                      : 0.12;
    /* 外源性激素（药物）：12 小时半衰期 */
    if (S.estrogenExo) S.estrogenExo *= Math.exp(-Math.LN2 / (12 * 60) * dtMin);
    if (S.testosteroneExo) S.testosteroneExo *= Math.exp(-Math.LN2 / (12 * 60) * dtMin);
    S.estrogen = clamp((isF ? baseE + cycle * 0.6 : baseE) + (S.estrogenExo || 0), 0, 1.8);
    const baseT = isF ? 0.10 : Math.max(0.25, 0.85 - Math.max(0, age - 40) * 0.010);
    S.testosterone = clamp(baseT + (S.testosteroneExo || 0), 0, 1.8);
    /* 免疫清除力：女性略强、高龄明显弱 */
    S.immunity = clamp(1 + (isF ? 0.06 : 0) - Math.max(0, age - 45) * 0.006, 0.55, 1.15);
    /* 更年期潮热：阵发性血管舒缩症状（~90 分钟一个周期），表现为短暂体温与心率上升 */
    if (isF && meno) {
      S.flush = 0.5 + 0.5 * Math.sin(S.t / 900 + (S._flushPhase || 0));
      /* 潮热是"阵发"的：用独立字段"设置"而不是累加，否则每拍叠加会让体温无限上升 */
      S.flushDrive = S.flush > 0.78 ? 0.055 : 0;
      S.flushHr = S.flush > 0.78 ? 3.5 : 0;
    } else { S.flush = 0; S.flushDrive = 0; S.flushHr = 0; }
  }

  /* ---------- 13. 感染 / 体温 ---------- */
  const exposure = S.infectionExposure || 0;
  if (exposure > 1e-5) {
    const absorbed = exposure * (1 - Math.exp(-dtMin / 75));
    S.infectionExposure -= absorbed;
    S.infection = clamp(S.infection + absorbed, 0, 1);
  }
  if (S.infection > 0) {
    const recovery = exposure > 1e-5 ? -S.infection / 140 : -0.004;
    const progression = S.infection > 0.2 ? 0.0030 * (2 - (S.immunity || 1)) : recovery;
    S.infection = clamp(S.infection + progression * dtMin, 0, 1);
  }
  if (S.tags.includes('sepsis')) {
    /* 肺实质影像的变化慢于感染和生命体征的变化。 */
    const infiltrate = pulmonaryInfiltrate(S);
    S.pulmonaryInfiltrate = lerp(infiltrate, S.infection, 1 - Math.exp(-dtMin / (7 * 1440)));
  }
  /* D-二聚体：凝血激活 / 感染 / 组织损伤（手术、止血后）都会升高 */
  {
    const target = 0.3
      + Math.max(0, (S.coag || 1) - 1.02) * 60
      + (S.infection || 0) * 3.5 + (S.dicBurden || 0) * 9
      + (S.bleedStopped ? 1.2 : 0)
      + (S.delivered ? 0.8 : 0)
      + (S.vent ? 0.5 : 0);
    S.ddimer = (S.ddimer == null ? 0.3 : S.ddimer) + (target - (S.ddimer == null ? 0.3 : S.ddimer)) * clamp(0.02 * dtMin, 0, 1);
    S.ddimer = clamp(S.ddimer, 0.1, 20);
  }

  const fever = Math.max(0, (S.infection || 0) * 3 - feverReduction);
  const seizureHeat = (S.seizure || 0) > 0.2 ? clamp(S.seizure * 0.55, 0, 0.95) : 0;
  const heatDrive = (S.tempDrive || 0) + (S.heatstrokeDrive || 0) + (S.thyroidHeatDrive || 0) + seizureHeat;
  let tempT = 36.6 + fever + 4.6 * (heatDrive + (S.flushDrive || 0)) + 0.25 * (S.cycleLuteal || 0)
      + envTemp + (S.mod.temp || 0) - 2.5 * thyroidDepression;
  if (env.warming) {
    tempT += (env.cold ? 1 : 0) + clamp(36.6 - tempT, 0, 0.8);
  }
  if (env.cooling && S.temp > COOLING_TARGET) tempT -= 3;
  const prevTemp = S.temp;
  const regulated = temperatureDevice && ADVANCED.active(S, temperatureDevice) &&
    ADVANCED.regulateTemperature(S, temperatureDevice, dtSec, fmt);
  const temperatureSession = regulated ? S.advancedCare[temperatureDevice] : null;
  const temperaturePhase = temperatureSession?.phase;
  if (S.heatstrokeDrive > 0 && S.temp <= COOLING_TARGET &&
      (temperaturePhase === 'cooling' || temperaturePhase === 'maintaining')) {
    S.heatstrokeCooled = true;
  }
  // 复温可能在本步中途完成；停机后的秒数按患者自身的热平衡推进。
  const passiveSeconds = regulated ? S.t - (temperatureSession.stoppedAt ?? S.t) : dtSec;
  if (passiveSeconds > 0) {
    let rate = 0.05;
    if (crrtActive && !ADVANCED.temperatureDevice(S)) {
      // 回路部分抵消偏离正常方向的热负荷。保留病因及体表降温、保暖的作用。
      const target = CRRT_TEMPERATURE_TARGET;
      const opposing = (tempT - S.temp) * (target - S.temp) <= 0;
      const patientRate = opposing ? 0.005 : rate;
      const circuitRate = 0.025;
      rate = patientRate + circuitRate;
      tempT = (patientRate * tempT + circuitRate * target) / rate;
    }
    S.temp = lerp(S.temp, tempT, -Math.expm1(-rate * passiveSeconds / 60));
  }
  if (env.cooling && S.temp <= COOLING_TARGET) {
    if (prevTemp > COOLING_TARGET) S.temp = COOLING_TARGET;
    env.cooling = 0;
    if (S.heatstrokeDrive > 0) S.heatstrokeCooled = true;
    S.log.push([fmt(S.t), `体温降至 ${COOLING_TARGET}℃，停止物理降温，继续观察体温`, 'info']);
  }
  if (env.warming && S.temp >= WARMING_TARGET) {
    env.warming = 0;
    S.log.push([fmt(S.t), '体温回到参考范围，停止被动保暖', 'info']);
  }

  /* 肝毒性对凝血的影响。 */
  if (S.hepatotox > 0) {
    S.coag = Math.min(S.coag == null ? 1 : S.coag, 1 - 0.78 * S.hepatotox);
  }

  /* ---------- 14. 氧输送 DO₂：贫血 / 低氧 / 休克 的统一死亡通路 ---------- */
  updateCirculation(S);
  /* 自然半衰期约 4–5 h；吸高浓度氧可缩短到 ~1 h */
  if ((S.coHb || 0) > 0) {
    const kCo = ((S.fio2 || 0.21) > 0.9) ? Math.LN2 / 45 : Math.LN2 / 360;   // 室气 6 h / 纯氧 90 min
    S.coHb = Math.max(0, S.coHb * Math.exp(-kCo * dtMin));
  }
  S.vo2 = (250 * (1 + 0.20 * (S.infection || 0)) + 12 * Math.max(0, S.temp - 37)
        + (env.exercise ? 150 : 0)) * metabolicRate;
  S.do2Crit = 300 * (S.vo2 / 250);
  /* ---------- 15. 乳酸与酸碱 ---------- */
  const { production: lacProd, clearanceRate: lacClear } = lactateRates(S);
  const lacTarget = lacProd / lacClear;
  S.lac = clamp(lerp(S.lac, lacTarget, -Math.expm1(-lacClear * dtMin)), 0.3, 25);
  const ketone = ketoneProduction(S, insulinEffect);
  if (ketone > 0 || S.ketoneBurden > 0) {
    /* 沿用酸碱模型的生成驱动，强度归一化后供定性血酮报告使用。已蓄积的酮体随胰岛素效应逐步清除。 */
    const production = clamp(ketone / KETONE_PRODUCTION_REFERENCE, 0, 1);
    const clearance = 0.003 + 0.025 * clamp(insEff - 0.6, 0, 1.6);
    const equilibrium = production * 0.003 / clearance;
    const burden = S.ketoneBurden ?? production;
    S.ketoneBurden = equilibrium + (burden - equilibrium) * Math.exp(-clearance * dtMin);
  } else {
    S.ketoneBurden = 0;
  }
  /* 胰岛素充足时酮体被外周组织氧化，等量 HCO₃ 再生
     （β-羟丁酸是"潜在碳酸氢盐"）——替代原来"补碱之外没有任何回收途径"的写法 */
  const ketoRecover = 0.060 * clamp(insEff - 0.6, 0, 1.6) * clamp(S.ketoneBurden / 0.15, 0, 1);
  const bicarbonateBaseline = 24 + chronicRespiratoryBicarbonate(S);
  const hco3Gen = clamp(0.004 * (bicarbonateBaseline - S.hco3) / 8 + 0.004, 0.0015, 0.020)
                * clamp(gfrNow / 110, 0.12, 1.1)
                + ketoRecover
                + (S.hco3Boost || 0);
  const hco3Cons = 0.004
                 + 0.0022 * Math.max(0, S.lac - 1.2)
                 + 0.10 * ketone
                 + 0.004 * (S.hepatotox || 0);
  const nativeBicarbonate = S.hco3 + (hco3Gen - hco3Cons) * dtMin;
  const bufferDeficit = Math.max(0, 24 - nativeBicarbonate);
  const dialysisBuffer = Math.min(0.05 * dialysisMinutes, bufferDeficit * -Math.expm1(-0.022 * dialysisMinutes));
  const crrtBuffer = bufferDeficit * -Math.expm1(-0.018 * crrtMinutes);
  S.hco3 = clamp(nativeBicarbonate + dialysisBuffer + crrtBuffer, 1, 40);
  S.ph = computePh(S);
  if (!inArrest) advanceMetabolicInjury(S, dtMin);

  /* ---------- 16. 意识 ---------- */
  if (!inArrest) S.gcs = clamp(Math.round(15 + (S.mod.gcs || 0) + toxGcs + wdGcs
      - 3 * thyroidDepression
      - 6 * depress                                     // 阿片对意识的影响（替代 mod.gcs=-6 的钳制）
      - clamp((S.paco2 - 50) * 0.25, 0, 8)              // CO₂ 麻醉
      - clamp((7.00 - S.ph) * 90, 0, 10)
      - clamp((60 - S.map) / 3, 0, 8)
      - clamp((3.4 - S.glu) * 3.5, 0, 9)
      - 3 * metabolic.acid - 7 * metabolic.hypogly - 4 * metabolic.heat
      - clamp(((S.glu || 0) - 25) * 0.45, 0, 6)
      - clamp(((S.coHb || 0) - 0.15) * 9, 0, 5)
      - clamp(((S.icp || 0) - 0.30) * 12, 0, 12)        // 颅压升高对意识的影响
      - clamp((S.seizure || 0) * 9, 0, 8)   // 抽搐发作时意识下降
      - clamp((S.tca || 0) * 7, 0, 6)       // 三环类：抗胆碱能 + 中枢抑制
      - clamp(((S.hepatotox || 0) - 0.45) * 14, 0, 8) *
        (1 - (S.tags?.includes('liver') ? 0.30 * drugActivity(S, 'lactulose') : 0)) * (1 - tpeBurdenRelief)
      - clamp((S.temp - 40) * 4, 0, 6)
      - (S.hco3 < 10 ? 2 : 0)), 3, 15);
  if (S.odsDamage) S.gcs = Math.min(S.gcs, 8);
  PE_INTERVENTION.advance(S, resolveProcedure);

  /* ---------- 17. 心律 ---------- */
  advanceArrestMyocardialBurden(S, dtMin);
  if (S.rhythm === rhythmAtStepStart) evaluateRhythm(S, dtMin);
  if (nonShockableArrest) evaluateNonShockableArrest(S, dtMin, nativeSv, arrestEpinephrine);
  CARDIAC_EMERGENCIES?.advance(S, dtSec, { bp, drugActivity, infusionProgress, restoreSinusRhythm, triggerPulselessVt, refreshCardiacCirculation, fmt });
  monitorLavage(S);
  ADVANCED.monitor(S);
  if (temperatureDevice === 'aorticBypass') ADVANCED.trackAorticStability(S, aorticPerfusionStable(S));
  if (tpeSeconds > 0 && ADVANCED.tpeRemainingSeconds(S) === 0) ADVANCED.finishTpe(S, fmt, '疗程完成');

  /* ---------- 18. 累积损伤（剂量×时间积分，替代"某指标超阈值 N 分钟"计时器） ---------- */
  advanceCriticalCondition(S, dtSec);
  if (S.cprUntil != null && S.cprUntil <= S.t + 1e-7) {
    stopCompressions(S);
    updateCirculation(S);
  }

  finishDelivery(S);
  trackCirculationObservation(S);
  if (afe && S.running) trackAfeObservation(S);
  if (needsRenalObservation(S)) trackAkiObservation(S, previousTime);

  /* ---------- 19. 历史 ---------- */
  if (!S._lastHist || S.t - S._lastHist >= 10) {
    S._lastHist = S.t;
    S.history.push({ t: S.t, hr: Math.round(S.hr), sys: bp(S).sys, dia: bp(S).dia, k: r1(S.k),
                     ph: r2(S.ph), spo2: pulseOximetry(S), na: Math.round(S.na),
                     temp: Number.isFinite(S.temp) ? r1(S.temp) : null,
                     do2: Math.round(S.do2), lw: r2(S.lungWater), rr: Math.round(S.rr),
                     hco3: r1(S.hco3), paco2: Math.round(S.paco2), glu: r1(S.glu),
                     map: Math.round(S.map), vol: r2(S.vol), do2c: Math.round(S.do2Crit),
                     ins: r2(S.insult.hypox + S.insult.dysoxia + S.insult.acid + S.insult.hypercapnia
                             + S.insult.shock + S.insult.hyperthermia + S.insult.hypogly
                             + S.insult.icp + S.insult.hyperosmol) });
    if (S.history.length > 720) S.history.shift();
  if (S.log.length > 600) S.log.splice(1, S.log.length - 600);
  }
  return S;
}

function stopCompressions(S) {
  S.cprUntil = null;
  S.cprUnnecessary = false;
  S.mapBoost = 0;
}

function advanceCompressions(S, seconds) {
  const adequateCircuit = circuitFlowVA(S) >= ECPR_FLOW;
  if (!S.cprUnnecessary && (hasPulse(S) || adequateCircuit) && S.cprUntil != null) {
    stopCompressions(S);
  } else if (S.cprUntil != null) {
    const activeSeconds = clamp(S.cprUntil - S.t, 0, seconds);
    if (S.cprUnnecessary && (hasPulse(S) || adequateCircuit)) {
      S.cprTrauma = clamp((S.cprTrauma || 0) + activeSeconds * 0.0025, 0, 1);
    }
    if (activeSeconds === 0) stopCompressions(S);
  } else {
    // Legacy saves encoded two minutes of fading support rather than an exact round end.
    S.mapBoost = Math.max(0, (S.mapBoost || 0) - 12.5 * seconds / 60);
  }
}

function cardiacPreload(S) {
  return clamp((S.vol - 1.7 - 1.1 * (S.tensionPTX || 0) - 1.7 * (S.tamponade || 0)) / 2.7, 0.10, 1.30);
}

function effectiveContractility(S, metabolic = metabolicInjuryEffects(S)) {
  const baseline = clamp((S.contractility ?? 0.92)
      * (1 - Math.max(0, S.k - 4.6) * 0.045)            // 高钾抑制心肌
      * (1 - 0.35 * Math.max(0, (70 - S.hb) / 70))       // 贫血 → 心肌缺氧
      * (1 - 0.30 * (S.hepatotox || 0))
      * (1 - 0.74 * metabolic.acid) * (1 - 0.63 * metabolic.heat)
      * (1 - 0.62 * (S.stemi || 0))                     // 心梗：坏死心肌不收缩
      * (1 - 0.18 * clamp(((S.inappropriateShockUntil || 0) - S.t) / 120, 0, 1)), 0.10, 1.15);
  return baseline * arrestContractionFactor(S);
}

function nativeStrokeVolume(S, preload, rate = S.hr) {
  const failing = clamp((0.85 - (S.contractility ?? 0.92)) / 0.45, 0, 1);
  const afterload = clamp(1 - 0.025 * failing * Math.max(0, S.svr - 15), 0.30, 1.08);
  const pulmonaryResistance = clamp(1 - 0.075 * Math.max(0, (S.pvr || 1.8) - 2.0), 0.20, 1);
  const filling = clamp(1 - 0.10 * Math.max(0, rate - 105) / 45, 0.80, 1);
  const rhythmFilling = CARDIAC_EMERGENCIES?.ventricularFilling(S) ?? 1;
  const rightVentricularFilling = S.rvInfarct ? CORONARY_EMERGENCIES?.rvFillingFactor(S,
    Math.max(drugActivity(S, 'nitroglycerin'), pumpEffect(S, 'nitroglycerin'))) ?? 1 : 1;
  return clamp(72 * preload * S.cEff * afterload * pulmonaryResistance * filling * rhythmFilling * rightVentricularFilling
    * (1 + (S.mod.sv || 0) / 100), 8, 135);
}

const IABP_NO_EFFECT = Object.freeze({ synchronized: false, assistedFraction: 0, strokeVolumeGain: 0,
  diastolicAugmentation: 0, systolicUnloading: 0 });

function iabpEffects(S) {
  if (!ADVANCED.active(S, 'iabp') || !hasPulse(S) || !(S.hr > 0 && S.sv > 0)) return IABP_NO_EFFECT;
  // 反搏幅度依赖可用于排血的循环容量、自主搏量及舒张期长度。
  const volume = clamp((S.vol - 1.8) / 2.4, 0, 1);
  const pulsatility = clamp(S.sv / 45, 0, 1);
  const diastolicTime = clamp((60 / S.hr - 0.30) / 0.40, 0.10, 1);
  const augmentation = volume * pulsatility * diastolicTime;
  // 球囊放气降低左心射血面对的后负荷，收缩储备不足时卸载收益更明显。
  const afterload = clamp((S.svr - 10) / 15, 0, 1);
  const ejectionReserve = clamp((90 - S.sv) / 55, 0.15, 1);
  const unloading = augmentation * afterload;
  return { synchronized: true, assistedFraction: S.advancedCare.iabp.trial ? 0.5 : 1,
    strokeVolumeGain: S.sv * 0.26 * unloading * ejectionReserve,
    diastolicAugmentation: 24 * augmentation, systolicUnloading: 9 * unloading };
}

function nativeCardiacOutput(S) {
  if (!hasPulse(S)) return 0;
  const { assistedFraction, strokeVolumeGain } = iabpEffects(S);
  return S.hr * (S.sv + assistedFraction * strokeVolumeGain) / 1000;
}

function circuitFlowVA(S) {
  if (!ADVANCED.active(S, 'vaEcmo')) return 0;
  return ADVANCED.ecmoFlow(S) * ADVANCED.ecmoSupportFraction(S, 'vaEcmo') * Math.max(0.12, 1 - nativeCardiacOutput(S) / 7);
}

function pulmonaryFlow(S, vaFlow) {
  if (hasPulse(S)) return nativeCardiacOutput(S);
  // Once VA-ECMO supplies adequate flow, chest compressions no longer add effective flow.
  const compressionQuality = clamp((S.mapBoost || 0) / 25, 0, 1);
  const preload = clamp((S.vol - 1.5) / 2.5, 0.15, 1);
  return 1.8 * compressionQuality * preload * clamp(1 - vaFlow / ECPR_FLOW, 0, 1);
}

function cardiacOutput(S) {
  const vaFlow = circuitFlowVA(S);
  return pulmonaryFlow(S, vaFlow) + vaFlow;
}

function ecmoGasExchangeFraction(S) {
  const vaFlow = circuitFlowVA(S);
  const lungFlow = pulmonaryFlow(S, vaFlow);
  if (ADVANCED.active(S, 'vaEcmo')) return ADVANCED.ecmoSupportFraction(S, 'vaEcmo') * vaFlow / Math.max(0.01, lungFlow + vaFlow);
  // VV 回流经右心进入肺循环；考虑再循环，估计参与气体交换的有效比例。
  return lungFlow > 0 ? ADVANCED.ecmoSupportFraction(S, 'vvEcmo') * Math.min(0.82, 0.78 * ADVANCED.ecmoFlow(S) / lungFlow) : 0;
}

function computeMap(S) {
  const co = cardiacOutput(S);
  const map = co * S.svr + (hasPulse(S) ? S.cvp : 0);
  return clamp(map, 0, 220);
}

function updateCirculation(S) {
  S.co = cardiacOutput(S);
  S.map = Math.round(computeMap(S));
  S.do2 = S.co * oxygenContent(S.pao2, oxygenCapacity(S));
}

const CRITICAL_WARNING_FRACTION = 0.75;
const CRITICAL_RESPONSE_SECONDS = 120;
const CRITICAL_STABLE_SECONDS = 30;
const CRITICAL_ICP_EXPOSURE = 22;
const ARREST_RESPONSE_SECONDS = 90;
const ARREST_STABLE_SECONDS = 30;
// 趋势每 10 秒采样，引擎步长可使相邻样本略晚。
const ARREST_HISTORY_GAP_SECONDS = 11;
const CRITICAL_CAUSES = [
  ['shock', 30, '循环灌注不足'],
  ['dysoxia', 25, '组织氧输送不足'],
  ['hypox', 8, '严重低氧血症'],
  ['icp', CRITICAL_ICP_EXPOSURE, '进行性颅内压升高'],
  ['liver', 30, '肝功能严重受损'],
  ['acid', 3, '重度酸中毒'],
  ['hypercapnia', 25, '二氧化碳蓄积'],
  ['hyperthermia', 18, '持续超高热'],
  ['hypogly', 20, '持续严重低血糖'],
  ['hyperosmol', 25, '高渗伴意识障碍'],
];
const TERMINAL_CONDITIONS = {
  shock: '循环衰竭（持续严重低灌注）',
  dysoxia: '组织缺氧（DO₂ 持续低于临界值）',
  hypox: '呼吸衰竭（持续严重低氧）',
  icp: '中枢衰竭（深昏迷伴自主呼吸受抑）',
};

// 1.60 旧档曾将终末机制写在基础病因栏，缺少发作时证据的记录只保留机制。
function deathAttribution(mechanism, underlyingCause) {
  if (Object.values(TERMINAL_CONDITIONS).includes(underlyingCause)) {
    return { mechanism: mechanism ?? underlyingCause, underlyingCause: null };
  }
  return { mechanism: mechanism ?? null, underlyingCause: underlyingCause ?? null };
}

function obstructivePulmonaryEmbolism(S) {
  // 取栓后仍会保留病种标签，归因还需有残余血栓和右心后负荷。
  return S.tags?.includes('pe') && S.clot > 0.25 && S.pvr > 4;
}

function deathUnderlyingCause(S, mechanism) {
  if (mechanism === 'icp') {
    if (S.hematoma >= 0.35) return '颅内血肿';
    if (S.na < 120) return '重度低钠血症';
    return null;
  }
  if (mechanism === 'arrest') {
    if (S.k > 7.4 && S.t >= S.caProtectUntil) return '重度高钾血症';
    if (S.k < 2.6) return '重度低钾血症';
    if (S.temp < 30) return '重度低体温';
    if (S.tca > 0.45) return '三环类抗抑郁药过量';
    if (S.stemi > 0.6 && !S.reperfused) return '持续心肌缺血';
  }
  if (S.tensionPTX > 0.45) return '张力性气胸';
  if (hasAmnioticFluidEmbolism(S) && (S.afePulmonaryLoad >= 0.2 || S.visibleDIC || S.afeBloodLoss >= 0.5)) return '产后羊水栓塞';
  if (mechanism === 'hypox' || mechanism === 'dysoxia') {
    if (S.coHb >= 0.20 && mechanism === 'dysoxia') return '一氧化碳中毒';
    if (S.opioidTox && S.opioidDepress >= 0.7 && !S.vent && S.spontaneousRr <= 8) return '阿片类药物中毒';
    if (mechanism === 'hypox' || S.map >= 45) {
      if (obstructivePulmonaryEmbolism(S)) return '急性肺栓塞';
      if (injuryEffect(S.metabolicInjury.hypogly) > 0.65 && !S.vent && S.icp < 1.2 && S.gcs === 3 && S.paco2 >= 70) {
        return '持续严重低血糖';
      }
      return null;
    }
  }
  if (S.tamponade > 0.35) return '心脏压塞';
  if ((S.infection || 0) > 0.5 && S.map < 45) return '感染性休克';
  if (S.vol < 3.2) return S.bleedRate > 0 && !S.bleedStopped ? '失血性休克' : '低血容量性休克';
  if (S.hepatotox >= 0.95 && S.coag < 0.35 && S.map < 45) return '暴发性肝衰竭';
  if (obstructivePulmonaryEmbolism(S) && (mechanism === 'shock' || S.map < 45)) return '急性肺栓塞';
  if (S.map < 45) {
    const injury = metabolicInjuryEffects(S);
    if (injury.acid > 0.55 && injury.acid >= injury.heat) {
      return S.tags.includes('dka') ? '糖尿病酮症酸中毒' : '重度代谢性酸中毒';
    }
    if (injury.heat > 0.55) return S.tags.includes('heatstroke') ? '热射病' : '持续超高热';
  }
  return null;
}

function arrestPerfusionDeficit(S) {
  const pressureDeficit = 1 - S.map / 45;
  const oxygenDeficit = 1 - S.do2 / (0.80 * Math.max(120, S.do2Crit));
  return clamp(Math.max(pressureDeficit, oxygenDeficit), 0, 1);
}

function arrestPerfusionInadequate(S) {
  return arrestPerfusionDeficit(S) > 0;
}

function pauseCriticalCourse(course, time, dtSec) {
  course.stableSince ??= time;
  if (course.deadline != null) course.deadline += dtSec;
  if (time - course.stableSince + 1e-7 < CRITICAL_STABLE_SECONDS) return false;
  course.deadline = null;
  return true;
}

function advanceCriticalCondition(S, dtSec) {
  const ins = S.insult;
  const dtMin = dtSec / 60;
  const inArrest = isArrest(S);
  const criticalDelivery = Math.max(120, S.do2Crit);
  const rates = {
    hypox: S.co > 0 ? Math.max(0, 0.85 - S.sao2) : 0,
    dysoxia: Math.max(0, 1 - S.do2 / criticalDelivery) + Math.pow(S.coHb || 0, 2) * 1.2,
    acid: Math.max(0, 6.98 - S.ph),
    hypercapnia: clamp((S.paco2 - 60) / 30, 0, 2),
    shock: inArrest ? 0 : clamp((68 - S.map) / 12, 0, 2.5),
    hyperthermia: Math.max(0, S.temp - 40.2),
    hypogly: Math.max(0, 2.2 - S.glu),
    icp: Math.max(0, (S.icp || 0) - 0.55),
    hyperosmol: S.glu > 35 && S.gcs <= 9 ? 0.5 : 0,
  };
  // 病程模块也会在引擎步长之间增加低氧和脑水肿损伤。
  const extraHypox = ins.hypox > S._monitoredHypox;
  const extraIcp = ins.icp > S._monitoredIcp;
  for (const id in rates) ins[id] = (ins[id] ?? 0) + rates[id] * dtMin;
  S._monitoredHypox = ins.hypox;
  S._monitoredIcp = ins.icp;

  if (!inArrest && S.map < 30) S.severeHypotensionSince ??= S.t;
  else S.severeHypotensionSince = null;
  if (!inArrest && S.co > 0 && S.sao2 < 0.60) S.severeHypoxemiaSince ??= S.t;
  else S.severeHypoxemiaSince = null;
  const severeShock = S.severeHypotensionSince == null ? 0 : (S.t - S.severeHypotensionSince) / 60;
  const severeHypoxemia = S.severeHypoxemiaSince == null ? 0 : (S.t - S.severeHypoxemiaSince) / 60;
  const liverFailure = (S.hepatotox || 0) >= 0.95 && (S.coag ?? 1) < 0.35;
  S._liverMin = liverFailure ? (S._liverMin || 0) + dtMin : 0;

  const courses = S.criticalCourses ??= {};
  const arrestPerfusionAdequate = inArrest && !arrestPerfusionInadequate(S);
  const severeIcp = S.icp >= 1.2;
  // 骤停抑制意识和自主呼吸。充分 VA-ECMO 灌注下，用颅压及损伤负荷评估独立中枢衰竭。
  // 颅压达到脑干呼吸驱动最大抑制点时可开启窗口，已开启的窗口沿用原来的颅压缓解阈值。
  const supportedArrestIcp = arrestPerfusionAdequate && ADVANCED.active(S, 'vaEcmo') &&
    ins.icp >= CRITICAL_ICP_EXPOSURE && (S.icp >= 1.65 || courses.icp?.deadline != null);
  const terminalPhysiology = {
    shock: S.map < 45,
    dysoxia: S.do2 < 0.65 * criticalDelivery,
    hypox: S.co > 0 && S.sao2 < 0.75,
    icp: severeIcp && (inArrest ? supportedArrestIcp : S.gcs === 3 && S.spontaneousRr <= 5),
  };
  if (inArrest) {
    S.criticalCondition = null;
    // 骤停期推进复苏窗口及充分灌注下的中枢窗口，其余终末窗口暂停。
    const recovered = {
      shock: !terminalPhysiology.shock,
      dysoxia: !terminalPhysiology.dysoxia,
      hypox: S.co > 0 && S.sao2 >= 0.75,
      icp: !severeIcp,
    };
    for (const [id, course] of Object.entries(courses)) {
      if (course.deadline == null || (id === 'icp' && terminalPhysiology.icp)) continue;
      if (recovered[id]) {
        if (pauseCriticalCourse(course, S.t, dtSec)) course.phase = null;
      } else {
        course.deadline += dtSec;
        course.stableSince = null;
      }
    }
    const arrestSeconds = clamp(S.t - S.arrestStartedAt, 0, dtSec);
    if (!arrestPerfusionAdequate) {
      if (S.arrestStablePerfusionSeconds + 1e-7 >= ARREST_STABLE_SECONDS) {
        S.arrestPerfusionRelapsedAt = S.t;
        note(S, 'arrest-perfusion-relapsed', '循环灌注再次下降，请立即复评中央脉搏和循环支持。', 'crit');
      }
      S.arrestStablePerfusionSeconds = 0;
      S.arrestLowPerfusionSeconds = Math.min(ARREST_RESPONSE_SECONDS, S.arrestLowPerfusionSeconds + arrestSeconds);
      const arrestFatal = ins.dysoxia > 12 || (['pea', 'asystole'].includes(S.rhythm) && S.asystoleInsult > 4);
      if (arrestFatal && S.arrestLowPerfusionSeconds + 1e-7 >= ARREST_RESPONSE_SECONDS) {
        endCase(S, 'death', '心脏骤停，复苏失败', { mechanism: S.arrestMechanism, underlyingCause: S.arrestUnderlyingCause });
      }
    } else {
      S.arrestStablePerfusionSeconds = Math.min(ARREST_STABLE_SECONDS, S.arrestStablePerfusionSeconds + arrestSeconds);
      // 短暂改善只暂停计时，持续恢复灌注才重新获得完整抢救窗口。
      if (S.arrestStablePerfusionSeconds + 1e-7 >= ARREST_STABLE_SECONDS) S.arrestLowPerfusionSeconds = 0;
    }
    if (!terminalPhysiology.icp) return;
  }

  let current = null;
  for (const [id, limit, cause] of CRITICAL_CAUSES) {
    if (inArrest && id !== 'icp') continue;
    let progress = rates[id] > 0 ? ins[id] / limit : 0;
    if (id === 'shock') progress = Math.max(progress, severeShock);
    if (id === 'liver') progress = S._liverMin / limit;
    if ((id === 'hypox' && extraHypox) || (id === 'icp' && extraIcp)) progress = ins[id] / limit;
    if (id === 'hypox') progress = Math.max(progress, severeHypoxemia);

    let course = courses[id];
    // Exposure starts a rescue window. Once started, recovery is judged by terminal physiology.
    const critical = terminalPhysiology[id] && (progress >= 1 || course?.deadline != null);
    const warning = critical || progress >= CRITICAL_WARNING_FRACTION;
    if (course && !critical) {
      // 险情在临界值附近短暂反复时，只有再次恶化的时段继续消耗窗口。
      if (pauseCriticalCourse(course, S.t, dtSec) && !warning) { delete courses[id]; course = null; }
    }
    if (!warning) continue;

    const phase = critical ? 'critical' : 'warning';
    const label = id === 'hypox' && rates.hypox === 0 ? '持续病程相关损伤' : cause;
    const message = critical ? `病情危急：${label}，请立即评估与处置` : `病情恶化预警：${label}，请尽快复评`;
    const newCourse = !course;
    if (newCourse) courses[id] = course = { since: S.t, deadline: null, stableSince: null };
    const newWindow = critical && course.deadline == null;
    if (critical) course.stableSince = null;
    if (newWindow) {
      course.deadline = S.t + CRITICAL_RESPONSE_SECONDS;
      course.criticalSince = S.t;
    }
    if (phase !== course.phase) note(S, `condition-${phase}-${id}`, message, critical ? 'crit' : 'warn', newCourse || newWindow);
    course.phase = phase;
    const deadline = critical ? course.deadline : null;
    const reason = critical ? TERMINAL_CONDITIONS[id] : label;
    if (deadline != null && S.t + 1e-7 >= deadline) {
      const collapse = id === 'icp' ? ['shock', 'hypox', 'dysoxia'].find(key => terminalPhysiology[key]) : id;
      const underlyingCause = deathUnderlyingCause(S, id);
      if (!inArrest && collapse) triggerTerminalPea(S, collapse, underlyingCause ?? deathUnderlyingCause(S, collapse));
      else endCase(S, 'death', reason, { underlyingCause });
      return;
    }
    if (!current || (deadline ?? Infinity) < (current.deadline ?? Infinity)) {
      const phaseSince = critical ? course.criticalSince ?? course.since : course.since;
      current = { id, phase, message, reason, since: course.since, phaseSince, deadline };
    }
  }
  S.criticalCondition = current;
}

function triggerTerminalPea(S, mechanism, underlyingCause) {
  const terminalMechanism = terminalCirculatoryMechanism(S, mechanism);
  S.rhythm = 'pea';
  S.arrests = (S.arrests || 0) + 1;
  S.asystoleInsult = 0;
  S.roscMin = 0;
  if (!S.cprUnnecessary) stopCompressions(S);
  applyArrestPhysiology(S);
  S.arrestUnderlyingCause = underlyingCause;
  S.arrestMechanism = terminalMechanism;
  note(S, 'pea', '监护出现缓慢有组织电活动，患者无反应且无正常呼吸，请立即检查中央脉搏。', 'crit', true);
}

function terminalCirculatoryMechanism(S, mechanism) {
  if (hasAmnioticFluidEmbolism(S) && (mechanism === 'shock' || mechanism === 'dysoxia')) {
    if (S.afeBloodLoss >= 0.5 && S.vol < 3.2) return '失血性休克（产后出血）';
    if (S.afePulmonaryLoad >= 0.5 && S.map < 45) return '急性右心循环衰竭（持续严重低灌注）';
  }
  return TERMINAL_CONDITIONS[mechanism];
}

function applyArrestPhysiology(S) {
  S.ventricularEctopy = false;
  if (S.arrestStartedAt == null) {
    S.arrestStartedAt = S.t;
    S.arrestUnderlyingCause = deathUnderlyingCause(S, 'arrest');
    S.arrestMechanism = null;
    S.arrestLowPerfusionSeconds = 0;
    S.arrestStablePerfusionSeconds = 0;
    S.arrestPerfusionRelapsedAt = null;
  }
  S.criticalCondition = null;
  if (S.rhythm === 'asystole' && S.asystoleAt == null) S.asystoleAt = S.t;
  if (S.rhythm === 'pea') S.hr = Math.round(40 - 15 * clamp((S.arrestLowPerfusionSeconds || 0) / 60, 0, 1));
  else S.hr = S.rhythm === 'pulseless_vt' ? (CARDIAC_EMERGENCIES?.rate(S) ?? 190) : 0;
  S.sv = 0;
  S.gcs = 3;
  S.spontaneousRr = 0;
  S.roomAirStableSince = null;
  if (S.hadCirculatorySupport) S.circulationStableSince = null;
  if (!S.vent) S.rr = 0;
  updateCirculation(S);
}

function restoreSinusRhythm(S, sv) {
  const priorRhythm = S.rhythm;
  const arrest = isArrest(S);
  S.rhythm = 'sinus';
  S.hr = 96;
  S.sv = sv;
  if (arrest) {
    S.roscAt = S.t;
    S.arrestStartedAt = null;
    S.arrestMechanism = null;
    S.arrestUnderlyingCause = null;
    S.arrestLowPerfusionSeconds = 0;
    S.arrestStablePerfusionSeconds = 0;
    S.arrestPerfusionRelapsedAt = null;
  }
  if (priorRhythm === 'monomorphic_vt' || (arrest && S.tags.includes('monomorphicVt'))) S.vtTerminatedAt = S.t;
  if (priorRhythm === 'pulseless_vt' && !S.vent) S.rr = 12;
  S.adenosineBlockUntil = null;
  S.vagalSlowUntil = null;
  S._vfRisk = 0;
  stopCompressions(S);
  updateCirculation(S);
}

function refreshCardiacCirculation(S) {
  const rate = CARDIAC_EMERGENCIES?.rate(S);
  if (rate == null || isArrest(S)) return;
  S.hr = rate;
  S.sv = nativeStrokeVolume(S, cardiacPreload(S));
  updateCirculation(S);
}

const ARREST_RECOVERY_STROKE_VOLUME = 20;

function finishDefibrillation(S) {
  const previousRhythm = S.rhythm;
  S.cEff = effectiveContractility(S);
  const strokeVolume = nativeStrokeVolume(S, cardiacPreload(S), 96);
  if (strokeVolume < ARREST_RECOVERY_STROKE_VOLUME) {
    S.rhythm = 'pea';
    S.asystoleInsult = 0;
    S.roscMin = 0;
    applyArrestPhysiology(S);
    if (S.criticalCourses?.shock?.deadline != null && S.vol < 3.2 && S.bleedRate > 0 && !S.bleedStopped) {
      S.arrestUnderlyingCause = '失血性休克';
    }
    S.arrestMechanism ??= '自主每搏输出严重不足';
    note(S, 'pea', `电除颤 ${S.defibEnergy} J → 出现有组织电活动，仍无中央脉搏，请${arrestSupportPrompt(S)}并处理可逆病因。`, 'crit');
    return;
  }
  restoreSinusRhythm(S, strokeVolume);
  const result = previousRhythm === 'pulseless_vt'
    ? '恢复自主循环，请复评中央脉搏及血压。' : '恢复窦性心律';
  S.log.push(['操作', `电除颤 ${S.defibEnergy} J → ${result}`, 'good']);
}

function triggerPulselessVt(S) {
  S.rhythm = 'pulseless_vt';
  S._vfMin = 0;
  S.arrests = (S.arrests || 0) + 1;
  applyArrestPhysiology(S);
  note(S, 'pulseless_vt', '宽 QRS 心动过速持续，患者失去意识且无正常呼吸；立即复评中央脉搏。', 'crit');
}

function evaluateNonShockableArrest(S, dtMin, nativeSv, epinephrine) {
  /* 游戏复苏模型：按压延缓损伤，充分氧输送和静推肾上腺素生效后，
     可逆因素缓解才能恢复自主循环。阈值与时间尺度属于模拟规则。 */
  const supported = S.co >= 0.8 && S.map >= 20 && S.do2 >= 0.30 * S.do2Crit;
  const deficit = arrestPerfusionDeficit(S);
  const prior = S.asystoleInsult ?? Math.max(0, (S.t - (S.asystoleAt ?? S.arrestStartedAt)) / 60 - dtMin);
  S.asystoleInsult = deficit > 0 ? prior + dtMin * deficit * (supported ? 0.25 : 1)
    : prior * Math.exp(-ARREST_MYOCARDIAL_RECOVERY_RATE * dtMin);
  const potassiumStable = S.k >= 2.6 && (S.k <= 7.4 || S.t < S.caProtectUntil);
  const reversibleFactorsControlled = potassiumStable && nativeSv >= ARREST_RECOVERY_STROKE_VOLUME && S.sao2 >= 0.85
      && S.ph >= 6.9 && S.temp >= 32 && (S.tensionPTX || 0) <= 0.20
      && (S.tamponade || 0) <= 0.25 && (S.tca || 0) <= 0.45;
  const adequate = supported && epinephrine >= 0.25 && reversibleFactorsControlled;
  S.roscMin = adequate ? (S.roscMin || 0) + dtMin : 0;
  if (S.asystoleInsult <= 4 && S.roscMin >= 0.5) {
    restoreSinusRhythm(S, nativeSv);
    note(S, 'rosc', '复苏后恢复自主循环', 'good');
  } else if (S.rhythm === 'pea' && !supported && S.asystoleInsult >= 1) {
    S.rhythm = 'asystole';
    S.asystoleAt = S.t;
    applyArrestPhysiology(S);
    note(S, 'asystole', '持续无有效灌注，缓慢电活动消失，转为心静止', 'crit');
  }
}

function legacyArrestPerfusion(S, history) {
  const vaEcmo = S.advancedCare?.vaEcmo;
  const supportedAt = vaEcmo?.startedAt;
  const withdrawnAt = vaEcmo?.stoppedAt ?? vaEcmo?.trial?.startedAt;
  const current = { t: S.t, map: S.map, do2: S.do2, do2c: S.do2Crit };
  const trend = Array.isArray(history) ? history : [];
  let previous = null;
  let lowSeconds = 0;
  let stableSeconds = 0;
  for (const point of [...trend, current]) {
    const { t, map, do2, do2c } = point ?? {};
    if (!Number.isFinite(t) || t < (previous?.t ?? S.arrestStartedAt) || t > S.t ||
        !Number.isFinite(map) || !Number.isFinite(do2) || !Number.isFinite(do2c)) continue;
    const adequate = !arrestPerfusionInadequate({ map, do2, do2Crit: do2c });
    const elapsed = t - (previous?.t ?? S.arrestStartedAt);
    // 趋势有断档时重新计时，避免用未观测的低灌注耗尽抢救窗口。
    if (!previous || elapsed > ARREST_HISTORY_GAP_SECONDS) {
      lowSeconds = 0;
      stableSeconds = 0;
    } else if (adequate && previous.adequate) {
      stableSeconds += elapsed;
    } else if (!adequate && !previous.adequate) {
      lowSeconds += elapsed;
    } else if (adequate) {
      if (Number.isFinite(supportedAt) && supportedAt >= previous.t && supportedAt <= t) {
        lowSeconds += supportedAt - previous.t;
        stableSeconds = t - supportedAt;
      }
    } else {
      if (Number.isFinite(withdrawnAt) && withdrawnAt >= previous.t && withdrawnAt <= t) {
        stableSeconds += withdrawnAt - previous.t;
        if (stableSeconds + 1e-7 >= ARREST_STABLE_SECONDS) lowSeconds = 0;
        lowSeconds += t - withdrawnAt;
      }
      // 停机操作后的首个引擎步仍需识别这次灌注下降。
      if (point !== current || withdrawnAt !== t) stableSeconds = 0;
    }
    if (adequate && stableSeconds + 1e-7 >= ARREST_STABLE_SECONDS) lowSeconds = 0;
    previous = { t, adequate };
  }
  return { lowSeconds, stableSeconds };
}

function restoreCardiorespiratory(S, saved) {
  // 旧档没有跨复律的心肌损伤数据，沿用原有骤停计时并从读档起累计。
  S.arrestMyocardialBurden = Number.isFinite(saved.arrestMyocardialBurden)
    ? clamp(saved.arrestMyocardialBurden, 0, MAX_ARREST_MYOCARDIAL_BURDEN) : 0;
  S.arrestMyocardialRecoveryMinutes = Number.isFinite(saved.arrestMyocardialRecoveryMinutes)
    ? clamp(saved.arrestMyocardialRecoveryMinutes, 0, ARREST_MYOCARDIAL_STABILIZATION_MINUTES) : 0;
  restoreVentilator(S, saved);
  restoreOxygenFlow(S, saved);
  if (saved.deadSpaceModelVersion == null) {
    /* 旧档的 vdvt 混入过往肺水峰值。用原病例的底值和当前病理负荷重新计算。 */
    S.vdvt = S.cas?.init?.vdvt ?? BASE_DEAD_SPACE;
    S.deadSpaceModelVersion = 1;
  }
  const oldOxygenModel = !Number.isFinite(saved.endCapillaryPo2) && Number.isFinite(saved.pao2);
  if (oldOxygenModel) {
    /* 旧档的 pao2 实际保存的是分流前的值。保留过去已出具的检验报告。 */
    S.endCapillaryPo2 = saved.pao2;
    updateOxygenation(S, Number.isFinite(saved.svo2) ? saved.svo2 : null);
    if (roomAirSaturation(S) < 94) S.roomAirStableSince = null;
  }
  if (isArrest(S)) {
    const priorRosc = Number.isFinite(saved.roscAt) && saved.roscAt <= S.t ? saved.roscAt : null;
    const hasArrestTime = Number.isFinite(saved.arrestStartedAt) &&
        saved.arrestStartedAt >= (priorRosc ?? 0) && saved.arrestStartedAt <= S.t;
    const asystoleStartedAt = saved.asystoleAt;
    const hasAsystoleTime = S.rhythm === 'asystole' && Number.isFinite(asystoleStartedAt) &&
        asystoleStartedAt >= (priorRosc ?? 0) && asystoleStartedAt <= S.t;
    const rhythmStartedAt = hasAsystoleTime ? asystoleStartedAt : S.t;
    if (hasArrestTime) S.arrestStartedAt = saved.arrestStartedAt;
    else {
      const arrestEvent = (saved.events || []).findLast(event =>
        (event.id === 'vf' || event.id === 'pulseless_vt' || event.id === 'pea') && Number.isFinite(event.t) &&
        event.t >= (priorRosc ?? 0) && event.t <= rhythmStartedAt);
      const admittedInArrest = priorRosc == null && S.cas?.init?.rhythm && isArrest(S.cas.init);
      // 旧档的 VF 计时按按压灌注折算，仅作为该次骤停经过时长的下界。
      const legacyElapsed = Math.max(0, saved._vfMin || 0) * 60;
      S.arrestStartedAt = arrestEvent?.t ?? (admittedInArrest ? 0 : Math.max(priorRosc ?? 0, rhythmStartedAt - legacyElapsed));
    }
    const attribution = deathAttribution(saved.arrestMechanism, saved.arrestUnderlyingCause);
    S.arrestMechanism = attribution.mechanism;
    S.arrestUnderlyingCause = attribution.underlyingCause;
    applyArrestPhysiology(S);
    const hasLowSeconds = Number.isFinite(saved.arrestLowPerfusionSeconds);
    const hasStableSeconds = Number.isFinite(saved.arrestStablePerfusionSeconds);
    const legacyPerfusion = hasLowSeconds && hasStableSeconds ? null : legacyArrestPerfusion(S, saved.history);
    S.arrestLowPerfusionSeconds = clamp(hasLowSeconds ? saved.arrestLowPerfusionSeconds : legacyPerfusion.lowSeconds, 0, ARREST_RESPONSE_SECONDS);
    S.arrestStablePerfusionSeconds = clamp(hasStableSeconds ? saved.arrestStablePerfusionSeconds : legacyPerfusion.stableSeconds, 0, ARREST_STABLE_SECONDS);
    const relapsedAt = saved.arrestPerfusionRelapsedAt;
    S.arrestPerfusionRelapsedAt = Number.isFinite(relapsedAt) && relapsedAt >= S.arrestStartedAt && relapsedAt <= S.t ? relapsedAt : null;
  } else {
    S.arrestStartedAt = null;
    S.arrestMechanism = null;
    S.arrestUnderlyingCause = null;
    S.arrestLowPerfusionSeconds = 0;
    S.arrestStablePerfusionSeconds = 0;
    S.arrestPerfusionRelapsedAt = null;
    if (oldOxygenModel || ADVANCED.active(S, 'iabp')) updateCirculation(S);
  }
  if (S.tags.includes('ptx') && saved.chestTubePlaced == null &&
      S.log.some(([, text]) => text === '胸腔闭式引流完成 → 气胸解除')) {
    S.chestTubePlaced = true;
    S.tensionPTX = 0;
  }
  const collapseSince = saved.pleuralCollapseSince ?? saved._collapseSince;
  S.pleuralCollapseSince = S.tensionPTX > PLEURAL_COLLAPSE_LOAD
    ? (Number.isFinite(collapseSince) && collapseSince <= S.t ? collapseSince : S.t) : null;
  if (S.tags.includes('myxedema') && saved.myxedemaSeverity == null) {
    S.myxedemaSeverity = 1;
    if (S.tempDrive < 0) S.tempDrive = 0;
    /* 独立甲减旧存档的完整血氧趋势从未低于阈值时，低氧负荷来自旧体温计数。 */
    if (S.tags.length === 1 && S.sao2 >= 0.85 && S.history[0]?.t <= 30 &&
        S.history.every(point => point.spo2 >= 85.5)) S.insult.hypox = 0;
  }
  S._monitoredHypox = saved._monitoredHypox ?? S.insult.hypox;
  S._monitoredIcp = saved._monitoredIcp ?? S.insult.icp;
  if (S.death || S.discharged || S.dischargeOutcome) S.criticalCondition = null;
}

function pulseOximetry(S) {
  return hasPulse(S) ? Math.round(S.spo2) : null;
}

function bp(S) {
  const map = computeMap(S);
  if (isArrest(S)) {
    const pressure = Math.round(map);
    return { sys: pressure, dia: pressure, map: pressure };
  }
  const { assistedFraction, strokeVolumeGain, systolicUnloading } = iabpEffects(S);
  const sv = S.sv + assistedFraction * strokeVolumeGain;
  const pp = clamp(34 * (sv / 70) * (17 / Math.max(8, S.svr)), 15, 62);
  const unloading = assistedFraction * systolicUnloading;
  return { sys: Math.round(map + pp * 2 / 3 - unloading),
    dia: Math.round(map - pp / 3 - 0.25 * unloading), map: Math.round(map) };
}

const VF_RISK_THRESHOLD = 1.15;
const VF_RISK_RECOVERY_RATE = Math.LN2 / 15;
const MAX_ARREST_MYOCARDIAL_BURDEN = 6;
const ARREST_MYOCARDIAL_RECOVERY_RATE = Math.LN2 / 4;
const ARREST_MYOCARDIAL_STABILIZATION_MINUTES = 2;
const ARREST_MYOCARDIAL_UNSTABLE_RATE = Math.LN2 * 30;

function arrestMyocardialInjury(S) {
  return clamp(((S.arrestMyocardialBurden || 0) - 0.35) / 4, 0, 1);
}

function arrestContractionFactor(S) {
  return 1 - 0.82 * arrestMyocardialInjury(S);
}

function advanceArrestMyocardialBurden(S, dtMin) {
  const previous = S.arrestMyocardialBurden || 0;
  if (isArrest(S)) dtMin = Math.min(dtMin, (S.t - S.arrestStartedAt) / 60);
  else if (previous === 0) return;
  if (dtMin <= 0) return;
  const deficit = arrestPerfusionDeficit(S);
  // 以完全无灌注的分钟数为单位。短暂复律保留原有负荷，充分灌注后逐步恢复。
  const stable = S.arrestMyocardialRecoveryMinutes || 0;
  if (deficit > 0) {
    S.arrestMyocardialRecoveryMinutes = stable * Math.exp(-ARREST_MYOCARDIAL_UNSTABLE_RATE * deficit * dtMin);
    S.arrestMyocardialBurden = Math.min(MAX_ARREST_MYOCARDIAL_BURDEN, previous + deficit * dtMin);
    return;
  }
  const ramp = Math.min(dtMin, ARREST_MYOCARDIAL_STABILIZATION_MINUTES - stable);
  const recovered = stable + ramp;
  // 恢复速率随充分灌注逐步提高，中间的短暂轻度波动只降低部分恢复速率。
  const recoveryMinutes = (stable + recovered) / (2 * ARREST_MYOCARDIAL_STABILIZATION_MINUTES) * ramp + dtMin - ramp;
  const burden = previous * Math.exp(-ARREST_MYOCARDIAL_RECOVERY_RATE * recoveryMinutes);
  S.arrestMyocardialBurden = burden < 1e-7 ? 0 : burden;
  S.arrestMyocardialRecoveryMinutes = S.arrestMyocardialBurden > 0 ? recovered : 0;
}

// 已进入危重窗的低灌注与急性心肌缺血叠加时，复律只消除本次室颤。
function ischemicPerfusionStress(S) {
  if (S.reperfused || !(S.stemi > 0 || S.coronaryIschemia > 0)) return 0;
  const courses = S.criticalCourses;
  if (courses?.shock?.deadline == null && courses?.dysoxia?.deadline == null) return 0;
  const hypoperfusion = clamp((45 - S.map) / 20, 0, 1);
  const deliveryDeficit = clamp((0.65 - S.do2 / Math.max(120, S.do2Crit)) / 0.35, 0, 1);
  return Math.max(hypoperfusion, deliveryDeficit) * clamp(Math.max(S.stemi || 0, S.coronaryIschemia || 0) / 0.6, 0, 1);
}

function evaluateRhythm(S, dtMin) {
  if (hasPulse(S)) {
    let riskPerMinute = ADVANCED.temperatureDevice(S) === 'aorticBypass' ? 0 : 0.1 * Math.max(0, 30 - S.temp);
    if (S.k > 7.4) {
      if (S.t < S.caProtectUntil) note(S, 'ca-protect', '钙剂保护中：血钾 ' + r1(S.k) + '，暂未发生恶性心律失常');
      else riskPerMinute += (S.k - 7.35) * 2.2 * (1 + (S.qrsWide || 0) * 2);
    }
    // 持续冠脉闭塞使缺血风险随梗死负荷变化，直到恢复血流。
    if (!S.reperfused && S.stemi > 0.6) riskPerMinute += (S.stemi - 0.6) * 0.32;
    riskPerMinute += 2.2 * ischemicPerfusionStress(S);
    if (S.tca > 0.45) riskPerMinute += (S.tca - 0.45) * 4;
    if (S.k < 2.6) riskPerMinute += (2.6 - S.k) * 0.275;
    if (S.do2 > 0 && S.do2 < 240) riskPerMinute += (240 - S.do2) / 240 * 0.275;
    riskPerMinute *= 1 + 0.75 * arrestMyocardialInjury(S);
    // 危险因素缓解后风险减退，持续的危险因素仍可再次诱发室颤。
    const recovery = -Math.expm1(-VF_RISK_RECOVERY_RATE * dtMin);
    S._vfRisk = (S._vfRisk || 0) * (1 - recovery) + riskPerMinute * recovery / VF_RISK_RECOVERY_RATE;
    S.ventricularEctopy = S.rhythm === 'sinus' && riskPerMinute > 0 && S._vfRisk >= 0.45 * VF_RISK_THRESHOLD;
    if (S._vfRisk > VF_RISK_THRESHOLD) triggerVf(S);
  } else if (S.rhythm === 'vf' || S.rhythm === 'pulseless_vt') {
    const previousRhythm = S.rhythm;
    const deficit = arrestPerfusionDeficit(S);
    const elapsed = S._vfMin || 0;
    S._vfMin = deficit > 0 ? elapsed + dtMin * deficit
      : elapsed * Math.exp(-ARREST_MYOCARDIAL_RECOVERY_RATE * dtMin);
    if (S._vfMin > 3.5) {
      S.rhythm = 'asystole'; S.asystoleAt = S.t;
      S.asystoleInsult = 0; S.roscMin = 0;
      note(S, 'asystole', previousRhythm === 'vf' ? '室颤退化为心静止' : '无脉性室速退化为心静止', 'bad');
    }
  }
}

function triggerVf(S, message = '室颤！立即除颤') {
  if (isArrest(S)) return;
  S.rhythm = 'vf'; S._vfMin = 0; S._vfRisk = 0; S.arrests = (S.arrests || 0) + 1;
  if (!S.cprUnnecessary) stopCompressions(S);
  applyArrestPhysiology(S);
  note(S, 'vf', message, 'crit');
}

function note(S, id, msg, lvl, newOccurrence = false) {
  const monitorEvent = id === 'vf' || id === 'pea' || id === 'asystole' || id === 'rosc' || id === 'pulseless_vt' || id === 'arrest-perfusion-relapsed';
  if (!newOccurrence && !monitorEvent && S.events.some(e => e.id === id && S.t - e.t < 600)) return;
  S.events.push({ id, t: S.t, msg, lvl: lvl || 'info' });
  S.log.push([fmt(S.t), msg, lvl === 'crit' || lvl === 'bad' ? 'bad' : 'warn', S.t, null, monitorEvent]);
}

function finishCaseCare(S) {
  if (S.lavage?.startedAt != null) finishLavage(S, S.t, '病例已结束');
  finishPumps(S);
  for (const order of S.pk || []) if (order.infusionMinutes) stopInfusion(S, order);
  ADVANCED.finish(S, fmt);
  PE_INTERVENTION.finish(S);
  closeVascularAccess(S);
}

function endCase(S, type, reason, outcome = null) {
  if (S.death || S.discharged || S.dischargeOutcome) return;
  if (type === 'discharge' && outcome?.status !== 'failed' &&
      (S.dialysisUntil > S.t || ADVANCED.dischargeBlockers(S).length)) return;
  finishCaseCare(S);
  S.running = false;
  S.criticalCondition = null;
  if (type === 'death') {
    S.death = { t: S.t, reason };
    if (outcome?.mechanism) S.death.mechanism = outcome.mechanism;
    if (outcome?.underlyingCause) S.death.underlyingCause = outcome.underlyingCause;
    S.log.push([fmt(S.t), '患者死亡：' + reason, 'bad']);
    return;
  }
  if (outcome) S.dischargeOutcome = outcome;
  if (outcome?.status === 'failed') {
    S.log.push([fmt(S.t), '已签字，出院失败：仍有重大问题', 'bad']);
    return;
  }
  S.discharged = true;
  if (outcome?.status === 'penalized') S.log.push([fmt(S.t), '已签字，患者扣分出院', 'warn']);
  else S.log.push([fmt(S.t), '患者出院', 'good']);
}

/* --- 通用出院判据与病例专属判据 --- */
function observationTime(seconds) {
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (!minutes) return `${remainder} 秒`;
  return remainder ? `${minutes} 分钟 ${remainder} 秒` : `${minutes} 分钟`;
}

function assessCirculationObservation(S, pressure) {
  if (!S.hadCirculatorySupport) return null;
  if (hasMechanicalCirculatorySupport(S)) return { phase: 'active', remainingSeconds: null };
  const { running, timed } = activeCirculationSupport(S);
  const minutes = CIRCULATION_OBSERVATION / 60;
  if (running.length) {
    const names = running.map(id => root.SUBSTANCES?.byId(id)?.n || id).join('、');
    return { phase: 'active', remainingSeconds: null,
      reason: `仍在持续静脉泵入${names}，停泵后需观察循环稳定至少 ${minutes} 分钟` };
  }
  if (timed.length) {
    const names = [...new Set(timed.map(p => p.n || p.id))].join('、');
    const endsAt = Math.max(...timed.map(drugCourseEndsAt));
    const remainingSeconds = Math.ceil(endsAt - S.t - 1e-7);
    return { phase: 'legacy', remainingSeconds, endsAt,
      reason: `${names}仍在起效，预计 ${observationTime(remainingSeconds)}后药效消退，再观察循环稳定 ${minutes} 分钟` };
  }
  if (!circulationStable(S, pressure)) {
    return { phase: 'unstable', remainingSeconds: CIRCULATION_OBSERVATION,
      reason: `撤除循环支持后，需有自主循环、收缩压 ≥${CIRCULATION_MIN_SYSTOLIC} mmHg 且平均动脉压 ≥${CIRCULATION_MIN_MAP} mmHg。当前 ${pressure.sys}/${pressure.dia} mmHg，平均动脉压 ${pressure.map} mmHg，达标后重新观察 ${minutes} 分钟` };
  }
  // 0.2 秒的模拟步长可能在观察窗口的边界留下舍入误差。
  const elapsed = Math.max(0, S.t - (S.circulationStableSince ?? S.t));
  const remainingSeconds = Math.max(0, Math.ceil(CIRCULATION_OBSERVATION - elapsed - 1e-7));
  if (!remainingSeconds) return { phase: 'complete', remainingSeconds };
  return { phase: 'observing', remainingSeconds,
    reason: `撤除循环支持后需连续稳定 ${minutes} 分钟，观察还需 ${observationTime(remainingSeconds)}` };
}

function assessAkiDischarge(S, add, observationDeadlines) {
  if (ADVANCED.active(S, 'crrt')) return;
  const minutes = AKI_OBSERVATION / 60;

  const { measured, spontaneous, weight } = akiUrineRates(S);
  const observation = S.akiObservation;
  const canObserveMild = canObserveMildOliguria(S, spontaneous);
  if (spontaneous == null) add('需复核尿量与体重，评估自身尿量', false);
  else if (spontaneous < AKI_URINE_TARGET && !canObserveMild) {
    const stimulated = (drugInducedDiuresis(S) > 0 || S.glu > 12) && measured - spontaneous * weight >= 1;
    const assistance = stimulated ? '，读数受利尿或渗透性利尿影响' : '';
    const severe = spontaneous < AKI_SEVERE_OLIGURIA;
    const reason = severe
      ? `自身尿量低于 ${AKI_SEVERE_OLIGURIA} mL/kg/h（约 ${r2(AKI_SEVERE_OLIGURIA * weight)} mL/h）`
      : '自身尿量偏低，需在循环及代谢稳定、肌酐达标后留观';
    add(`尿量 ${r2(measured)} mL/h${assistance}，${reason}`, severe);
  }

  const samples = observation?.samples ?? [];
  const dialysisStoppedAt = akiDialysisStoppedAt(S);
  const nadir = Math.min(...samples.filter(sample =>
    S.cr >= akiCreatinineAlertLevel(dialysisStoppedAt, sample.t, sample.cr)).map(sample => sample.cr));
  if (Number.isFinite(nadir)) {
    add(`肾功能观察期间肌酐回升（${Math.round(nadir)} → ${Math.round(S.cr)} µmol/L），需继续复查趋势`, false);
  }

  const standardSince = spontaneous >= AKI_URINE_TARGET ? observation?.urineStableSince ?? S.t : S.t;
  const mild = observation?.mildOliguria;
  const mildSince = canObserveMild && mild && !akiObservationWorsened(mild, spontaneous, S.cr) ? mild.since : S.t;
  const since = Math.max(samples[0]?.t ?? S.t, Math.min(standardSince, mildSince));
  const endsAt = since + AKI_OBSERVATION;
  if ((spontaneous >= AKI_URINE_TARGET || canObserveMild) && S.t < endsAt - 1e-7) {
    const phase = S.advancedCare?.crrt?.stoppedAt === dialysisStoppedAt ? 'CRRT 撤除后'
      : S.dialysisUntil >= 0 ? '透析后' : S.tags?.includes('aki') ? '急性肾损伤' : '肾功能';
    const remaining = observationTime(Math.ceil(endsAt - S.t - 1e-7));
    add(`${phase}需连续留观 ${minutes} 个模拟分钟，还需 ${remaining}，复评自身尿量与肌酐趋势`, false);
    observationDeadlines.push(endsAt);
  }
}

function dischargeCheck(S) {
  const b = bp(S);
  const bad = [];
  const major = [];
  function issue(reason, isMajor = true) {
    if (isMajor) major.push(reason);
    return reason;
  }
  function add(reason, isMajor) {
    bad.push(issue(reason, isMajor));
  }
  const tags = S.tags ?? [];
  const opioid = S.opioidTox || tags.includes('opioid');
  const lowSodium = tags.includes('hypona');
  const hyperosmolar = tags.includes('hhs');
  const observationDeadlines = S.cas?.observations?.(S).map(window => window.endsAt) ?? [];
  if (!S.delivered && Number.isFinite(S.deliveryStartedAt)) {
    const deliveryEndsAt = S.deliveryStartedAt + DELIVERY_DURATION;
    if (S.t + 1e-7 < deliveryEndsAt) observationDeadlines.push(deliveryEndsAt);
  }
  for (const reason of ADVANCED.dischargeBlockers(S)) add(reason, true);
  if (PE_INTERVENTION.active(S)) add('肺动脉导管取栓进行中', true);
  if (S.rhythm !== 'sinus' && !CARDIAC_EMERGENCIES?.hasControlledRhythm(S)) add('心律异常', true);
  if (b.sys < CIRCULATION_MIN_SYSTOLIC) add(`收缩压 ${b.sys}`, b.sys < 80 || b.map < CIRCULATION_MIN_MAP);
  const minHr = S.cas?.minDischargeHR ?? 50;
  const heartRateTarget = `${minHr}–119 次/分`;
  const hr = Math.round(S.hr);
  if (!Number.isFinite(S.hr)) bad.push('需复测心率');
  else if (hr < minHr || hr >= 120) add(`心率 ${hr} 次/分，出院目标 ${heartRateTarget}`, hr < 45 || hr > 130);
  if (!Number.isFinite(S.spo2) || isArrest(S)) bad.push('需确认室内空气下 SpO₂ ≥94%');
  else if (S.spo2 < 94) add(`SpO₂ ${S.spo2.toFixed(1)}%，出院目标为室内空气下 ≥94%`, S.spo2 < 90);
  if (S.vent) add('仍需机械通气', true);
  else if (S.fio2 > 0.21 || S.o2) {
    add('仍在吸氧，需评估室内空气血氧', roomAirSaturation(S) < 90);
  }
  else if (!ADVANCED.hasEcmo(S) && S.hadOxygenSupport) {
    const endsAt = S.roomAirStableSince == null ? null : S.roomAirStableSince + ROOM_AIR_OBSERVATION;
    if (endsAt == null || S.t + 1e-7 < endsAt) {
      if (ADVANCED.hadEcmo(S)) bad.push('撤除 ECMO 后，需确认自主换气与室内空气血氧稳定至少 5 分钟');
      else bad.push('撤除呼吸支持后，室内空气血氧需稳定至少 5 分钟');
      if (endsAt != null) observationDeadlines.push(endsAt);
    }
  }
  const circulationObservation = assessCirculationObservation(S, b);
  if (pumpRate(S, 'nicardipine') > 0) add('仍在持续静脉泵入尼卡地平，需评估停泵后的血压', true);
  if (pumpRate(S, 'nitroprusside') > 0) add('仍在持续静脉泵入硝普钠，需评估停泵后的血压', true);
  if (pumpRate(S, 'esmolol') > 0) add('仍在持续静脉泵入艾司洛尔，需评估停泵后的心率和血压', true);
  if (circulationObservation?.reason) {
    const { phase, reason } = circulationObservation;
    add(reason, phase === 'active' || (phase === 'unstable' && b.map < CIRCULATION_MIN_MAP));
  }
  if (circulationObservation?.phase === 'observing') {
    observationDeadlines.push((S.circulationStableSince ?? S.t) + CIRCULATION_OBSERVATION);
  } else if (circulationObservation?.phase === 'legacy') {
    observationDeadlines.push(circulationObservation.endsAt);
  }
  const minRespirations = opioid ? 12 : 10;
  const respirations = Math.round(S.rr);
  if (!Number.isFinite(S.rr)) bad.push('需复测呼吸频率');
  else if (respirations < minRespirations || respirations > 22) {
    add(`呼吸 ${respirations} 次/分，出院目标 ${minRespirations}–22 次/分`, respirations < 8 || respirations > 35);
  }
  if (!Number.isFinite(S.temp)) bad.push('需复测体温');
  else if (S.temp < 36 || S.temp > 37.8) add(`体温 ${S.temp.toFixed(1)}℃（出院范围 36.0–37.8℃）`, temperatureStatus(S.temp) === 'crit');
  if (S.odsDamage) add('渗透性脱髓鞘', true);
  const sodiumObservationEndsAt = (S.naOvercorrectedAt ?? -Infinity) + SODIUM_RISK_OBSERVATION;
  if (S.t + 1e-7 < sodiumObservationEndsAt) {
    const remaining = observationTime(Math.ceil(sodiumObservationEndsAt - S.t - 1e-7));
    bad.push(`血钠 24 小时内纠正过快，需留观神经症状，还需 ${remaining}（模拟时间）`);
    observationDeadlines.push(sodiumObservationEndsAt);
  }
  if (S.naCorrection || S.na0 < 130) {
    const sodiumDoses = (S.pk ?? []).filter(p => p.eff?.na > 0 && Number.isFinite(p.t));
    const sodiumEffectEndsAt = Math.max(-Infinity, ...sodiumDoses.map(p => p.t + 30 * 60));
    if (S.t + 1e-7 < sodiumEffectEndsAt) {
      bad.push('最近补钠仍在起效，需复查血钠');
      observationDeadlines.push(sodiumEffectEndsAt);
    }
  }
  const minSodium = lowSodium ? 130 : 120;
  if (S.na < minSodium || ((lowSodium || hyperosmolar) && S.na > 145)) {
    const target = lowSodium || hyperosmolar ? `${minSodium}–145` : `≥${minSodium}`;
    add(`血钠 ${S.na.toFixed(1)} mmol/L，出院目标 ${target} mmol/L`, S.na < 120 || S.na >= 155);
  }
  if (S.hco3 < 14) add(`HCO₃ ${S.hco3.toFixed(1)}`, S.hco3 < 10);
  if (S.ph < 7.28) add(`pH ${S.ph.toFixed(2)}`, S.ph < 7.15);
  const lactate = Number.isFinite(S.lac) ? r1(S.lac) : null;
  if (lactate == null) bad.push('需复查乳酸');
  else if (lactate > DISCHARGE_LACTATE_MAX) {
    add(`乳酸 ${lactate.toFixed(1)} mmol/L，出院目标 ≤${DISCHARGE_LACTATE_MAX} mmol/L`, lactate >= DISCHARGE_LACTATE_MAJOR);
  }
  const potassium = Number.isFinite(S.k) ? r1(S.k) : null;
  if (potassium == null) bad.push(`血钾需复测，出院目标 ${potassiumTarget}`);
  else if (potassium < DISCHARGE_K_MIN || potassium > DISCHARGE_K_MAX) {
    add(`血钾 ${potassium.toFixed(1)} mmol/L，出院目标 ${potassiumTarget}`, potassium <= 2.5 || potassium > 6.5);
  }
  const { glucose, target: glucoseTarget, side: glucoseSide } = assessDischargeGlucose(S);
  if (glucose == null) bad.push(`血糖需复测，出院目标 ${glucoseTarget}`);
  else if (glucoseSide !== 0) {
    add(`血糖 ${glucose.toFixed(1)} mmol/L，出院目标 ${glucoseTarget}`, glucose < 3 || glucose >= 20);
  }
  const needsFullConsciousness = opioid || lowSodium || hyperosmolar;
  if (S.gcs < (needsFullConsciousness ? 15 : 13)) {
    const target = needsFullConsciousness ? '15 分（本病例要求意识完全恢复）' : '≥13 分';
    add(`意识 GCS ${S.gcs} 分，出院目标 ${target}`, S.gcs < 12);
  }
  if ((lowSodium || tags.includes('seizure')) && convulsionSigns(S)) add('仍有抽搐，可在「脑」面板复查', true);
  if (opioid) {
    const lastNaloxone = S.lastNaloxoneAt ?? (S.naloxoneUntil > 0 ? S.naloxoneUntil - 45 * 60 : -Infinity);
    const observationEnds = Math.max((Math.max(S.lastOpioidAt || 0, 0)) + 6 * 3600, lastNaloxone + 4 * 3600);
    if (S.t + 1e-7 < observationEnds) {
      bad.push(`阿片中毒观察还需 ${Math.ceil((observationEnds - S.t - 1e-7) / 60)} 分钟`);
      observationDeadlines.push(observationEnds);
    }
    if (S.paco2 > 50) add(`二氧化碳分压 ${Math.round(S.paco2)} mmHg`, S.paco2 >= 65);
  }
  if (S.dialysisUntil > S.t) {
    add('血液透析仍在进行，需在结束后复评肾功能', true);
    observationDeadlines.push(S.dialysisUntil);
  } else if (needsRenalObservation(S)) {
    assessAkiDischarge(S, add, observationDeadlines);
  }
  if (S.visibleDIC) bad.push(issue('DIC 伴多处弥漫性渗血'));
  if (hasAmnioticFluidEmbolism(S)) {
    if (afeVisibleBleeding(S)) add('产后仍有活动性出血', true);
    else if (!afeHemostasisStable(S)) add('复查血常规和凝血功能，确认产后止血稳定', S.hb < 70);
    const endsAt = (S.afeStableSince ?? S.t) + AFE_STABLE_SECONDS;
    if (!afeObservationReady(S)) add('产后需在自主氧合、灌注和止血达标后开始留观', false);
    else if (S.t + 1e-7 < endsAt) {
      add(`产后撤除急性支持后需连续稳定 10 分钟，还需 ${observationTime(Math.ceil(endsAt - S.t - 1e-7))}`, false);
      observationDeadlines.push(endsAt);
    }
  }
  if (S.cas?.extra) bad.push(...S.cas.extra(S, issue));
  const observationEndsAt = observationDeadlines.length ? Math.min(...observationDeadlines) : null;
  return { ok: bad.length === 0, reasons: [...new Set(bad)], majorReasons: [...new Set(major)],
    heartRateTarget, circulationObservation, observationEndsAt };
}

function signDischarge(S) {
  if (S.dischargeOutcome) return S.dischargeOutcome;
  if (S.death || S.discharged) return null;
  const { ok, reasons, majorReasons } = dischargeCheck(S);
  const status = ok ? 'normal' : majorReasons.length ? 'failed' : 'penalized';
  const outcome = { status, t: S.t, reasons, majorReasons };
  endCase(S, 'discharge', null, outcome);
  return outcome;
}

function convulsionSigns(S) {
  const activity = S.seizure || 0;
  const visibleThreshold = S.tags?.includes('hypona') ? 0.1 : 0.15;
  if (activity >= 0.6) return S.tags?.includes('seizure') ? '持续肢体抽搐，伴牙关紧闭' : '持续肢体抽搐';
  return activity > visibleThreshold ? '间断可见肢体抽动' : null;
}

function bedsideMentalSigns(S) {
  const signs = [];
  const movement = convulsionSigns(S);
  if (movement) signs.push({ name: '抽搐', finding: movement });
  if (S.gcs >= 3 && S.gcs < 8) {
    signs.push({ name: '昏迷', finding: '呼唤无应答，无法唤醒' });
  } else if (S.gcs >= 8 && S.gcs < 15) {
    // 模拟甲状腺危象与急性热损伤时可在床旁观察到的注意力和定向力变化。
    const thyroidCrisis = S.thyroidHeatDrive > 0.45;
    const thermalInjury = S.temp >= 40 && (S.heatstrokeDrive > 0 || S.env?.heat);
    if (!movement && S.gcs >= 9 && !S.env?.sleep && (thyroidCrisis || thermalInjury)) {
      signs.push({ name: '谵妄', finding: '可唤起，注意力难以维持，时间或地点定向混乱' });
    } else if (S.gcs < 12) {
      signs.push({ name: '意识障碍', finding: '唤醒困难或应答明显异常' });
    } else {
      signs.push({ name: '意识减退', finding: '反应迟钝，能应答' });
    }
  }
  return signs;
}

/* 与床旁读数使用同一精度。跨过监护阈值也需达到最小幅度，避免卡在阈值附近反复复评。 */
const CONDITION_REVIEW_METRICS = [
  { key: 'hr', label: '心率', unit: '次/分', read: S => S.hr, delta: 15, thresholds: [50, 121], edgeDelta: 3 },
  { key: 'rr', label: '呼吸频率', unit: '次/分', read: S => S.rr, delta: 5, thresholds: [8, 25], edgeDelta: 2 },
  { key: 'sys', label: '收缩压', unit: 'mmHg', read: S => bp(S).sys, delta: 15, thresholds: [CIRCULATION_MIN_SYSTOLIC], edgeDelta: 3 },
  { key: 'spo2', label: '血氧 SpO₂', unit: '%', read: pulseOximetry, delta: 4, thresholds: [92], edgeDelta: 2 },
  { key: 'temp', label: '体温', unit: '℃', read: S => S.temp, precision: 1, delta: 0.5, thresholds: [35, 39.5], edgeDelta: 0.2 },
  { key: 'gcs', label: 'GCS', unit: '分', read: S => S.gcs, delta: 2, thresholds: [12], edgeDelta: 1 },
  { key: 'k', label: '血钾', unit: 'mmol/L', read: S => S.k, precision: 1, delta: 0.5,
    thresholds: [DISCHARGE_K_MIN, DISCHARGE_K_MAX + 0.1], edgeDelta: 0.2 },
];
const CONDITION_REVIEW_RHYTHMS = { sinus: '窦性心律', vf: '心室颤动', asystole: '心静止', pea: '无脉电活动',
  ...CARDIAC_EMERGENCIES?.RHYTHM_LABELS };
const CONDITION_REVIEW_BLEEDING_SITES = [
  ['bleed', '上消化道出血'], ['trauma', '创伤出血'], ['ectopic', '盆腔出血'], ['spleen', '脾脏出血'],
];

function conditionReviewReading(S, metric) {
  const value = metric.read(S);
  if (!Number.isFinite(value)) return null;
  return metric.precision ? r1(value) : Math.round(value);
}

function conditionReviewBaseline(S) {
  const baseline = { rhythm: S.rhythm, ectopy: !!S.ventricularEctopy, convulsions: convulsionSigns(S), delivered: !!S.delivered,
    bleeding: {}, glu: monitoredGlucose(S) };
  for (const [site] of CONDITION_REVIEW_BLEEDING_SITES) baseline.bleeding[site] = S.bleedingSites?.[site] > 0;
  for (const metric of CONDITION_REVIEW_METRICS) baseline[metric.key] = conditionReviewReading(S, metric);
  return baseline;
}

function conditionReviewChange(S, baseline) {
  const previousRhythm = CONDITION_REVIEW_RHYTHMS[baseline.rhythm];
  const currentRhythm = CONDITION_REVIEW_RHYTHMS[S.rhythm];
  if (previousRhythm !== currentRhythm) return `心律 ${previousRhythm ?? '未记录'} → ${currentRhythm ?? '未记录'}`;
  if (!!S.ventricularEctopy !== !!baseline.ectopy) return S.ventricularEctopy ? '监护出现室性早搏' : '监护未再见室性早搏';
  const convulsions = convulsionSigns(S);
  if (convulsions !== baseline.convulsions) {
    return `抽搐征象 ${baseline.convulsions ?? '未见抽搐'} → ${convulsions ?? '未见抽搐'}`;
  }
  if (S.delivered && !baseline.delivered) return '分娩已完成，胎盘已娩出，进入产后观察';
  for (const [site, label] of CONDITION_REVIEW_BLEEDING_SITES) {
    const active = S.bleedingSites?.[site] > 0;
    if (active !== baseline.bleeding[site]) {
      return `${label} ${active ? '未见活动性出血 → 活动性出血' : '活动性出血 → 已止血'}`;
    }
  }

  const glucose = monitoredGlucose(S), startGlucose = baseline.glu;
  if (glucose !== startGlucose) {
    const hasDka = usesDkaGlucoseTarget(S);
    const side = glucoseTargetSide(glucose, hasDka);
    const startSide = glucoseTargetSide(startGlucose, hasDka);
    if (side !== startSide || r1(Math.abs(glucose - startGlucose)) >= 2) {
      const before = startGlucose == null ? '缺测' : `${startGlucose.toFixed(1)} mmol/L`;
      const current = glucose == null ? '缺测' : `${glucose.toFixed(1)} mmol/L`;
      let result = `血糖 ${before} → ${current}`;
      if (side === 0 && startSide !== 0) result += `，进入本病例目标范围（${glucoseDischargeTarget(hasDka, true)}）`;
      if (startSide === 0 && side) result += `，偏离本病例目标范围（${glucoseDischargeTarget(hasDka, true)}）`;
      return result;
    }
  }

  for (const metric of CONDITION_REVIEW_METRICS) {
    const start = baseline[metric.key], current = conditionReviewReading(S, metric);
    if (start == null || current == null || start === current) continue;
    const absoluteChange = Math.abs(current - start);
    const difference = metric.precision ? r1(absoluteChange) : absoluteChange;
    const crossedThreshold = difference >= metric.edgeDelta &&
      metric.thresholds.some(threshold => (start < threshold) !== (current < threshold));
    if (difference >= metric.delta || crossedThreshold) {
      const digits = metric.precision ?? 0;
      return `${metric.label} ${start.toFixed(digits)} → ${current.toFixed(digits)} ${metric.unit}`;
    }
  }
  return null;
}

/* --- 主动听诊、开检验 --- */
function lungFindings(S) {
  const sounds = [];
  const cholinergic = (1 - (S.acheActivity ?? 1)) * (1 - (S.muscarinicBlock ?? 0));
  const airway = S.airwayResistance || 0;
  const inhalationInjury = S.tags?.includes('burn');
  const congestion = DIAGNOSTICS.pulmonaryCongestionGrade(S.lungWater);
  if (congestion) sounds.push(['', '肺底少量湿啰音', '双肺中下部湿啰音', '多肺区较多湿啰音'][congestion]);
  if (cholinergic >= 0.25) sounds.push('痰鸣音');
  if ((!inhalationInjury || S.tags?.includes('asthma')) && airway >= 0.30) {
    sounds.push(airway >= 0.65 ? '广泛哮鸣音' : '散在哮鸣音');
  }
  const breathSound = (S.rr < 8 || (!S.vent && inhalationInjury && airway >= 0.55)) ? '呼吸音减弱' : '呼吸音可闻';
  const bilateral = sounds.length ? `${breathSound}，伴${sounds.join('、')}` : breathSound;
  /* 现有气胸病例设定为左侧，减压后残余气胸仍可使该侧呼吸音减弱。 */
  const left = S.tensionPTX >= 0.65 ? '呼吸音消失' : S.tensionPTX > 0 ? '呼吸音减弱' : bilateral;
  return { t: S.t, left, right: bilateral };
}

function lungRows({ left, right }) {
  const makeRow = (label, value) => ({ label, value, ...(value === '呼吸音可闻' ? {} : { flag: '异常' }) });
  return [makeRow('左肺', left), makeRow('右肺', right)];
}

function auscultate(S) {
  const result = lungFindings(S);
  S.lungExam = { latest: result, previous: S.lungExam?.latest ?? null };
  const report = appendReport(S, { type: 'lungs', kind: 'exam', name: EXAMS.lungs.name,
    rows: lungRows(result), sampledAt: S.t, reportedAt: S.t });
  S.log.push([fmt(S.t), `双肺听诊 · 左肺${result.left}；右肺${result.right}`, 'info', S.t, report.id]);
  return result;
}

function examine(S, type) {
  if (!Object.hasOwn(EXAMS, type)) return null;
  if (type === 'central_pulse' && !S.running) return null;
  if (type === 'lungs') {
    auscultate(S);
    return S.diagnosticReports.at(-1);
  }
  const exam = EXAMS[type];
  const generator = root.CASEGEN || (typeof module !== 'undefined' && module.exports ? require('./generator.js') : null);
  const report = appendReport(S, { type, kind: 'exam', name: exam.reportName || exam.name,
    ...DIAGNOSTICS.bedside(S, type, { bp, hasPulse, bedsideMentalSigns, afeVisibleBleeding, vascularTone: generator?.vascularTone }),
    sampledAt: S.t, reportedAt: S.t });
  if (type === 'central_pulse') {
    const present = !!report.values.centralPulse;
    S.centralPulseCheck = { t: report.sampledAt, rhythm: S.rhythm, present };
    S.log.push([fmt(S.t), `${report.name} · ${report.rows[0].value}`, present ? 'info' : 'bad', S.t, report.id]);
  } else {
    S.log.push([fmt(S.t), `${report.name} · 已记录查体`, 'info', S.t, report.id]);
  }
  return report;
}

const CXR_RECEIPT = `${TESTS.cxr.name} 结果已出`;
const CXR_UNRECORDED = '旧版存档未保留本次影像所见。';

function lungWaterFindings(lungWater) {
  if (!Number.isFinite(lungWater)) return '肺水肿征象未记录。';
  return ['双肺未见明显肺水肿征象。', '双肺间质纹理增多，符合轻度肺淤血或间质性水肿表现。',
    '双肺中下野间质影增多，符合肺淤血表现。', '双肺门周围可见较广泛的片状模糊影，符合肺水肿表现。'
  ][DIAGNOSTICS.pulmonaryCongestionGrade(lungWater)];
}

function pulmonaryInfiltrate(S) {
  return S.pulmonaryInfiltrate ?? Math.max(S.infection || 0, S.cas?.init?.infection || 0);
}

function chestXrayFindings(S) {
  let pleuralFindings = '未见胸腔积气。';
  /* 模拟中的气胸发生在左侧，针刺减压后可残留积气。 */
  if (!Number.isFinite(S.tensionPTX)) pleuralFindings = '胸腔积气征象未记录。';
  else if (S.tensionPTX >= 0.65) pleuralFindings = '左侧胸腔积气，左肺明显受压。';
  else if (S.tensionPTX >= 0.20) pleuralFindings = '左侧胸腔积气，左肺部分受压。';
  else if (S.tensionPTX > 0) pleuralFindings = '左侧少量胸腔积气。';
  /* 当前感染性休克模块的已建模感染源在肺部。 */
  const lungInfectionCase = S.tags?.includes('sepsis') || S.afTrigger === 'infection';
  const parenchymalFindings = lungInfectionCase && pulmonaryInfiltrate(S) >= 0.35
    ? '肺野可见局灶斑片状实变影，需结合感染线索。' : '未见明确局灶实变影。';
  return lungWaterFindings(S.lungWater) + pleuralFindings + parenchymalFindings;
}

function chestXrayReports(S) {
  return S.xrayReports?.slice() ?? [];
}

function restoreChestXrayReports(S) {
  const reports = S.xrayReports ??= [];
  for (const report of reports) Object.freeze(report);
  if (S.tests?.cxr?.sample) Object.freeze(S.tests.cxr.sample);
  if (reports.length) return;

  /* 旧版只保存最后一份胸片回报时的生理快照，缺少采集时间和气胸指标。 */
  const legacy = S.labSnap?.cxr;
  const reportedAt = Number.isFinite(legacy?.t) ? legacy.t : null;
  const legacyFindings = Number.isFinite(legacy?.s?.lungWater)
    ? '根据旧版回报时保存的肺水数据，' + lungWaterFindings(legacy.s.lungWater) + '旧版快照未记录胸腔积气征象。'
    : CXR_UNRECORDED;
  const receipts = (S.log || []).filter(row => row[1] === CXR_RECEIPT && !row[4]);
  let matching = [];
  if (reportedAt != null) {
    matching = receipts.filter(row => row[3] === reportedAt);
    if (!matching.length) matching = receipts.filter(row => row[3] == null && row[0] === fmt(reportedAt));
  }
  const legacyReceipt = matching.length === 1 ? matching[0] : null;
  function append(time, findings) {
    const id = `cxr-legacy-${reports.length + 1}`;
    reports.push(Object.freeze({ id, sampledAt: null, reportedAt: time, findings }));
    return id;
  }
  for (const row of receipts) {
    row[4] = row === legacyReceipt ? append(reportedAt, legacyFindings)
      : append(Number.isFinite(row[3]) ? row[3] : null, CXR_UNRECORDED);
  }
  if (legacy && !legacyReceipt) append(reportedAt, legacyFindings);
  else if (!reports.length && S.tests?.cxr?.done) append(null, CXR_UNRECORDED);
}

function testSample(S, id) {
  const sample = snapshot(S);
  if (id === 'cbc') {
    sample.wbc = Number.isFinite(S.wbc) ? r1(S.wbc) : null;
    sample.plt = Number.isFinite(S.plt) ? Math.round(S.plt) : null;
  }
  const test = TESTS[id];
  const rows = test.reportKind === 'ecg' ? DIAGNOSTICS.ecgSample(S, id, sample) : test.group === 'imaging'
    ? DIAGNOSTICS.imagingRows(S, id, sample) : DIAGNOSTICS.targetedSample(S, id, sample, { acetaminophenExposure, heparinActivity, coagulation, dicFactorDeficit });
  return { t: S.t, s: sample, name: test.name, fields: test.fields, rows };
}

function freezeReport(report) {
  // 旧版血常规已保存采样值，但血红蛋白行缺少异常标记。
  if (report.type === 'cbc' && Number.isFinite(report.values?.hb)) {
    const hb = DIAGNOSTICS.valueRow('hb', report.values.hb);
    const original = report.rows?.find(row => row.label === hb.label);
    if (original && !original.flag && hb.flag) {
      report = { ...report, rows: report.rows.map(row => row === original ? { ...row, flag: hb.flag } : row) };
    }
  }
  if (report.values) Object.freeze(report.values);
  for (const row of report.rows || []) Object.freeze(row);
  Object.freeze(report.rows);
  return Object.freeze(report);
}

function appendReport(S, data) {
  const reports = S.diagnosticReports ??= [];
  const report = freezeReport({ id: `report-${reports.length + 1}`, ...data });
  reports.push(report);
  return report;
}

function archiveXray(S, report) {
  appendReport(S, { ...report, type: 'cxr', kind: 'imaging', name: TESTS.cxr.name,
    rows: [{ label: '影像所见', value: report.findings }] });
}

function archiveTest(S, type, sample) {
  const test = TESTS[type];
  const kind = test.reportKind ?? (test.group === 'imaging' ? 'imaging' : 'lab');
  const fields = Array.isArray(sample.fields) ? sample.fields.filter(field => test.fields.includes(field)) : test.fields;
  const rows = sample.rows ?? (kind === 'ecg' ? DIAGNOSTICS.ecgRows(sample.s, type) : DIAGNOSTICS.labRows(type, sample.s, fields));
  const values = {};
  for (const field of fields) {
    if (Number.isFinite(sample.s[field])) values[field] = sample.s[field];
  }
  if (type === 'hcg' || type === 'pelvicus') {
    for (const field of ['pregnant', 'gestationalWeeks']) {
      if (Number.isFinite(sample.s[field])) values[field] = sample.s[field];
    }
  }
  const sampledAt = sample.sampledAtKnown !== false && Number.isFinite(sample.reportedAt) && Number.isFinite(sample.t) ? sample.t : null;
  const reportedAt = sample.reportedAt ?? sample.t ?? null;
  return appendReport(S, { type, kind, name: test.name, sampledAt, reportedAt, rows, values });
}

function restoreDiagnosticReports(S) {
  const reports = S.diagnosticReports ??= [];
  reports.forEach((report, index) => { reports[index] = freezeReport(report); });
  restoreChestXrayReports(S);
  const archivedFilms = new Set(reports.filter(report => report.type === 'cxr').map(report => report.id));
  for (const report of S.xrayReports) {
    if (!archivedFilms.has(report.id)) archiveXray(S, report);
  }
  const archivedTypes = new Set(reports.map(report => report.type));
  if (!archivedTypes.has('lungs')) {
    for (const sample of [S.lungExam?.previous, S.lungExam?.latest]) {
      if (!sample) continue;
      appendReport(S, { type: 'lungs', kind: 'exam', name: EXAMS.lungs.name,
        rows: lungRows(sample), sampledAt: sample.t, reportedAt: sample.t });
    }
  }
  for (const type of Object.keys(S.labSnap || {})) {
    if (!Object.hasOwn(TESTS, type) || archivedTypes.has(type)) continue;
    for (const sample of [S.labPrevious?.[type], S.labSnap[type]]) {
      if (sample?.s) archiveTest(S, type, sample);
    }
  }
}

function reports(S, type) {
  return (S.diagnosticReports || []).filter(report => !type || type === report.type)
    .sort((a, b) => (a.reportedAt ?? -1) - (b.reportedAt ?? -1));
}

function getReport(S, id) {
  return S.diagnosticReports?.find(report => report.id === id) ?? null;
}

function knownResults(S) {
  const known = {};
  for (const report of S.diagnosticReports || []) {
    const { sampledAt, reportedAt, id: reportId } = report;
    const observedAt = sampledAt ?? reportedAt ?? -1;
    for (const [field, value] of Object.entries(report.values || {})) {
      if (!Number.isFinite(value)) continue;
      const previous = known[field];
      const previousAt = previous?.sampledAt ?? previous?.reportedAt ?? -1;
      if (observedAt < previousAt ||
          (observedAt === previousAt && (reportedAt ?? -1) < (previous?.reportedAt ?? -1))) continue;
      known[field] = { value, sampledAt, reportedAt, reportId };
    }
  }
  return known;
}

function orderTest(S, id) {
  if (!Object.hasOwn(TESTS, id)) return null;
  const T = TESTS[id];
  const current = S.tests[id];
  if (current && !current.done) return current.readyAt;
  if ((T.visible && !T.visible(S)) || (T.canOrder && !T.canOrder(S))) return null;
  const readyAt = S.t + T.min * 60;
  const sample = id === 'cxr' ? Object.freeze({ sampledAt: S.t, findings: chestXrayFindings(S) }) : testSample(S, id);
  S.cost += T.cost;
  S.tests[id] = { readyAt, done: false, sample };
  S.log.push([fmt(S.t), `开出 ${T.name}（${T.min} 分钟后出结果）`, 'info', S.t, null, true]);
  return readyAt;
}

function pollTests(S) {
  for (const [id, order] of Object.entries(S.tests)) {
    if (order.done || S.t < order.readyAt || !Object.hasOwn(TESTS, id)) continue;
    let reportId;
    if (id === 'cxr') {
      if (!S.xrayReports?.length) restoreChestXrayReports(S);
      const films = S.xrayReports;
      const sample = order.sample ?? { sampledAt: null, findings: CXR_UNRECORDED };
      const report = Object.freeze({ id: `cxr-${films.length + 1}`, ...sample, reportedAt: S.t });
      films.push(report);
      archiveXray(S, report);
      reportId = report.id;
    } else {
      S.labSnap ??= {};
      S.labPrevious ??= {};
      const sample = order.sample ?? testSample(S, id);
      /* 旧存档中的待出报告只保留了预计回报时间。 */
      if (!order.sample) sample.sampledAtKnown = false;
      sample.reportedAt = S.t;
      if (S.labSnap[id]?.s) S.labPrevious[id] = S.labSnap[id];
      S.labSnap[id] = sample;
      reportId = archiveTest(S, id, sample).id;
    }
    order.done = true;
    delete order.sample;
    S.log.push([fmt(S.t), `${TESTS[id].name} 结果已出`, 'good', S.t, reportId]);
  }
}

function testValue(S, id) {
  if (id === 'cxr') return S.xrayReports?.at(-1) ?? null;
  return Object.hasOwn(TESTS, id) ? S.labSnap?.[id]?.s ?? null : null;
}

function snapshot(S) {
  const b = bp(S);
  return {
    hr: Math.round(S.hr), sys: b.sys, dia: b.dia, map: b.map,
    rr: Math.round(S.rr), spo2: pulseOximetry(S), temp: Number.isFinite(S.temp) ? r1(S.temp) : null, gcs: S.gcs,
    k: r1(S.k), na: Math.round(S.na), cl: Math.round(S.cl), ca: r2(S.ca),
    ph: r2(S.ph), paco2: Math.round(S.paco2), pao2: Math.round(S.pao2),
    oxygenModelVersion: 2,
    hco3: Math.round(S.hco3), lac: r1(S.lac), glu: r1(S.glu),
    cr: Math.round(S.cr), bun: r1(S.bun), hb: Math.round(S.hb),
    uo: S.uo, uoHourly: r2(S.uo * 60), rhythm: S.rhythm, vent: !!S.vent, ef: Math.round((S.cEff || S.contractility) * 100),
    /* v0.3 新增可读量 */
    sao2: Math.round(S.sao2 * 100), do2: Math.round(S.do2), co: r2(S.co),
    shunt: r2(S.shunt), fio2: r2(S.fio2 == null ? 0.21 : S.fio2),
    lungWater: r2(S.lungWater), interstitium: r1(S.interstitium),
    pvr: r1(S.pvr), ache: r2(S.acheActivity), gsh: r2(S.gsh), napqi: r1(S.napqi),
    hepato: r2(S.hepatotox), icp: r2(S.icp), gfr: Math.round(S.gfr || 0),
  };
}

const fmt = s => {
  const m = Math.floor(s / 60); const hh = Math.floor(m / 60); const mm = m % 60;
  return String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0');
};

const REALISM_BONUS = Object.freeze({
  points: 15,
  names: Object.freeze({ insurance: '医保与自付', signedDischarge: '真实出院', noPause: '禁用暂停' }),
});

const MENTOR_DEDUCTION_POINTS = 6;

function scoreBreakdown(S) {
  const base = 100;
  const items = [];
  let subtotal = base;
  function add(label, delta) {
    subtotal += delta;
    if (delta !== 0) items.push({ label, delta });
  }

  add('心脏骤停', -(S.arrests || 0) * 22);
  const dischargeStatus = S.dischargeOutcome?.status;
  if (S.discharged && dischargeStatus !== 'penalized') add('出院用时奖励', Math.max(0, 25 - (S.t / 60) / 6));
  if (dischargeStatus === 'penalized') add('出院条件未达标', -30);
  if (dischargeStatus === 'failed') add('出院存在重大问题', -base);
  if (S.death) add('死亡结局', -45);

  for (const { reason, count, points } of S.actionDeductions || []) {
    const repeats = count > 1 ? `，${count} 次` : '';
    add(`处置扣分（${reason}${repeats}）`, -points);
  }

  // 急诊首诊过去会记录不可见的点评。继续旧床位时也只计入公开的处置依据。
  const penalties = (S.intake?.difficulty ?? caseDifficulty(S)) >= 6 ? 0 : +(S.penalties || 0);
  const penaltyDelta = -penalties * MENTOR_DEDUCTION_POINTS;
  subtotal += penaltyDelta;
  if (penaltyDelta !== 0) {
    if (Number.isSafeInteger(penalties) && penalties > 0) {
      let remaining = penalties;
      const reasons = new Map();
      for (const entry of Array.isArray(S.penaltyReasons) ? S.penaltyReasons : []) {
        if (remaining === 0) break;
        if (typeof entry?.label !== 'string' || !Number.isInteger(entry.count) || entry.count <= 0) continue;
        const label = entry.label.trim();
        if (!label) continue;
        const count = Math.min(entry.count, remaining);
        reasons.set(label, (reasons.get(label) || 0) + count);
        remaining -= count;
      }
      for (const [label, count] of reasons) {
        items.push({ label: `带教扣分（${label}，${count} 次）`, delta: -count * MENTOR_DEDUCTION_POINTS });
      }
      if (remaining > 0) {
        items.push({ label: `带教扣分（未记录原因，${remaining} 次）`, delta: -remaining * MENTOR_DEDUCTION_POINTS });
      }
    } else {
      items.push({ label: '带教扣分', delta: penaltyDelta });
    }
  }

  const costAssessment = S.insuranceActive && !S.cas?.exploration ? FINANCE.budgetAssessment(FINANCE.costSummary(S)) : null;
  if (costAssessment && costAssessment.points > 0) {
    // 先结算临床分的上限，及时出院的溢出奖励不会抵消费用扣分。
    if (subtotal > base) add('100 分封顶', base - subtotal);
    add('家庭自付预算', -costAssessment.points);
  }
  const rounded = Math.round(subtotal);
  if (Number.isFinite(subtotal) && rounded !== subtotal) {
    items.push({ label: '四舍五入', delta: rounded - subtotal });
  }
  const clinicalScore = Math.max(0, Math.min(base, rounded));
  if (rounded > base) items.push({ label: '100 分封顶', delta: clinicalScore - rounded });
  if (rounded < 0) items.push({ label: '0 分保底', delta: clinicalScore - rounded });

  let realismBonus = 0;
  if ((S.discharged || S.death) && dischargeStatus !== 'failed' && !S.cas?.exploration && Array.isArray(S.realismBonusRules)) {
    for (const [key, name] of Object.entries(REALISM_BONUS.names)) {
      if (!S.realismBonusRules.includes(key)) continue;
      items.push({ label: `现实模式加分（${name}）`, delta: REALISM_BONUS.points });
      realismBonus += REALISM_BONUS.points;
    }
  }
  return { base, items, costAssessment, score: clinicalScore + realismBonus, maxScore: base + realismBonus };
}

function finalScore(S) {
  return scoreBreakdown(S).score;
}

const API = {
  MENTOR_DEDUCTION_POINTS, hasPulse, isArrest, DEFIB_ENERGIES, setDefibEnergy, defibChargeSeconds, defibChargeStart, defibChargeRemaining,
  setIdentity(p) { IDENTITY = p || null; }, CASES, DRUGS, ACTIONS, TESTS, DELIVERY_DURATION, create, restorePatient, tick, give, acetaminophenExposure, setEnv, finalScore, scoreBreakdown, bp, snapshot,
              medicationOrder, orderMedication, accessState, accessOptions, startAccess, accessRemaining,
              REALISM_BONUS, ventilatorSettings, setVentilatorSettings, setVentilatorFlow, oxygenSettings, setOxygenFlow,
              ADVANCED_DEVICES: ADVANCED.DEVICES, advancedDevice, advancedDeviceAction, advancedDeviceReadings, ttmStartBlocker, vaEcmoReadings, iabpStartBlocker,
              tpeStartBlocker: ADVANCED.tpeStartBlocker, tpeResumeBlocker, dialysisStartBlocker, stopDialysis,
              getTpeStatus: S => advancedDevice(S, 'tpe'), startTpe: S => advancedDeviceAction(S, 'tpe', true),
              pauseTpe: S => advancedDeviceAction(S, 'tpe', 'trial'), resumeTpe: S => advancedDeviceAction(S, 'tpe', 'restore'),
              stopTpe: S => advancedDeviceAction(S, 'tpe', false),
              advancedDeviceCost: S => S.deviceCost || 0, advancedDischargeBlockers: ADVANCED.dischargeBlockers,
              eegReading: ADVANCED.eegReading, aorticBypassIndicated, aorticBypassReady, aorticPerfusionStable,
              dischargeCheck, signDischarge, glucoseDischargeTarget, glucoseReviewStatus, potassiumTarget, renalDischargeLimits,
              convulsionSigns, bedsideMentalSigns, conditionReviewBaseline, conditionReviewChange,
              EXAMS, EXAM_GROUPS, TEST_GROUPS, examine, reports, getReport, knownResults, craniotomyAssessment, ercpAssessment,
              auscultate, orderTest, pollTests, testValue, chestXrayReports, restoreChestXrayReports,
              computeMap, fmt, endCase, deathAttribution, setBleedingRate, restoreBleeding, caseDifficulty, allowsRiskyActions, procedureRisk, procedureRetryBlock, resolveProcedure,
              benzodiazepineExposure, restoreBenzodiazepines, lavageAssessment, stopLavage, temperatureStatus, surfaceTemperatureBlocker, restoreTemperature, infusionDetails, infusionProgress, formattedBloodOrVolume, drugActivity, infusedDrugActivity: drugActivity,
              stopInfusion, insulinActivity, triggerVf,
               pumpRate, pumpOrder, pumpEffect, pumpDelivery, pausePump, stopPump, finishPumps, finishCaseCare, drugPrice, restoreDrugCost,
               coagulation, heparinActivity, dicFactorDeficit, afeVisibleBleeding, activeCirculationSupport,
              hill, computePh, computePcwp, effectiveDeadSpace, roomAirSaturation, restoreCardiorespiratory, restoreDischargeObservation };
if (typeof module !== 'undefined' && module.exports) module.exports = { ...API, lactateReadings };
root.LIFE = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);







