/* 冠脉急症的专用病例、导管室路径与右室前负荷模型。病程和观察使用模拟时间。 */
(function (root) {
'use strict';

const NSTEMI = 'nstemi';
const INFERIOR_RV_MI = 'inferiorRvMi';
const ANGIOGRAPHY = 'coronary_angio';
const PCI_OBSERVATION_SECONDS = 15 * 60;
const TROPONIN_REPEAT_SECONDS = 30 * 60;
const TROPONIN_UPPER_LIMIT = 26;

const clamp = (value, lower, upper) => Math.min(upper, Math.max(lower, value));
const hasTag = (S, tag) => S.tags?.includes(tag);
const isCoronaryCase = S => hasTag(S, NSTEMI) || hasTag(S, INFERIOR_RV_MI);
const evidence = (S, type, field) => S.diagnosticReports?.some(report =>
  report.type === type && report.values?.[field] > 0);

// 模拟采样间隔和变化量用于本病例，临床阈值随具体检测方法和路径变化。
function troponinTrendSamples(S) {
  const samples = (S.diagnosticReports || []).filter(report => report.type === 'troponin' &&
    Number.isFinite(report.sampledAt) && Number.isFinite(report.values?.troponin));
  for (const earlier of samples) {
    const later = samples.find(sample => sample.sampledAt - earlier.sampledAt >= TROPONIN_REPEAT_SECONDS - 1e-7 &&
      Math.max(earlier.values.troponin, sample.values.troponin) > TROPONIN_UPPER_LIMIT &&
      Math.abs(sample.values.troponin - earlier.values.troponin) >= 8);
    if (later) return [earlier, later];
  }
  return null;
}

const troponinTrend = S => troponinTrendSamples(S) != null;

// ACC/AHA 2025 ACS 指南 §3.1、§5.2、§6.1 https://doi.org/10.1161/CIR.0000000000001309
function angiographyBlocker(S) {
  if (evidence(S, 'ecg', 'inferiorStElevation') || evidence(S, 'ecg', 'acuteStElevation')) return '';
  if (hasTag(S, NSTEMI) && evidence(S, 'ecg', 'ischemicStDepression')) {
    if (S.reperfused || S.map < 65 || troponinTrend(S)) return '';
    return '循环尚稳定，请先比较按模拟间隔取得的两次肌钙蛋白，确立急性心肌损伤。';
  }
  return '请先取得提示急性心肌缺血的 12 导联心电图，评估冠脉造影指征。';
}

const canOrderAngiography = S => angiographyBlocker(S) === '';

function angiographyRows(S, sample) {
  const nstemi = hasTag(S, NSTEMI);
  const culprit = nstemi ? 1 : hasTag(S, INFERIOR_RV_MI) ? 2 : 3;
  const stenosis = S.reperfused ? 15 : nstemi ? 92 : 100;
  const flow = S.reperfused ? 3 : nstemi ? 2 : 0;
  Object.assign(sample, { coronaryCulprit:culprit, coronaryStenosis:stenosis, coronaryFlow:flow });
  return [
    { label:'罪犯血管', value:['', '左前降支中段', '右冠状动脉近段', '冠状动脉罪犯段'][culprit] },
    { label:S.reperfused ? '残余狭窄' : '罪犯病变', value:stenosis === 100 ? '血栓性完全闭塞' : `管腔狭窄约 ${stenosis}%`,
      ...(S.reperfused ? {} : { flag:'异常' }) },
    { label:'远端血流', value:`TIMI ${flow} 级${['，未见前向灌注', '', '，远端显影延迟', '，前向灌注恢复'][flow]}`,
      ...(flow < 3 ? { flag:'异常' } : {}) },
  ];
}

function nstemiAngiogram(S) {
  return S.diagnosticReports?.some(report => report.type === ANGIOGRAPHY &&
    report.values?.coronaryCulprit === 1 && report.values.coronaryStenosis >= 70 && report.values.coronaryFlow < 3);
}

function pciBlocker(S) {
  if (hasTag(S, NSTEMI) && nstemiAngiogram(S)) return '';
  const blocker = angiographyBlocker(S);
  if (blocker) return blocker;
  if (hasTag(S, NSTEMI)) return '请先完成冠状动脉造影，明确适合介入的罪犯病变。';
  return '';
}

function applyPci(S, resolveProcedure, action, appendReport) {
  if (!isCoronaryCase(S)) return false;
  if (S.reperfused) {
    S.log.push(['操作', '冠脉已再通，继续术后观察', 'info', S.t]);
    return true;
  }
  const blocker = pciBlocker(S);
  if (blocker) {
    S.log.push(['操作', `PCI 未启动。${blocker}`, 'warn', S.t]);
    return true;
  }
  if (!resolveProcedure(S, 'pci', action.name, action.cost, 0.07, { essential:true }).ok) return true;

  if (hasTag(S, INFERIOR_RV_MI) && appendReport && !evidence(S, ANGIOGRAPHY, 'coronaryCulprit')) {
    const values = {};
    const rows = angiographyRows(S, values);
    const report = appendReport(S, { type:ANGIOGRAPHY, kind:'imaging', name:'急诊冠状动脉造影',
      sampledAt:S.t, reportedAt:S.t, values, rows });
    S.log.push(['操作', '急诊造影确认右冠状动脉近段闭塞', 'info', S.t, report.id, true]);
  }
  S.coronaryTroponinWashout = 14 * Math.max(S.stemi || 0, S.coronaryIschemia || 0);
  if (hasTag(S, NSTEMI)) S.coronaryIschemia *= 0.12;
  else S.stemi *= 0.14;
  S.reperfused = true;
  S.reperfusionAt = S.t;
  const culprit = hasTag(S, NSTEMI) ? '左前降支' : '右冠状动脉';
  S.log.push(['操作', `已开通${culprit}罪犯病变，前向血流恢复，继续监测灌注和心律`, 'good', S.t]);
  return true;
}

// RV 收缩障碍减小左室充盈。低容量或硝酸酯引起的静脉扩张会进一步减少回心血量。
// 大量补液时右室过度扩张和心室相互作用反而限制左室充盈。
// ESC 急性右心衰竭声明 https://doi.org/10.1002/ejhf.478
function rvFillingFactor(S, nitrateActivity = 0) {
  const injury = S.rvInfarct || 0;
  if (injury <= 0) return 1;
  const volume = clamp(S.vol - 4.40, -0.55, 0.25);
  const overload = Math.max(0, S.vol - 4.65);
  return clamp(1 - injury * (0.36 - 0.52 * volume + 0.85 * overload + 0.62 * nitrateActivity), 0.22, 1);
}

function rightAtrialPressureOffset(S) {
  return (S.rvInfarct || 0) * (10 + 8 * Math.max(0, S.vol - 4.40));
}

function pciObservation(S) {
  if (S.reperfusionAt == null) return null;
  const endsAt = S.reperfusionAt + PCI_OBSERVATION_SECONDS;
  return S.t < endsAt - 1e-7 ? { endsAt, reason:'PCI 后观察' } : null;
}

function careReasons(S, issue) {
  if (!S.reperfused) return [issue('罪犯冠脉尚未完成介入开通')];
  const reasons = [];
  if (pciObservation(S)) reasons.push('PCI 后观察未满 15 分钟（模拟）');
  if (S.map < 65) reasons.push('仍有低血压，需复评循环灌注');
  return reasons;
}

function decayWashout(S, minutes) {
  S.coronaryTroponinWashout = (S.coronaryTroponinWashout || 0) * Math.exp(-minutes / 19);
}

const nstemi = {
  id:NSTEMI, tag:NSTEMI, name:'非 ST 段抬高型心肌梗死（NSTEMI）',
  since:9, minDifficulty:6, weight:0.85, standalone:true, ageRange:[42, 84],
  comorbidities:['高血压', '血脂异常'],
  chief:'胸骨后压迫感反复发作 2 小时', chiefMinutesBefore:120,
  init:{ vol:4.45, hr:94, sv:62, svr:17, rr:19, pao2:93, paco2:36, spo2:97, lac:1.6,
    gcs:15, contractility:0.86, coronaryIschemia:0.36, troponin:15 },
  history:[
    [120, '患者自述', '步行上坡时胸骨后出现压迫感，停下休息后缓解。'],
    [35, '院前交接', '静坐时胸部不适再次出现，伴恶心和出汗，转运中仍反复发作。'],
    [null, '既往病历与用药记录', '有高血压和血脂异常。', 'medications'],
  ],
  goal:['结合心电图与肌钙蛋白动态识别急性心肌损伤','造影明确罪犯血管并完成 PCI','PCI 后监测灌注和心律'],
  hint:'尽快取得 12 导联心电图并复查高敏肌钙蛋白。评估出血风险，考虑阿司匹林及抗凝，尽快联系介入团队完成冠脉评估。循环不稳时紧急评估。',
  check(S, issue = reason => reason) {
    const reasons = careReasons(S, issue);
    if (!troponinTrend(S)) reasons.push('请比较有间隔的肌钙蛋白结果，记录急性心肌损伤的动态变化');
    return reasons;
  },
  observation:pciObservation,
  advance(S, minutes, E) {
    if (S.reperfused) {
      decayWashout(S, minutes);
      S.coronaryIschemia *= Math.exp(-minutes / 10);
      S.lactProd = 0.015;
      return;
    }
    const protectedFlow = 0.32 * (E?.drugActivity(S, 'aspirin') || 0) +
      0.38 * clamp(E?.heparinActivity(S) || 0, 0, 1);
    const growth = 0.0018 * (1 - protectedFlow + (S.map < 65 ? 0.55 : 0));
    S.coronaryIschemia = clamp(S.coronaryIschemia + growth * minutes, 0, 0.94);
    S.contractility = Math.max(0.54, 0.86 - 0.47 * (S.coronaryIschemia - 0.36));
    S.lactProd = 0.015 + 0.025 * S.coronaryIschemia;
  },
};

const inferiorRvMi = {
  id:INFERIOR_RV_MI, tag:INFERIOR_RV_MI, name:'下壁 ST 段抬高型心肌梗死伴右室受累',
  since:9, minDifficulty:6, weight:0.85, standalone:true, ageRange:[40, 84],
  comorbidities:['吸烟'],
  chief:'持续胸闷、上腹不适伴出冷汗 50 分钟', chiefMinutesBefore:50,
  init:{ vol:4.35, hr:64, sv:42, svr:20, rr:20, pao2:92, paco2:35, spo2:97, lac:2.7, gcs:15,
    contractility:0.96, stemi:0.54, rvInfarct:0.62, troponin:32, hrDrive:-30, svrDrive:2.5 },
  history:[
    [50, '患者自述', '休息时突然感到胸部压迫、上腹不适，伴恶心和出冷汗，症状持续。'],
    [18, '院前交接', '站立时头晕、险些晕倒，平卧后仍觉乏力。院前未闻明显肺部湿啰音。'],
  ],
  goal:['识别下壁心梗及右室受累','保护右室前负荷并尽快开通罪犯冠脉','PCI 后持续复评灌注与心律'],
  hint:'下壁导联抬高时尽快联系急诊 PCI，同时加做右胸导联。低血压时查看右室功能和淤血，按反应谨慎补液，留意硝酸酯引起的进一步血压下降。',
  check(S, issue = reason => reason) {
    const reasons = careReasons(S, issue);
    if (!(evidence(S, 'right_ecg', 'rightV4StElevation') || evidence(S, 'echo', 'rvHypokinesis'))) {
      reasons.push('请用右胸导联或床旁超声明确右室受累');
    }
    return reasons;
  },
  observation:pciObservation,
  advance(S, minutes) {
    if (S.reperfused) {
      decayWashout(S, minutes);
      S.rvInfarct = 0.22 + (S.rvInfarct - 0.22) * Math.exp(-minutes / 33);
    } else {
      const growth = 0.0016 * (S.map < 65 ? 1.7 : 1);
      S.stemi = Math.min(1, S.stemi + growth * minutes);
      S.rvInfarct = Math.min(1, S.rvInfarct + 1.2 * growth * minutes);
    }
    S.hrDrive = -30 * S.rvInfarct / 0.62;
    S.lactProd = 0.015 + (S.map < 65 ? 0.026 : 0.008) * S.rvInfarct;
  },
};

const api = {
  modules:[nstemi, inferiorRvMi], NSTEMI, INFERIOR_RV_MI, ANGIOGRAPHY,
  angiographyBlocker, canOrderAngiography, angiographyRows, pciBlocker, applyPci, troponinTrend, troponinTrendSamples,
  rvFillingFactor, rightAtrialPressureOffset, isCoronaryCase,
};
if (typeof module !== 'undefined' && module.exports) module.exports = api;
root.CORONARY_EMERGENCIES = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
