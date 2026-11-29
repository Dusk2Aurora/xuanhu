/* 急诊心律病例、床旁处置及模拟观察目标。 */
(function (root) {
'use strict';

const RHYTHM_LABELS = Object.freeze({
  af: '心房颤动', avnrt: '房室结折返性心动过速', complete_block: '三度房室传导阻滞',
  monomorphic_vt: '单形性室性心动过速', pulseless_vt: '单形性室性心动过速',
});
const OBSERVATION_SECONDS = 5 * 60;
const RECENT_PULSE = 120;
const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));

function isArrest(S) {
  return S.rhythm === 'vf' || S.rhythm === 'asystole' || S.rhythm === 'pea' || S.rhythm === 'pulseless_vt';
}

function hasPulse(S) { return !isArrest(S); }

function afTriggerActive(S) {
  if (S.afTrigger === 'volume') return S.vol < 4.22;
  if (S.afTrigger === 'infection') return S.infection > 0.20 || S.temp > 37.8;
  return false;
}

function pressureStable(S, pressure) {
  return pressure.sys >= 90 && pressure.map >= 65 && S.gcs >= 13;
}

function hasControlledRhythm(S) {
  return (S.rhythm === 'af' && S.tags.includes('atrialFibrillationRvr') && S.hr <= 110 && !afTriggerActive(S)) ||
    (S.rhythm === 'complete_block' && S.tags.includes('completeHeartBlock') && !!S.paced);
}

function rhythmSettled(S, pressure) {
  if (!pressureStable(S, pressure) || S.hr < 50 || S.hr > 110) return false;
  return S.rhythm === 'sinus' || hasControlledRhythm(S);
}

function hasRepeatEcg(S) {
  return S.cardiacStableSince != null && S.diagnosticReports?.some(report => report.type === 'ecg' &&
    report.sampledAt >= S.cardiacStableSince);
}

function observation(S) {
  if (S.cardiacStableSince == null) return null;
  const endsAt = S.cardiacStableSince + OBSERVATION_SECONDS;
  return S.t < endsAt - 1e-7 ? { endsAt, reason: '心律及灌注稳定后留观' } : null;
}

function followUp(S, issue) {
  const reasons = [];
  if (S.cardiacStableSince == null || observation(S)) {
    reasons.push(issue('维持心律及灌注稳定并留观 5 个模拟分钟', false));
  }
  if (!hasRepeatEcg(S)) reasons.push(issue('病情稳定后需复查十二导联心电图', false));
  return reasons;
}

function rate(S) {
  const baseline = S.ventricularRate;
  const adenosine = S.t < (S.adenosineBlockUntil ?? -Infinity);
  switch (S.rhythm) {
    case 'af': {
      const rateControl = Math.min(0, S.mod.hr || 0) * 2.2;
      const triggerDrive = S.afTrigger === 'infection' ? 40 * S.infection + 5 * Math.max(0, S.temp - 37.4)
        : afTriggerActive(S) ? 24 : 0;
      return clamp((baseline ?? 146) + triggerDrive + rateControl - (adenosine ? 45 : 0), 40, 210);
    }
    case 'avnrt':
      return (baseline ?? 180) - (S.t < (S.vagalSlowUntil ?? -Infinity) ? 22 : 0) - (adenosine ? 35 : 0);
    case 'complete_block':
      return S.paced ? 70 : clamp((baseline ?? 33) + Math.min(0, S.mod.hr || 0) * 0.2, 20, 48);
    case 'monomorphic_vt':
    case 'pulseless_vt':
      return baseline ?? 190;
    default:
      return null;
  }
}

function ventricularFilling(S) {
  switch (S.rhythm) {
    case 'af': return clamp(0.80 - (S.hr - 100) * 0.0055, 0.38, 0.88);
    case 'avnrt': return clamp(0.58 - (S.hr - 165) * 0.007 - (S.avnrtUnstable ? 0.19 : 0), 0.23, 0.65);
    case 'complete_block': return S.paced ? 0.94 : 0.88;
    case 'monomorphic_vt': return clamp(0.39 - (S.hr - 165) * 0.004 + (S.vtFillingReserve || 0), 0.22, 0.55);
    default: return 1;
  }
}

function advance(S, dtSec, { bp, drugActivity, restoreSinusRhythm, triggerPulselessVt, refreshCardiacCirculation, fmt }) {
  if (!S.tags.some(tag => CARDIAC_TAGS.has(tag))) return;
  if (S.afRelapseAt != null && S.t >= S.afRelapseAt) {
    S.afRelapseAt = null;
    if (S.rhythm === 'sinus' && afTriggerActive(S)) {
      S.rhythm = 'af';
      refreshCardiacCirculation(S);
      S.log.push([fmt(S.t), '快速不规则心律复发，复评灌注和可能诱因。', 'warn', S.t]);
    }
  }
  const pressure = bp(S);
  if (S.rhythm === 'monomorphic_vt') {
    if (pressure.map >= 65 && drugActivity(S, 'amiodarone') >= 0.82 &&
        S.pk.some(order => order.id === 'amiodarone' && order.infusionMinutes &&
          S.t >= order.t + 0.9 * order.infusionMinutes * 60)) {
      restoreSinusRhythm(S, 58);
      S.log.push([fmt(S.t), '抗心律失常输注后室速终止，复查心电及循环。', 'good', S.t]);
    } else {
      S.vtHypoperfusionSeconds = pressure.map < 60 ? (S.vtHypoperfusionSeconds || 0) + dtSec : 0;
      if (S.vtHypoperfusionSeconds >= 75) triggerPulselessVt(S);
    }
  }

  const rhythmAndPerfusionStable = rhythmSettled(S, bp(S));
  S.cardiacStableSince = rhythmAndPerfusionStable ? (S.cardiacStableSince ?? S.t) : null;
  if (!rhythmAndPerfusionStable && S.cardiologyHandoffAt != null) {
    S.cardiologyHandoffAt = null;
    S.cardiologyDisposition = null;
    S.log.push([fmt(S.t), '灌注或心律状态变化，暂缓转运并重新评估。', 'warn', S.t]);
  }
}

function medication(S, id, dose, { restoreSinusRhythm, refreshCardiacCirculation, fmt, deductActionScore }) {
  if (id === 'atropine' && S.rhythm === 'complete_block') {
    S.log.push([fmt(S.t), '阿托品对当前逸搏心室率改善有限，严密复评灌注并准备起搏。', 'warn', S.t]);
  }
  if (id !== 'adenosine') return;
  if (S.rhythm === 'avnrt') {
    const firstDose = (S.adenosineAvnrtDoses || 0) === 0;
    if (dose >= 6) S.adenosineAvnrtDoses = (S.adenosineAvnrtDoses || 0) + 1;
    if (dose >= 12 || (dose >= 6 && !S.adenosineFirstDoseResistant)) {
      restoreSinusRhythm(S, 65);
      S.log.push([fmt(S.t), '腺苷短暂中断折返，心动过速终止并恢复窦性心律。', 'good', S.t]);
    } else {
      S.adenosineBlockUntil = S.t + 8;
      refreshCardiacCirculation(S);
      const response = dose < 6 ? '剂量不足，复查节律。' :
        firstDose ? '首剂后心动过速持续，重新评估节律和灌注。' : '仍未终止心动过速，重新评估后续处置。';
      S.log.push([fmt(S.t), `腺苷使心室率短暂下降。${response}`, 'warn', S.t]);
    }
  } else if (S.rhythm === 'af') {
    S.adenosineBlockUntil = S.t + 8;
    refreshCardiacCirculation(S);
    deductActionScore(S, 3, '腺苷仅短暂减慢房室传导，房颤持续。');
  } else if (S.rhythm === 'complete_block' || S.rhythm === 'pulseless_vt') {
    deductActionScore(S, 4, '腺苷无相应适应证，当前心律未改善。');
  } else if (S.rhythm === 'monomorphic_vt') {
    S.log.push([fmt(S.t), '腺苷后宽 QRS 心动过速持续，复评脉搏与灌注。', 'warn', S.t]);
  }
}

function actions({ hasPulse, bp, restoreSinusRhythm, refreshCardiacCirculation, updateCirculation, appendReport,
  allowsRiskyActions, deductActionScore }) {
  const log = (S, message, severity = 'warn') => S.log.push(['操作', message, severity, S.t]);
  return {
    check_pulse: {
      name: '检查中央脉搏', cost: 0,
      desc: '触查颈动脉或股动脉，区分自主脉搏与按压产生的波动。',
      apply(S) {
        if (!S.running) return;
        const present = hasPulse(S);
        const pressure = bp(S);
        const result = present ? (pressure.map < 65 ? '可触及，微弱' : '可触及') : '未触及自主搏动';
        const report = appendReport(S, { type:'central_pulse', kind:'exam', name:'中央脉搏',
          rows:[{ label:'中央脉搏', value:result, ...(!present || pressure.map < 65 ? { flag:'异常' } : {}) }],
          values:{ centralPulse: Number(present) }, sampledAt:S.t, reportedAt:S.t });
        S.centralPulseCheck = { t:S.t, rhythm:S.rhythm, present };
        S.log.push(['操作', `中央脉搏 · ${result}`, present ? 'info' : 'bad', S.t, report.id]);
      },
    },
    valsalva: {
      name: '改良 Valsalva 动作', cost: 0,
      desc: '血流动力学稳定、能配合的规则窄 QRS 心动过速，可尝试迷走神经动作。',
      apply(S) {
        if (!S.running) return;
        if (S.rhythm !== 'avnrt' || !pressureStable(S, bp(S))) {
          log(S, '当前病情不适合改良 Valsalva 动作，请复评节律、意识和灌注。');
          return;
        }
        if (S.valsalvaAt != null) { log(S, '本次迷走动作后心动过速仍持续，评估下一步处置。'); return; }
        S.valsalvaAt = S.t;
        if (S.valsalvaResistant) {
          S.vagalSlowUntil = S.t + 8;
          refreshCardiacCirculation(S);
          log(S, '短暂减速，规则心动过速持续。');
        } else {
          restoreSinusRhythm(S, 65);
          log(S, '改良 Valsalva 动作后心动过速终止，恢复窦性心律。', 'good');
        }
      },
    },
    cardioversion: {
      name: '同步电复律', cost: 0,
      desc: '用于有自主脉搏的心动过速。确认同步识别，复律后立即复评中央脉搏、血压及节律。',
      apply(S) {
        if (!S.running) return;
        const tachyarrhythmia = S.rhythm === 'af' || S.rhythm === 'avnrt' || S.rhythm === 'monomorphic_vt';
        const organized = tachyarrhythmia || S.rhythm === 'sinus' || S.rhythm === 'complete_block' || S.rhythm === 'pulseless_vt';
        if (!organized || !(S.hr > 0)) {
          log(S, '同步模式未识别可用的 R 波，电击未释放。请复查节律和脉搏。');
          return;
        }
        const manualOverride = allowsRiskyActions(S);
        if (!hasPulse(S) && !manualOverride) {
          log(S, '同步复律已暂停。未触及自主脉搏时应启动心脏骤停处置。');
          return;
        }
        if (!tachyarrhythmia && !manualOverride) {
          log(S, '同步复律已暂停，当前节律无相应适应证。');
          return;
        }
        if (S.rhythm === 'af' && pressureStable(S, bp(S)) && afTriggerActive(S) && !manualOverride) {
          log(S, '当前仍有灌注。请评估可能诱因及处理后的心室率。');
          return;
        }
        if (S.t - Math.max(S.lastCardioversionAt ?? -Infinity, S.lastDefibrillationAt ?? -Infinity) < 10) {
          log(S, '复律仪正在重新充电。');
          return;
        }
        S.lastCardioversionAt = S.t;
        if (!hasPulse(S)) {
          deductActionScore(S, 5, '失去自主脉搏时误用同步模式，当前复苏未成功。立即按压并切换非同步除颤。', 'bad');
          return;
        }
        if (!tachyarrhythmia) {
          S.inappropriateShockUntil = Math.max(S.inappropriateShockUntil || 0, S.t + 60);
          S.sv = Math.max(8, S.sv * 0.90);
          updateCirculation(S);
          deductActionScore(S, 4, '无指征同步电击后心肌收缩暂时减弱，请复评灌注。', 'bad');
          return;
        }
        restoreSinusRhythm(S, S.rhythm === 'monomorphic_vt' ? 58 : 65);
        log(S, '同步电复律完成，恢复窦性心律。请复评中央脉搏、血压及节律。', 'good');
        if (afTriggerActive(S)) S.afRelapseAt = S.t + 45;
      },
    },
    cardiology_handoff: {
      name: '心内科接管 / 转入心电监护', cost: 0,
      desc: '三度房室传导阻滞起搏或室速终止后，确认中央脉搏、复查心电并留观，完成监护交接。',
      apply(S) {
        if (!S.running) return;
        const heartBlock = S.tags.includes('completeHeartBlock');
        const ventricularTachycardia = S.tags.includes('monomorphicVt');
        if (!heartBlock && !ventricularTachycardia) { log(S, '本操作用于三度房室传导阻滞或室速处置后的监护交接。'); return; }
        if (S.cardiologyHandoffAt != null) { log(S, '心内科已接管，等待确认转科。', 'info'); return; }
        if (S.cardiacStableSince == null || observation(S) || !hasRepeatEcg(S) || !rhythmSettled(S, bp(S))) {
          log(S, '接管前需维持心律及灌注稳定并留观，复查十二导联心电图。');
          return;
        }
        const pulse = S.centralPulseCheck;
        if (!pulse?.present || pulse.rhythm !== S.rhythm ||
            pulse.t < (heartBlock ? S.pacingStartedAt : S.cardiacStableSince) || S.t - pulse.t > RECENT_PULSE) {
          log(S, heartBlock ? '请重新检查中央脉搏，确认起搏伴有效机械夺获。' : '请重新检查中央脉搏，确认自主循环持续。');
          return;
        }
        S.cardiologyHandoffAt = S.t;
        S.cardiologyDisposition = heartBlock ? 'cardiology' : 'cardiac_monitoring';
        log(S, heartBlock ? '心内科已接管。维持临时起搏和转运监护，继续评估永久起搏。'
          : '心内科已接管，转入持续心电监护并评估室速病因及复发风险。', 'good');
      },
    },
  };
}

const base = { since:9, minDifficulty:6, standalone:true, observation };
const af = {
  ...base, id:'atrialFibrillationRvr', tag:'atrialFibrillationRvr', name:'快速心房颤动', ageRange:[54, 79], weight:1.4,
  chief:'持续心悸、乏力约 50 分钟', chiefMinutesBefore:50,
  init:{ rhythm:'af', hr:146, ventricularRate:146, sv:38, rr:19, vol:4.55, lac:1.5 },
  history:[[50, '患者自述', '突然出现心悸，感觉心跳忽快忽慢，伴乏力。'],
    [12, '院前交接', '触诊脉搏间隔不规则，患者意识清楚。']],
  goal:['确认心律、评估血流动力学是否稳定','控制心室率，寻找并处理可逆诱因','复查心电并留观，交代后续卒中风险评估'],
  hint:'快速且不规则的脉搏应结合十二导联判断心律。先评估血压和灌注，再决定限速、纠正诱因或同步电复律。',
  check(S, issue) {
    const reasons = followUp(S, issue);
    if (afTriggerActive(S)) reasons.push(issue(S.afTrigger === 'volume' ? '容量不足诱因尚未纠正' : '发热与促发因素尚未稳定'));
    if (S.rhythm === 'af' && S.hr > 110) reasons.push(issue('房颤心室率尚未控制在 110 次/分以内'));
    return reasons;
  },
};

const avnrt = {
  ...base, id:'avnrt', tag:'avnrt', name:'房室结折返性心动过速', ageRange:[19, 64], weight:1.15,
  chief:'突发规则心悸 30 分钟', chiefMinutesBefore:30,
  init:{ rhythm:'avnrt', hr:179, ventricularRate:179, vol:4.95, sv:39, rr:18, lac:1.3 },
  history:[[30, '患者自述', '心跳在数秒内骤然加快，此前有过类似的骤起、骤停。'],
    [10, '院前交接', '脉搏很快但间隔规则，尚能完整交谈。']],
  goal:['判断规则窄 QRS 心动过速和灌注状态','稳定时评估迷走动作或腺苷，低灌注时尽快复律','复查心电并留观'],
  hint:'规则、突发的快速心律需先判断 QRS 宽度及灌注。稳定时可从改良 Valsalva 动作开始。',
  personalize(init, rnd) {
    init.valsalvaResistant = rnd() < 0.66;
    init.adenosineFirstDoseResistant = rnd() < 0.28;
  },
  check(S, issue) { return followUp(S, issue); },
};

const completeBlock = {
  ...base, id:'completeHeartBlock', tag:'completeHeartBlock', name:'三度房室传导阻滞', ageRange:[60, 83], weight:0.55,
  chief:'头晕伴近乎晕厥约 35 分钟', chiefMinutesBefore:35,
  init:{ rhythm:'complete_block', hr:33, ventricularRate:33, atrialRate:82, sv:62, svr:20, vol:4.77, rr:17, lac:2.2 },
  history:[[35, '患者自述', '站立时眼前发黑，坐下后仍乏力、头晕。'],
    [10, '院前交接', '脉搏明显缓慢，能回答问题，末梢皮肤偏凉。']],
  goal:['用心电图区分心房与心室节律','临时起搏后确认电及机械夺获，持续监测灌注','在持续监护下由心内科接管，评估永久起搏'],
  hint:'缓慢心室率伴低灌注时，检查房室传导并尽早准备起搏。复查心电与中央脉搏，判断是否有有效夺获。',
  personalize(init, rnd) { init.atrialRate = 78 + Math.floor(rnd() * 12); },
  check(S, issue) {
    const reasons = followUp(S, issue);
    if (!S.paced) reasons.push(issue('严重传导阻滞尚无可靠起搏支持'));
    if (S.cardiologyHandoffAt == null) reasons.push(issue('需完成心内科接管后方可结束急诊留观'));
    return reasons;
  },
};

const vt = {
  ...base, id:'monomorphicVt', tag:'monomorphicVt', name:'单形性室性心动过速', ageRange:[49, 81], weight:0.5,
  chief:'突发心悸、胸部不适和头晕约 20 分钟', chiefMinutesBefore:20,
  init:{ rhythm:'monomorphic_vt', hr:188, ventricularRate:188, sv:18, contractility:0.85, svr:16, rr:23, lac:2.2 },
  history:[[20, '家属转述', '突然诉胸部不适，随后脸色苍白、头晕。'],
    [4, '院前交接', '心电监护出现持续规则宽 QRS 心动过速，患者勉强能应答。'],
    [null, '既往病历与用药记录', '有陈旧心肌梗死病史。', 'medications']],
  goal:['结合宽 QRS 节律和中央脉搏判断是否为心脏骤停','有脉低灌注时同步复律，失脉时按压并非同步除颤','复评自主循环，复查心电并留观后转入持续监护'],
  hint:'规则宽 QRS 心动过速需立即检查中央脉搏。根据是否有自主循环和灌注是否充分选择急救处置。',
  check(S, issue) {
    const reasons = followUp(S, issue);
    if (S.rhythm === 'sinus' && (!S.centralPulseCheck?.present ||
        S.centralPulseCheck.rhythm !== 'sinus' || S.centralPulseCheck.t < S.cardiacStableSince)) {
      reasons.push(issue('处置后需复查中央脉搏，确认自主循环', false));
    }
    if (S.cardiologyHandoffAt == null) reasons.push(issue('需转入持续心电监护后方可结束急诊留观'));
    return reasons;
  },
};

const modules = [af, avnrt, completeBlock, vt];
const CARDIAC_TAGS = new Set(modules.map(module => module.tag));

function presentation(module, seed) {
  const branch = (Number(seed) >>> 0) % 4;
  if (module.id === af.id && branch === 1) {
    return { ...module, chief:'发热、咳嗽约 2 天，心悸约 50 分钟',
      init:{ ...module.init, afTrigger:'infection', infection:0.43, temp:38.5, wbc:14.2, rr:23, hr:148,
        ventricularRate:124, svr:19, vol:4.65, pulmonaryInfiltrate:0.54 },
      history:[[2880, '患者自述', '先出现咳嗽、咳黄痰和发热，今天开始持续心悸。'], ...module.history] };
  }
  if (module.id === af.id && branch === 3) {
    return { ...module, chief:'呕吐、饮水减少约 1 天，心悸约 50 分钟',
      init:{ ...module.init, afTrigger:'volume', vol:3.96, hr:154, ventricularRate:130, svr:17.7 },
      history:[[1440, '患者自述', '近一天反复呕吐、饮水少，尿量减少。'], ...module.history] };
  }
  if (module.id === avnrt.id && branch === 3) {
    return { ...module, init:{ ...module.init, avnrtUnstable:true, hr:195, ventricularRate:195, svr:14.5 },
      history:[[30, '患者自述', '心跳骤然加快，继而站立不稳、眼前发黑。'],
        [5, '院前交接', '脉搏极快且规则，手脚凉，交谈时反应变慢。']] };
  }
  if (module.id === vt.id && branch % 2 === 1) {
    return { ...module, chief:'突发晕厥，呼唤无反应约 1 分钟', chiefMinutesBefore:1,
      init:{ ...module.init, rhythm:'pulseless_vt', sv:0, rr:0, gcs:3, preArrestSv:56 },
      history:[module.history[0], [1, '院前交接', '刚失去意识，无正常呼吸，监护上仍见规则的宽 QRS 电活动。'], module.history[2]] };
  }
  if (module.id === vt.id && branch === 0) {
    return { ...module,
      init:{ ...module.init, hr:166, ventricularRate:166, vtFillingReserve:0.095, vol:4.83, svr:18.7, rr:19, lac:1.5 },
      history:[module.history[0], [4, '院前交接', '监护发现持续规则宽 QRS 心动过速，患者意识清楚，能完整作答。'], module.history[2]] };
  }
  return module;
}

const API = { RHYTHM_LABELS, isArrest, hasPulse, modules, presentation, actions, medication, advance, rate, ventricularFilling, hasControlledRhythm };
if (typeof module !== 'undefined' && module.exports) module.exports = API;
root.CARDIAC_EMERGENCIES = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);
