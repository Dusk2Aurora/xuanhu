/* 床旁检查、检验项目与报告所见。数值只从对应的模拟状态读取。 */
(function (root) {
'use strict';

const EMERGENCY_CASES = root.EMERGENCY_CASES || (typeof module !== 'undefined' && module.exports ? require('./emergency-cases.js') : null);
const ECG = root.LIFE_ECG || (typeof module !== 'undefined' && module.exports ? require('./ecg.js') : null);

const EXAM_GROUPS = [
  { id: 'neuro', name: '意识与神经' },
  { id: 'resp', name: '气道与呼吸' },
  { id: 'circ', name: '循环与灌注' },
  { id: 'abd', name: '腹部与泌尿' },
  { id: 'skin', name: '皮肤与外伤' },
];
const TEST_GROUPS = [
  { id: 'urgent', name: '快速床旁检查' },
  { id: 'blood', name: '常规化验' },
  { id: 'targeted', name: '定向化验' },
  { id: 'imaging', name: '影像与超声' },
];

const EXAMS = {
  neuro: { group: 'neuro', name: '意识与抽搐评估', desc: '评估意识水平，观察抽搐、痉挛与肢体活动。' },
  pupils: { group: 'neuro', name: '检查双侧瞳孔', desc: '比较两侧瞳孔大小与对光反应。' },
  airway: { group: 'resp', name: '观察气道与呼吸', desc: '观察胸廓起伏、呼吸频率及气道分泌物。' },
  lungs: { group: 'resp', name: '双肺听诊', desc: '比较双侧呼吸音与附加音。' },
  central_pulse: { group: 'circ', name: '检查中央脉搏', reportName: '中央脉搏', desc: '触查颈动脉或股动脉，区分自主脉搏与按压产生的波动。' },
  circulation: { group: 'circ', name: '循环与末梢灌注', desc: '检查脉搏、末梢灌注、颈静脉及心音，并复核模拟血管收缩驱动。' },
  bilateral_bp: { group: 'circ', name: '双臂血压', desc: '分侧记录上臂袖带血压，结合症状和脉搏复核分支灌注。' },
  legs: { group: 'circ', name: '比较双下肢', desc: '检查双下肢有无不对称肿胀、水肿或末梢灌注异常。' },
  abdomen: { group: 'abd', name: '腹部查体', desc: '检查腹部压痛及耻骨上区膨隆。' },
  urine: { group: 'abd', name: '复核导尿与尿量', desc: '留置导尿后记录当前尿量，结合膀胱充盈程度评估少尿。' },
  skin: { group: 'skin', name: '皮肤与伤口检查', desc: '观察皮色、皮肤湿度和外露伤口。' },
  temp: { group: 'skin', name: '测量体温', desc: '记录当时测得的体温。' },
};

const ABG_FIELDS = ['ph', 'paco2', 'pao2', 'hco3', 'lac', 'k'];

function penicillinSkinTestBlocker(S) {
  if (S.penicillinReaction || S.intake?.known?.some(fact => fact.section === 'allergies' && /青霉素|β-内酰胺/.test(fact.text))) {
    return '本床已有青霉素类过敏记录，应避用相关药物。';
  }
  if (S.anaphyl > 0.25) return '当前过敏反应尚未平稳，暂缓皮试。';
  return '';
}

function biliaryWorkupVisible(S) {
  const difficulty = S.intake?.difficulty ?? S.diff ?? S.cas?.diff;
  const version = S.cas?.genVersion ?? S.genVersion;
  return !S.cas?.exploration && difficulty === 7 && version >= root.CASEGEN?.BILIARY_PANCREATITIS_VERSION;
}

const TESTS = {
  penicillin_skin: { group: 'targeted', medicationOnly: true, name: '青霉素皮试', min: 20, cost: 10,
    fields: ['penicillinSkinPositive'], canOrder: S => !S.tests?.penicillin_skin && !penicillinSkinTestBlocker(S), unavailable: penicillinSkinTestBlocker },
  glucose: { group: 'urgent', name: '指尖血糖', min: 1, cost: 10, fields: ['glu'], desc: '快速筛查血糖异常，可复测变化。' },
  ketones: { group: 'urgent', name: '床旁血酮', min: 3, cost: 30, fields: ['ketoneBurden'], desc: '记录模拟的定性血酮结果，结合血糖、血气与渗透压鉴别。' },
  ecg: { group: 'urgent', reportKind: 'ecg', name: '12 导联心电图', min: 5, cost: 40,
    fields: ['ischemicStDepression', 'acuteStElevation', 'inferiorStElevation', 'ventricularEctopy'], desc: '记录节律、传导、QT 间期和 ST–T 改变。' },
  right_ecg: { group: 'urgent', reportKind: 'ecg', name: '右胸导联心电图', min: 3, cost: 40,
    fields: ['rightV4StElevation'], desc: '加做 V3R、V4R，评估右室受累。' },
  poct_abg: { group: 'urgent', name: '床旁快速血气', min: 2, cost: 350, fields: ABG_FIELDS, desc: '用床旁设备快速取得动脉血气，评估氧合、通气和酸碱状态。' },
  abg: { group: 'blood', name: '动脉血气', min: 8, cost: 120, fields: ABG_FIELDS, desc: '评估氧合、通气和酸碱状态。' },
  bmp: { group: 'blood', name: '电解质+肾功', min: 35, cost: 180, fields: ['k', 'na', 'cl', 'ca', 'cr', 'bun'], desc: '查电解质、肌酐和尿素氮。' },
  cbc: { group: 'blood', name: '血常规', min: 25, cost: 60, fields: ['hb', 'wbc', 'plt'], desc: '查血红蛋白、白细胞和血小板。' },
  lac: { group: 'blood', name: '乳酸', min: 10, cost: 50, fields: ['lac'], desc: '评估乳酸积累及复苏后的变化。' },
  coag: { group: 'targeted', name: '凝血功能', min: 25, cost: 110, fields: ['coag', 'inr', 'thrombinTime', 'fibrinogen', 'aptt', 'heparinAntiXa'], desc: '测凝血指数、INR、凝血酶时间和纤维蛋白原。可用 aPTT 和抗 Xa 观察普通肝素的抗凝效应。' },
  digoxin_level: { group: 'targeted', name: '游离地高辛浓度', min: 20, cost: 160, fields: ['digoxinLevel'], desc: '针对地高辛暴露，有助于解释缓慢心律、传导异常与高钾。' },
  methotrexate_level: { group: 'targeted', name: '甲氨蝶呤浓度（色谱）', min: 25, cost: 230, fields: ['mtxLevel'], desc: '结合输注至采样的间隔与肌酐评估延迟清除，可在酶解救援后复查。' },
  troponin: { group: 'targeted', name: '高敏肌钙蛋白 I', min: 30, cost: 170, fields: ['troponin'], desc: '评估心肌损伤，可复查采样比较变化。' },
  coox: { group: 'targeted', name: '血液共氧测定', min: 10, cost: 150, fields: ['cohb'], desc: '测碳氧血红蛋白，辅助评估一氧化碳暴露。' },
  cholinesterase: { group: 'targeted', name: '胆碱酯酶活性', min: 30, cost: 110, fields: ['ache'], desc: '评估胆碱酯酶受抑程度。' },
  apap: { group: 'targeted', name: '对乙酰氨基酚暴露筛查', min: 30, cost: 110, fields: [], desc: '查看模拟的暴露证据，结合肝损伤与凝血结果解读。' },
  thyroid: { group: 'targeted', name: '甲状腺功能', min: 45, cost: 145, fields: [], desc: '以模拟定性结果比较促甲状腺激素与游离甲状腺素。' },
  liver: { group: 'targeted', name: '肝功能与凝血趋势', min: 30, cost: 135, fields: ['hepato', 'coag'], desc: '观察模拟肝损伤及凝血随时间的变化。' },
  metabolism: { group: 'targeted', name: '血糖与渗透压评估', min: 20, cost: 90, fields: ['glu', 'anionGap', 'effectiveOsmolality', 'osmolality'], desc: '测血糖，并计算阴离子间隙、有效渗透压和总渗透压。' },
  lipase: { group: 'targeted', name: '胰脂肪酶', min: 30, cost: 90, fields: [], desc: '辅助评估持续上腹痛伴呕吐。' },
  hcg: { group: 'targeted', name: '血妊娠试验（β-hCG）', min: 20, cost: 75, fields: [], desc: '确认有无妊娠证据，必要时结合超声定位。' },
  cxr: { group: 'imaging', name: '床旁胸片', min: 15, cost: 90, fields: [], desc: '查看肺实质阴影、肺水肿及胸腔积气征象。' },
  lungus: { group: 'imaging', name: '床旁肺超声', min: 3, cost: 100, fields: [], desc: '观察肺滑动和 B 线，辅助辨别气胸与肺间质水肿。' },
  echo: { group: 'imaging', name: '床旁心脏超声', min: 5, cost: 150,
    fields: ['regionalWallMotionAbnormality', 'rvHypokinesis', 'rvDilation'], desc: '观察心包积液、心室大小和运动。' },
  coronary_angio: { group: 'imaging', name: '冠状动脉造影', min: 15, cost: 1650,
    fields: ['coronaryCulprit', 'coronaryStenosis', 'coronaryFlow'],
    desc: '经心内科评估后检查冠脉狭窄和远端血流。',
    canOrder: S => root.CORONARY_EMERGENCIES?.canOrderAngiography(S),
    unavailable: S => root.CORONARY_EMERGENCIES?.angiographyBlocker(S) || '请先完成急性冠脉综合征评估。' },
  fast: { group: 'imaging', name: '创伤床旁超声（FAST）', min: 5, cost: 150, fields: [], desc: '观察腹腔、盆腔有无游离液体。' },
  biliary_us: { group: 'imaging', name: '肝胆超声', min: 10, cost: 150, fields: ['gallbladderStone', 'bileDuctStone'],
    aliases: ['腹部超声', '胆道', '胆结石', '胆囊结石', '胆总管结石'],
    desc: '观察胆囊、胆总管和胆管扩张情况。', visible: biliaryWorkupVisible },
  cthead: { group: 'imaging', name: '头颅 CT 平扫', min: 8, cost: 360, fields: ['epiduralHematomaVolume'],
    desc: '急诊评估颅内出血和占位效应。报告时间为模拟值。' },
  ctpa: { group: 'imaging', name: 'CT 肺动脉造影', min: 30, cost: 650, fields: ['pulmonaryClotBurden'], desc: '检查肺动脉有无充盈缺损。' },
  aorta_cta: { group: 'imaging', name: '主动脉 CTA', min: 8, cost: 880, fields: ['ascendingAortaDissection', 'aorticArchInvolvement', 'descendingAortaDissection', 'descendingAortaMalperfusion'],
    desc: '急诊评估主动脉升段、弓部、降段及分支灌注。报告时间为模拟值。' },
  trauma_ct: { group: 'imaging', name: '创伤评估 CT（多部位）', min: 12, cost: 960, fields: ['bluntMultisystemTrauma'],
    desc: '初步复苏后评估多部位损伤，观察胸腹脏器、脊柱及骨盆。报告时间为模拟值。',
    canOrder: S => root.LIFE.hasPulse(S) && S.map >= 65 && S.spo2 >= 90 && S.tensionPTX <= 0.20,
    unavailable: '病情暂不适合转运做创伤 CT，请先处理呼吸和循环问题。' },
  pelvicus: { group: 'imaging', name: '妇产科盆腔超声', min: 15, cost: 130, fields: [], desc: '观察妊娠位置及盆腔游离液体。' },
  bladderus: { group: 'imaging', name: '床旁膀胱扫描', min: 3, cost: 75, fields: [], desc: '检查膀胱是否明显充盈。' },
};

const row = (label, value, flag) => flag ? { label, value, flag } : { label, value };
const abnormal = (label, value) => row(label, value, '异常');
const withTag = (S, tag) => S.tags?.includes(tag);
const pregnancyEvidence = S => withTag(S, 'ectopic') || withTag(S, 'preeclampsia');
const retention = S => withTag(S, 'bph') && !S.urineDrained;
const activeBleed = (S, site) => S.bleedingSites?.[site] > 0;
const recentHemostasis = (S, site) => Object.hasOwn(S.bleedingSites || {}, site) &&
  Number.isFinite(S.surgicalHemostasisAt) && S.t - S.surgicalHemostasisAt < 900;
const internalFluid = (S, site) => activeBleed(S, site) || recentHemostasis(S, site);
const cholinergic = S => (1 - (S.acheActivity ?? 1)) * (1 - (S.muscarinicBlock ?? 0));
const rounded = (n, digits = 0) => Number(n.toFixed(digits));

function bedside(S, type, E) {
  const values = {};
  let rows;
  switch (type) {
    case 'neuro': {
      values.gcs = S.gcs;
      const signs = E.bedsideMentalSigns(S);
      const movement = signs.find(sign => sign.name === '抽搐')?.finding;
      const mental = signs.find(sign => sign.name !== '抽搐');
      rows = [row('意识反应', mental?.finding ?? '清醒，可交流', mental && '异常'), row('GCS', S.gcs + ' 分'),
        row('肢体活动', movement || '检查时未见抽搐', movement && '异常')];
      if (E.hasPulse(S) && !movement) {
        if (S.ca <= 0.90) rows.push(abnormal('神经肌肉', '可见间歇性手足痉挛'));
        else if (S.ca >= 1.65 && S.gcs >= 13) rows.push(abnormal('神经肌肉', '双侧近端肢体抗阻力量减弱'));
      }
      break;
    }
    case 'pupils': {
      const antagonist = S.naloxoneUntil > S.t;
      const opioid = !antagonist && Math.max(S.opioidDepress || 0, (S._opioidTone || 0) / 4) >= 0.45;
      const miosis = opioid || cholinergic(S) >= 0.4;
      const brainCompression = S.hematoma > 0.25 && S.icp >= 0.6;
      values.anisocoria = brainCompression ? 1 : 0;
      const baseline = miosis ? '明显缩小' : '大小未见明显异常';
      rows = [row('左侧瞳孔', brainCompression ? '散大，对光反应迟钝' : baseline, (brainCompression || miosis) && '异常'),
        row('右侧瞳孔', baseline, miosis && '异常')];
      break;
    }
    case 'airway': {
      const obstruction = withTag(S, 'burn') && (S.burnAirwayResistance ?? S.airwayResistance) >= 0.45;
      const rate = rounded(S.rr);
      values.rr = rate;
      rows = [
        row('呼吸频率', rate + ' 次/分', (rate < 10 || rate >= 25) && '异常'),
        row('呼吸方式', S.vent ? '机械通气中' : obstruction ? '可闻吸气性喉鸣' :
          S.rr < 10 || S.vt < 250 ? '呼吸浅慢' : S.tensionPTX > 0.2 ? '左侧胸廓起伏减弱' :
          S.rr >= 25 ? '呼吸急促' : '胸廓起伏可见'),
        row('口咽分泌物', cholinergic(S) >= 0.25 ? '口腔分泌物明显增多' :
          withTag(S, 'burn') ? '口鼻周围可见烟灰' : '未见明显分泌物积聚'),
      ];
      break;
    }
    case 'central_pulse': {
      const present = E.hasPulse(S);
      const weak = E.bp(S).map < 65;
      const result = present ? (weak ? '可触及，微弱' : '可触及') : '未触及自主搏动';
      values.centralPulse = Number(present);
      rows = [row('中央脉搏', result, (!present || weak) && '异常')];
      break;
    }
    case 'circulation': {
      const { sys, dia, map } = E.bp(S);
      const perfused = E.hasPulse(S);
      if (perfused) Object.assign(values, { hr: rounded(S.hr), sys, dia, map });
      rows = [
        row('脉搏', perfused ? `${values.hr} 次/分${S.rhythm === 'af' ? '，节律不齐' : ''}` : '未触及有效脉搏', !perfused && '异常'),
        row('血压', perfused ? `${sys}/${dia} mmHg` : '无可用的脉搏血压', (!perfused || sys < 90) && '异常'),
        row('末梢灌注', !perfused ? '明显受损' : map < 65 ? '再充盈延迟，脉搏弱' : '再充盈无明显延迟', (!perfused || map < 65) && '异常'),
        row('颈静脉', S.tamponade >= 0.35 || S.tensionPTX >= 0.65 || S.rvInfarct >= 0.35 || (S.cvp >= 10 && S.vol >= 4)
          ? '可见充盈' : '未见明显怒张'),
        row('心音', S.tamponade >= 0.35 ? '心音低弱' : perfused ? '心音可闻' : '无有效心搏音'),
      ];
      const tone = E.vascularTone?.(S);
      if (tone) {
        values.svrDrive = tone.value;
        rows.push(row('血管张力评估', tone.text, !tone.controlled && '偏高'));
      }
      break;
    }
    case 'bilateral_bp': {
      if (!E.hasPulse(S)) {
        rows = [abnormal('双臂血压', '无可用的脉搏血压')];
        break;
      }
      Object.assign(values, EMERGENCY_CASES.bilateralPressure(S, E.bp(S)));
      const { leftSys, leftDia, rightSys, rightDia, armSysDifference } = values;
      rows = [row('左上臂', `${leftSys}/${leftDia} mmHg`), row('右上臂', `${rightSys}/${rightDia} mmHg`),
        row('双臂收缩压差', `${armSysDifference} mmHg`, armSysDifference > 20 && '异常'),
        row('结果说明', '双臂血压接近时，仍需结合症状及影像判断有无主动脉夹层。')];
      break;
    }
    case 'legs': {
      const right = withTag(S, 'pe') && S.clot >= 0.25;
      const edema = S.interstitium >= 12.5 || (withTag(S, 'aki') && S.renalFactor < 0.2) ||
        (withTag(S, 'preeclampsia') && !S.delivered);
      const perfused = E.hasPulse(S);
      const reduced = S.aorticLegMalperfusion >= 0.25 && perfused;
      if (perfused) values.rightFootPerfusionReduced = Number(reduced);
      rows = [row('双下肢对比', right ? '右下肢比左侧明显肿胀' : '未见明显不对称肿胀', right && '异常'),
        row('足部末梢灌注', reduced ? '右足偏凉，足背搏动较左侧弱' : perfused
          ? '左右足部灌注无明显差异' : '暂无可比较的脉搏', reduced && '异常'),
        row('水肿', edema ? '可见双侧下肢水肿' : '未见明显双侧水肿', edema && '异常')];
      break;
    }
    case 'abdomen': {
      const tender = [];
      if (withTag(S, 'pancreatitis')) tender.push('上腹部');
      if (activeBleed(S, 'spleen') || activeBleed(S, EMERGENCY_CASES.FALL_SITE)) tender.push('左上腹');
      if (activeBleed(S, 'ectopic')) tender.push('下腹部');
      if (retention(S)) tender.push('耻骨上区');
      rows = [row('压痛', S.gcs <= 8 ? '意识受损，压痛反应难以可靠评估' :
        tender.length ? tender.join('、') + '可见压痛' : '未引出明确局限性压痛',
      S.gcs > 8 && tender.length > 0 && '异常'),
      row('耻骨上区', retention(S) ? '膨隆，可触及充盈膀胱' : '未触及明显膀胱膨隆')];
      if (withTag(S, 'amnioticFluidEmbolism')) {
        const bleeding = E.afeVisibleBleeding(S);
        rows.push(row('产垫', bleeding ? '新鲜血迹持续增多' : '当前未见新鲜血迹明显增多', bleeding && '异常'));
      }
      break;
    }
    case 'urine': {
      if (!S.urineDrained || !Number.isFinite(S.uo)) {
        rows = [row('尿量', '尚无导尿监测读数')];
        break;
      }
      values.uoHourly = rounded(S.uo * 60, 1);
      rows = [valueRow('uoHourly', values.uoHourly)];
      if (S.weight > 0) {
        values.uoPerKg = rounded(S.uo * 60 / S.weight, 2);
        rows.push(valueRow('uoPerKg', values.uoPerKg));
      }
      break;
    }
    case 'skin': {
      const injuries = [];
      if (withTag(S, 'trauma')) injuries.push(activeBleed(S, 'trauma') && S.externalBleed
        ? '右大腿开放性伤口，仍可见活动性出血' : '右大腿开放性伤口，当前未见活动性外出血');
      if (withTag(S, 'burn')) injuries.push('可见烧伤创面，口鼻周围有烟灰');
      if (withTag(S, 'tbi')) injuries.push('左颞部可见外伤痕迹');
      const signs = [];
      if (S.hb < 95 || E.bp(S).map < 65) signs.push('面色苍白，末梢湿冷');
      if (S.infection >= 0.5 && E.bp(S).map < 65) signs.push('四肢皮肤呈花斑');
      if (S.hepatotox >= 0.45 && withTag(S, 'liver')) signs.push('巩膜与皮肤黄染');
      if (S.myxedemaSeverity >= 0.45 && S.temp < 36) signs.push('面部浮肿，皮肤干冷');
      if (cholinergic(S) >= 0.35 || S.glu < 3.9) signs.push('出汗');
      if (S.temp >= 39) signs.push('皮肤热');
      rows = [row('皮色与湿度', signs.join('；') || '未见明显异常', signs.length > 0 && '异常'),
        row('外露皮肤', injuries.join('；') || '未见明显外露伤口', injuries.length > 0 && '异常')];
      if (S.visibleDIC) rows.push(abnormal('穿刺点与黏膜', '可见多处持续渗血'));
      break;
    }
    case 'temp':
      values.temp = Number.isFinite(S.temp) ? rounded(S.temp, 1) : null;
      rows = [valueRow('temp', values.temp)];
      break;
  }
  return { values, rows };
}

const METRICS = {
  ph: ['pH', '', 7.35, 7.45],
  paco2: ['PaCO₂', 'mmHg', 35, 45],
  pao2: ['PaO₂', 'mmHg', 80],
  hco3: ['HCO₃⁻', 'mmol/L', 22, 26],
  lac: ['乳酸', 'mmol/L', null, 2],
  k: ['血钾', 'mmol/L', 3.5, 5.5],
  na: ['血钠', 'mmol/L', 135, 145],
  cl: ['血氯', 'mmol/L', 98, 107],
  ca: ['离子钙', 'mmol/L', 1.12, 1.32],
  cr: ['肌酐', 'µmol/L'],
  bun: ['尿素氮', 'mmol/L'],
  hb: ['血红蛋白', 'g/L', 120, 160],
  wbc: ['白细胞', '×10⁹/L', 4, 10],
  plt: ['血小板', '×10⁹/L', 100, 300],
  glu: ['血糖', 'mmol/L', 3.9],
  temp: ['体温', '℃', 36, 37.8],
  cohb: ['碳氧血红蛋白（COHb）', '%'],
  ache: ['胆碱酯酶相对活性', '（模拟值）', 0.75],
  coag: ['凝血功能指数', '（模拟值）', 0.8],
  inr: ['国际标准化比值（INR）', '', null, 1.2],
  thrombinTime: ['凝血酶时间（TT）', 's', null, 21],
  fibrinogen: ['纤维蛋白原', 'g/L', 1.7],
  aptt: ['活化部分凝血活酶时间（aPTT）', 's'],
  heparinAntiXa: ['抗 Xa 活性（普通肝素）', 'IU/mL'],
  digoxinLevel: ['游离地高辛', 'ng/mL', null, 2],
  mtxLevel: ['血浆甲氨蝶呤', 'µmol/L'],
  hepato: ['肝损伤指数', '（模拟值）', null, 0.25],
  troponin: ['高敏肌钙蛋白 I', 'ng/L（模拟值）', null, 26],
  anionGap: ['阴离子间隙（计算）', 'mmol/L'],
  effectiveOsmolality: ['有效渗透压（计算）', 'mOsm/kg'],
  osmolality: ['总渗透压（计算）', 'mOsm/kg'],
  uoHourly: ['当前尿流率（按小时折算）', 'mL/h'],
  uoPerKg: ['按体重折算', 'mL/kg/h'],
};

function valueRow(field, value) {
  const [label, unit, low, high] = METRICS[field];
  if (!Number.isFinite(value)) return row(label, '未记录');
  const flag = low != null && value < low ? '偏低' : high != null && value > high ? '偏高' : null;
  return row(label, unit ? value + ' ' + unit : String(value), flag);
}

function labRows(type, sample, fields = TESTS[type].fields) {
  const rows = fields.filter(field => Object.hasOwn(METRICS, field)).map(field => valueRow(field, sample[field]));
  if (type === 'abg' || type === 'poct_abg') {
    if (Number.isFinite(sample.fio2)) rows.unshift(row('采样时 FiO₂', rounded(sample.fio2 * 100) + '%'));
    if (sample.oxygenModelVersion == null) rows.push(row('氧合模型', '旧版存档结果，可复查血气'));
  }
  if ((type === 'liver' || type === 'coag') && sample.plasmaFactorSupport >= 0.005) {
    rows.push(row('输浆影响', '采样时供体凝血因子仍在起效。评估肝功能恢复时，请结合肝损伤趋势。'));
  }
  return rows;
}

const { canReadStSegment, hasVentricularEctopy } = ECG;

function ecgSample(S, type, sample) {
  Object.assign(sample, {
    longQt: !!S.traits?.some(t => t.id === 'long_qt'), atrialRate: S.atrialRate, paced: S.rhythm === 'complete_block' && !!S.paced,
    ventricularEctopy: Number(hasVentricularEctopy(S)),
    stemi: S.stemi || 0, qrsWide: S.qrsWide || 0, tca: S.tca || 0, digoxin: S.digoxinLoad || 0, tamponade: S.tamponade || 0,
  });
  if (canReadStSegment(sample)) {
    const acuteStElevation = S.stemi >= 0.18 && !S.reperfused;
    Object.assign(sample, {
      ischemicStDepression: Number(S.coronaryIschemia >= 0.18 && !S.reperfused),
      acuteStElevation: Number(acuteStElevation),
      inferiorStElevation: Number(acuteStElevation && S.rvInfarct > 0),
      rightV4StElevation: Number(acuteStElevation && S.rvInfarct >= 0.18),
    });
  }
  return ecgRows(sample, type);
}

function ecgRows(sample, type) {
  if (type === 'right_ecg') {
    if (!canReadStSegment(sample)) {
      return [row('V3R、V4R', '当前心律下无法可靠评估 ST 段')];
    }
    return [sample.rightV4StElevation ? abnormal('V3R、V4R', 'ST 段抬高，以 V4R 最明显') :
      row('V3R、V4R', '未见明显 ST 段抬高')];
  }
  const ventricularEctopy = hasVentricularEctopy(sample);
  const rows = [row('心律', sample.rhythm ? ECG.rhythmLabel(sample) : '未记录',
    sample.rhythm && (sample.rhythm !== 'sinus' || ventricularEctopy) && '异常')];
  if (!sample.hr || sample.rhythm === 'vf' || sample.rhythm === 'asystole') return rows;
  rows.push(row(sample.rhythm === 'sinus' ? '心率' : '心室率', sample.hr + ' 次/分'));
  if (ventricularEctopy) rows.push(abnormal('早搏形态', '提前出现宽大 QRS 波群，随后可见完全代偿间歇'));
  if (ECG.effusionGain(sample.tamponade, 0) < 0.70) {
    const alternating = ECG.effusionGain(sample.tamponade, 0) - ECG.effusionGain(sample.tamponade, 1) >= 0.08;
    rows.push(abnormal('波幅', alternating ? 'QRS 波幅低，可见逐搏电交替' : 'QRS 波幅减低'));
  }
  switch (sample.rhythm) {
    case 'af':
      rows.push(abnormal('心房活动', '无明确 P 波，基线可见细小颤动波'), abnormal('RR 间期', '绝对不规则'));
      break;
    case 'avnrt':
      rows.push(abnormal('房室关系', 'RR 间期规则，P 波藏于 QRS 末端或紧随其后，符合房室结折返特征'));
      break;
    case 'complete_block':
      if (Number.isFinite(sample.atrialRate)) rows.push(row('心房率', `${Math.round(sample.atrialRate)} 次/分`));
      rows.push(abnormal('房室关系', 'P 波与 QRS 各自规则，PR 间期不固定，房室分离'));
      if (sample.paced) rows.push(row('起搏', '起搏尖峰后出现增宽 QRS，提示心室电捕获'));
      break;
    case 'pea':
      rows.push(row('床旁复评', '有组织电活动，立即检查中央动脉搏动'));
      return rows;
    case 'monomorphic_vt':
    case 'pulseless_vt':
      rows.push(abnormal('QRS 波群', '规则、宽大且形态一致'), row('床旁复评', '立即检查中央动脉搏动'));
      return rows;
  }
  if (sample.digoxin >= 0.35 && sample.rhythm === 'sinus') rows.push(abnormal('房室传导', 'PR 间期较基线延长'));
  const qtShift = ECG.qtShift(sample.ca, sample.longQt);
  const qtFinding = qtShift >= 0.03 ? (sample.longQt ? '延长' : '延长，以 ST 段延长为主') : qtShift <= -0.03 ? '缩短，以 ST 段缩短为主' : null;
  if (Number.isFinite(sample.qrsWide) && Number.isFinite(sample.stemi) && Number.isFinite(sample.tca)) {
    const wide = Math.max(sample.qrsWide, sample.tca, sample.paced ? 0.9 : 0, (sample.k - 6.2) / 2.6);
    const waves = [];
    if (sample.inferiorStElevation) waves.push('II、III、aVF 导联 ST 段抬高，III 高于 II，I、aVL 导联镜像压低');
    else if (sample.acuteStElevation || (sample.acuteStElevation == null && canReadStSegment(sample) && sample.stemi >= 0.18)) {
      waves.push('相邻导联 ST 段抬高');
    }
    if (sample.ischemicStDepression) waves.push('I、aVL、V4–V6 导联 ST 段压低，未见持续性 ST 段抬高');
    if (sample.k >= 5.8) waves.push('T 波高尖');
    if (ECG.lowPotassiumEffect(sample.k) >= 0.4) waves.push('T 波低平，T 波后可见突出的 U 波，伴 ST 段压低');
    if (sample.digoxin >= 0.35) waves.push('ST 段呈下斜、下凹样改变');
    if (sample.tca >= 0.4) waves.push('aVR 导联可见突出的终末 R 波');
    rows.push(row(ventricularEctopy ? '窦性 QRS 波群' : 'QRS 波群', wide >= 0.3 ? '增宽' : '无明显增宽', wide >= 0.3 && '异常'));
    if (waves.length) rows.push(abnormal('波形所见', waves.join('；')));
    else if (!qtFinding && !ventricularEctopy) rows.push(row('波形所见', '未见上述波形异常'));
  }
  if (qtFinding) rows.push(abnormal('QT 间期', qtFinding));
  return rows;
}

/* 心肌肌钙蛋白为独立的可复查读数，再通后的损伤标志物仍然在血中。 */
function advanceTroponin(S, minutes) {
  const ischemia = Math.max(S.stemi || 0, S.coronaryIschemia || 0);
  if (!(ischemia > 0.15 || S.troponin > 4 || withTag(S, 'stemi'))) return;
  const release = S.reperfused ? (S.coronaryTroponinWashout || 0) : ischemia * 9;
  const baseline = S.troponin ?? (4 + ischemia * 18);
  S.troponin = Math.max(4, (baseline - 4) * Math.exp(-minutes / 720) + release * minutes + 4);
}

function targetedSample(S, type, sample, E) {
  if (type === 'coag' || type === 'liver') {
    sample.coag = rounded(E.coagulation(S), 2);
    sample.plasmaFactorSupport = S.plasmaFactorSupport || 0;
  }
  switch (type) {
    case 'penicillin_skin': {
      const positive = (S.traits || []).some(trait => trait.id === 'pcn_allergy');
      sample.penicillinSkinPositive = Number(positive);
      return [row('皮试判读', positive ? '阳性，局部皮丘扩大伴红晕' : '阴性，局部皮丘无明显扩大', positive && '异常'),
        row('用药提示', positive ? '应避用青霉素类并评估替代药物。' : '仍需核对过敏史并观察给药反应。')];
    }
    case 'troponin':
      sample.troponin = rounded(S.troponin ?? (4 + (S.reperfused ? 0.18 : Math.max(S.stemi || 0, S.coronaryIschemia || 0)) * 18));
      return labRows(type, sample);
    case 'coox':
      sample.cohb = Number.isFinite(S.coHb) ? rounded(S.coHb * 100, 1) : null;
      return labRows(type, sample);
    case 'coag': {
      const fibrinogen = S.fibrinogen ?? 2.6;
      const antiXa = E.heparinActivity(S) * 1.4;
      const plasmaSupport = S.plasmaFactorSupport || 0;
      const liverFactorDeficit = 0.78 * (S.hepatotox || 0);
      const uncorrectedInjury = Math.max(0, liverFactorDeficit - plasmaSupport) / 0.78;
      const consumed = Math.max(0, E.dicFactorDeficit(S) - Math.max(0, plasmaSupport - liverFactorDeficit)) / 0.7;
      sample.inr = rounded(1 + 4.8 * (root.SUBSTANCES?.warfarinEffect(S) || 0) + 2 * uncorrectedInjury + 1.8 * consumed, 2);
      sample.thrombinTime = rounded(17 + 81 * (S.dabigatranLoad || 0) + 9 * Math.max(0, 1.7 - fibrinogen), 1);
      sample.fibrinogen = rounded(fibrinogen, 2);
      sample.aptt = rounded(29 + 64 * antiXa + 18 * uncorrectedInjury + 10 * (S.dabigatranLoad || 0) + 23 * consumed, 1);
      sample.heparinAntiXa = rounded(antiXa, 2);
      const rows = labRows(type, sample);
      const pump = S.pumps?.heparin;
      if (pump?.rate > 0) rows.push(row('采样时普通肝素泵速', `${pump.rate} U/h`));
      else if (pump?.pausedRate > 0) rows.push(row('采样时普通肝素泵速', '已暂停'));
      return rows;
    }
    case 'liver':
      return labRows(type, sample);
    case 'digoxin_level':
      sample.digoxinLevel = rounded(6.1 * (S.digoxinLoad || 0), 2);
      return [...labRows(type, sample), row('检测范围', '结果为模拟游离浓度。Fab 治疗后的总地高辛可能受结合物影响。')];
    case 'methotrexate_level': {
      sample.mtxLevel = rounded(S.mtxLevel || 0, 2);
      const hours = S.mtxHoursAtArrival == null ? '记录中未提供输注时刻' : `约 ${rounded(S.mtxHoursAtArrival + S.t / 3600, 1)} 小时`;
      return [...labRows(type, sample), row('开始输注至采样', hours), row('方法', '色谱法，结合输注时刻和肾功能解读。')];
    }
    case 'apap': {
      const exposure = E.acetaminophenExposure(S);
      const result = exposure.known ? '存在暴露标志' :
        exposure.mg24h > 0 ? '近 24 小时有给药记录' : '当前模型未记录暴露';
      return [
        row('模拟暴露证据', result, (exposure.known || exposure.highRisk) && '需结合病史'),
        row('解读范围', '检验仅提供定性暴露线索，浓度和服药至采样间隔未纳入模型。'),
      ];
    }
    case 'thyroid': {
      // TSH 的变化晚于临床病情变化，短期复查以生命体征与意识为主。
      const thyroidDrive = S.cas?.init?.thyroidHeatDrive ?? S.thyroidHeatDrive ?? 0;
      const hypothyroid = S.cas?.init?.myxedemaSeverity ?? S.myxedemaSeverity ?? 0;
      const findings = thyroidDrive > 0 && hypothyroid > 0 ? [row('甲状腺功能', '结果需结合既往甲状腺病史复核')] :
        thyroidDrive > 0 ? [abnormal('TSH', '相对降低'), abnormal('游离 T₄', '相对升高')] :
        hypothyroid > 0 ? [abnormal('TSH', '相对升高'), abnormal('游离 T₄', '相对降低')] :
        [row('TSH', '未见明确升降'), row('游离 T₄', '未见明确升降')];
      return [...findings, row('结果说明', '定性支持线索，短期疗效以体温、心率和意识复查为主。')];
    }
    case 'ketones': {
      const burden = S.ketoneBurden;
      if (Number.isFinite(burden)) sample.ketoneBurden = burden;
      return [row('血酮（模拟定性）', ketoneGrade(burden), burden >= 0.15 && '异常')];
    }
    case 'metabolism':
      sample.anionGap = rounded(S.na - S.cl - S.hco3, 1);
      sample.effectiveOsmolality = rounded(2 * S.na + S.glu, 1);
      sample.osmolality = rounded(2 * S.na + S.glu + S.bun, 1);
      return labRows(type, sample);
    case 'lipase':
      return [withTag(S, 'pancreatitis') ? abnormal('脂肪酶', '明显升高') : row('脂肪酶', '未见明显升高'),
        row('结果说明', '模拟定性结果，用于鉴别上腹痛。观察病情变化时复查灌注和尿量。')];
    case 'hcg':
      sample.pregnant = Number(pregnancyEvidence(S));
      return [row('β-hCG', sample.pregnant ? '检出' : '未检出')];
    default:
      return labRows(type, sample);
  }
}

function pulmonaryCongestionGrade(water) {
  if (water >= 0.65) return 3;
  if (water > 0.45) return 2;
  return water >= 0.32 ? 1 : 0;
}

function imagingRows(S, type, sample) {
  switch (type) {
    case 'lungus':
      return [
        row('左侧肺滑动', S.tensionPTX >= 0.2 ? '受检区域未见肺滑动' : S.tensionPTX > 0 ? '局部肺滑动减弱' : '可见肺滑动', S.tensionPTX > 0 && '异常'),
        row('右侧肺滑动', '可见肺滑动'),
        row('B 线', ['未见明显增多', '肺底局部 B 线少量增多', '双肺多个区域 B 线增多',
          '多个受检肺区见密集 B 线'][pulmonaryCongestionGrade(S.lungWater)], S.lungWater >= 0.32 && '异常'),
      ];
    case 'echo': {
      const rightWall = S.rvInfarct >= 0.18;
      const lateralWall = S.coronaryIschemia >= 0.18;
      const acuteRightHeartStrain = S.afePulmonaryLoad >= 0.42;
      const rightHypokinesis = rightWall || S.afePulmonaryLoad >= 0.68;
      sample.regionalWallMotionAbnormality = Number(rightWall || lateralWall);
      sample.rvHypokinesis = Number(rightHypokinesis);
      sample.rvDilation = Number(acuteRightHeartStrain);
      return [
        row('心包', S.tamponade >= 0.35 ? '心包积液伴右心腔受压' : S.tamponade > 0
          ? '可见少量积液，未见明显右心受压' : '未见明显心包积液', S.tamponade > 0 && '异常'),
        row('左室收缩', (S.cEff || S.contractility) < 0.6 ? '左室整体收缩减弱' : '左室整体收缩未见明显减弱'),
        ...(rightWall || lateralWall ? [abnormal('左室节段运动', rightWall ? '下壁收缩减弱' : '前外侧壁收缩减弱')] : []),
        row('右室', acuteRightHeartStrain ? (rightHypokinesis ? '右室扩大，游离壁收缩减弱' : '右室扩大') :
          rightWall ? '右室游离壁收缩减弱' : S.pvr >= 5.5 ? '右室压力负荷增高' : '未见明显右室压力负荷征象',
          (acuteRightHeartStrain || rightWall || S.pvr >= 5.5) && '异常'),
      ];
    }
    case 'coronary_angio':
      return root.CORONARY_EMERGENCIES.angiographyRows(S, sample);
    case 'fast': {
      const fallFluid = activeBleed(S, EMERGENCY_CASES.FALL_SITE) || (
        S.fallTraumaHemostasisAt != null && S.t - S.fallTraumaHemostasisAt < 900);
      return [row('脾肾间隙', internalFluid(S, 'spleen') || fallFluid ? '见游离液体' : '未见明确游离液体',
        (internalFluid(S, 'spleen') || fallFluid) && '异常'),
        row('盆腔', internalFluid(S, 'ectopic') ? '见游离液体' : '未见明确游离液体', internalFluid(S, 'ectopic') && '异常')];
    }
    case 'biliary_us': {
      const gallbladderStone = S.biliaryType === 'gallbladder';
      const bileDuctStone = S.biliaryType === 'duct' && !S.bileDuctStoneRemoved;
      const dilation = root.CASEGEN.biliaryObstructionLoad(S);
      const dilationFinding = dilation >= 0.75 ? '胆总管扩张' : dilation >= 0.25 ? '胆总管轻度扩张' : '未见明显扩张';
      Object.assign(sample, { gallbladderStone: Number(gallbladderStone), bileDuctStone: Number(bileDuctStone) });
      return [
        row('胆囊', gallbladderStone ? '见结石强回声伴声影' : '未见明确结石', gallbladderStone && '异常'),
        row('胆总管', bileDuctStone ? '内见结石强回声伴声影' : '未见明确结石', bileDuctStone && '异常'),
        row('胆总管管径', dilationFinding, dilation >= 0.25 && '异常'),
        ...(S.bileDuctStoneRemoved ? [row('复查所见', 'ERCP 取石后，胆总管未见明确残余结石')] : []),
      ];
    }
    case 'cthead': {
      // 病例的血肿负荷为无量纲状态，按本模拟的比例换算为影像估计体积。
      const volume = S.hematoma > 0.12 ? Math.round(S.hematoma * 60) : 0;
      sample.epiduralHematomaVolume = volume;
      return [volume ? abnormal('颅内', '左颞部颅骨内板下见双凸形高密度影') : row('颅内', '未见明确急性出血影'),
        ...(volume ? [row('硬膜外血肿体积', `${volume} mL`)] : []),
        row('占位效应', S.hematoma > 0.3 && S.icp >= 0.6 ? '可见邻近脑组织受压' : '未见明显占位效应')];
    }
    case 'ctpa': {
      const clot = S.clot || 0;
      sample.pulmonaryClotBurden = clot;
      return [clot > 0.08 ? abnormal('肺动脉', '可见肺动脉充盈缺损') : row('肺动脉', '未见明确充盈缺损')];
    }
    case 'aorta_cta': {
      const dissection = S.aorticDissectionLoad > 0;
      const ascending = dissection && withTag(S, 'aorticDissection');
      const descending = dissection && withTag(S, 'aorticDissectionB');
      const arch = ascending && !!S.aorticArchInvolved;
      const malperfusion = descending && S.aorticLegMalperfusion >= 0.25;
      Object.assign(sample, { ascendingAortaDissection:Number(ascending), aorticArchInvolvement:Number(arch),
        descendingAortaDissection:Number(descending), descendingAortaMalperfusion:Number(malperfusion) });
      if (S.aorticSurgeryCompletedAt != null) {
        return [row('升主动脉与主动脉弓', '置换术后改变，受检修复段未见明显异常。')];
      }
      if (S.tevarCompletedAt != null) {
        return [row('降主动脉', '可见胸主动脉腔内修复术后改变，远端供血改善。')];
      }
      if (descending) {
        return [row('升主动脉', '未见内膜片，升主动脉未受累。'),
          abnormal('降主动脉', '近端降主动脉出现真假腔，夹层向远端延伸，符合 Stanford B 型。'),
          malperfusion ? abnormal('远端灌注', '夹层压迫真腔，右侧髂动脉灌注减低。影像评估具备腔内修复条件。')
            : row('远端灌注', '受检分支未见明显灌注不足。')];
      }
      if (!ascending) return [row('主动脉', '受检主动脉未见明确夹层内膜片。')];
      const arm = S.aorticDissectionArm;
      const branch = arm < 0 ? '左锁骨下动脉开口受累。' : arm > 0 ? '头臂干开口受累。' : null;
      return [abnormal('升主动脉', '内膜片累及升主动脉，显示真腔及假腔，符合 Stanford A 型夹层。'),
        arch ? abnormal('主动脉弓', '夹层延伸至主动脉弓。') : row('主动脉弓', '未见明显受累。'),
        branch ? abnormal('弓部分支', branch) : row('弓部分支', '上肢供血分支未见明显受累。'),
        row('建议', '急诊心外科评估。')];
    }
    case 'trauma_ct': {
      const fall = withTag(S, EMERGENCY_CASES.FALL_SITE);
      sample.bluntMultisystemTrauma = Number(fall);
      if (!fall) {
        const findings = [];
        if (S.tensionPTX > 0) findings.push(abnormal('胸部', '左侧胸腔积气。'));
        if (internalFluid(S, 'spleen')) findings.push(abnormal('腹部', '脾损伤伴腹腔积液。'));
        if (S.hematoma > 0.12) findings.push(abnormal('颅脑', '左颞部见急性硬膜外血肿。'));
        return findings.length ? findings : [row('受检部位', '未见明确急性创伤性改变。')];
      }
      return [row('胸部', S.chestTubePlaced ? '左侧肋骨骨折，胸腔引流后肺已复张。' : '左侧肋骨骨折，伴左侧胸腔积气。', '异常'),
        row('腹部', activeBleed(S, EMERGENCY_CASES.FALL_SITE) ? '脾裂伤伴腹腔积血，可见造影剂外渗。' : '脾损伤止血后改变，未见明确活动性造影剂外渗。', '异常'),
        abnormal('胸腰段脊柱', '胸腰交界处见轻度压缩性骨折，未见明显椎管受压。'),
        row('颅脑及骨盆', '未见明确急性颅内出血或骨盆骨折。')];
    }
    case 'pelvicus': {
      const latePregnancy = withTag(S, 'preeclampsia') && !S.delivered;
      if (latePregnancy) Object.assign(sample, { pregnant: 1, gestationalWeeks: 34 });
      return [
        row('子宫及附件', activeBleed(S, 'ectopic') ? '宫内未见明确孕囊，附件区有异常回声' :
          latePregnancy ? '可见宫内妊娠，约 34 周' : '未见明确妊娠结构', activeBleed(S, 'ectopic') && '异常'),
        row('盆腔', internalFluid(S, 'ectopic') ? '见游离液体' : '未见明确游离液体', internalFluid(S, 'ectopic') && '异常'),
      ];
    }
    case 'bladderus':
      return [retention(S) ? abnormal('膀胱', '明显扩张，内见较多尿液') : row('膀胱', '未见明显过度充盈')];
    default:
      return [];
  }
}

function ketoneGrade(burden) {
  if (!Number.isFinite(burden)) return '未记录';
  return burden >= 0.55 ? '明显升高' : burden >= 0.15 ? '轻度升高' : '未见明显升高';
}

const API = { EXAM_GROUPS, TEST_GROUPS, EXAMS, TESTS, bedside, valueRow, labRows, ecgSample, ecgRows, targetedSample, imagingRows, advanceTroponin, ketoneGrade, pulmonaryCongestionGrade };
if (typeof module !== 'undefined' && module.exports) module.exports = API;
root.LIFE_EXAMS = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);
