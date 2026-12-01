/* 静态出院规范。只读取规则、设备和病例模块的定义，与当前床位无关。 */
(function (root) {
'use strict';

const E = root.LIFE;
const generator = root.CASEGEN;
const modules = Object.fromEntries(generator.MODULES.map(module => [module.id, module]));
const devices = E.ADVANCED_DEVICES;
const deviceNames = ['vaEcmo', 'vvEcmo', 'iabp', 'crrt', 'tpe', 'ttm', 'aorticBypass'].map(id => devices[id].name).join('、');

const { observationSeconds, urineTarget, severeOliguria, urineFall, creatinineRise,
  postDialysisCreatinineRise, creatinineLimit } = E.renalDischargeLimits;
const renalMinutes = observationSeconds / 60;

const caseRule = (id, rule) => [modules[id].name, rule];
const caseNames = (...ids) => ids.map(id => modules[id].name).join('、');
const coagulation = id => `凝血功能（模拟值）≥${modules[id].measures.coag.toFixed(2)}`;
const creatinine = id => `肌酐 ≤${modules[id].measures.cr} µmol/L`;
const volume = id => `有效循环血量 ≥${modules[id].measures.vol} L`;
const urine = id => `尿量 ≥${modules[id].measures.uo * 60} mL/h`;

const sections = [
  ['办理与签字', [
    ['正常出院', '通用标准、适用的留观和病例附加条件全部达标后，在菜单办理出院。合并多种病情时，各项附加条件同时适用。以下时间均为模拟时间。'],
    ['真实出院', '开启后由玩家签字结算。全部达标正常出院。有一般未达标项时统一扣 30 分，且没有出院用时奖励。有任一重大问题时判本例失败，结算为 0 分。'],
    ['探索床', '无病探索通过菜单结束本床探索，随后查看练习记录。'],
  ]],
  ['通用指标', [
    ['弥漫性出血', 'DIC 已出现多处肉眼可见渗血时，带活动性出血签出属重大问题。'],
    ['读数', '心率和呼吸频率按整数判定，血钾、血糖、乳酸按一位小数判定。无法取得心率、血氧、呼吸频率、体温、血钾、血糖或乳酸读数时，需要复测相应指标。'],
    ['循环', '窦性心律，或符合下方心律病例的房颤限速、起搏条件。收缩压 ≥90 mmHg，心率 50–119 次/分。心律异常、收缩压 <80 mmHg、收缩压 <90 且 MAP <65 mmHg，或心率 <45 或 >130 次/分均为重大问题。'],
    ['呼吸与血氧', '停用氧疗、撤除机械通气，室内空气 SpO₂ ≥94%，呼吸 10–22 次/分。机械通气中、SpO₂ <90%（吸氧时也评估室内空气血氧）或呼吸 <8 或 >35 次/分均为重大问题。'],
    ['体温与意识', '核心体温 36.0–37.8℃，GCS ≥13 分。体温 <35℃ 或 ≥39.5℃、GCS <12 分均为重大问题。阿片过量、严重低钠和高渗高血糖要求 GCS 达到 15 分。'],
    ['血钾与血糖', `血钾 ${E.potassiumTarget}，血糖 ${E.glucoseDischargeTarget(false)}。糖尿病酮症酸中毒的血糖要求 ${E.glucoseDischargeTarget(true, true)}。血钾 ≤2.5 或 >6.5 mmol/L、血糖 <3 或 ≥20 mmol/L 均为重大问题。`],
    ['酸碱与乳酸', 'HCO₃⁻ ≥14 mmol/L，pH ≥7.28，乳酸 ≤2.5 mmol/L。HCO₃⁻ <10 mmol/L、pH <7.15 或乳酸 ≥4 mmol/L 均为重大问题。'],
    ['血钠', '通常 ≥120 mmol/L。严重低钠病例要求 130–145 mmol/L，高渗高血糖病例要求 120–145 mmol/L。血钠 <120 mmol/L，或上述两类病例血钠 ≥155 mmol/L，为重大问题。'],
  ]],
  ['设备、用药与留观', [
    ['设备与介入', `${deviceNames}使用中（含试撤、受控复温）均为重大问题。正在进行的血液透析和肺动脉导管取栓同样属于重大问题。留置血管通路和持续脑电监测可保留。`],
    ['IABP 撤除', '试撤时球囊仍在位，须确认取出。带球囊签字出院按严重失误处理，结算为出院失败。'],
    ['撤除呼吸支持', '撤氧、撤机或撤除 ECMO 后，自主呼吸且室内空气 SpO₂ 连续 ≥94% 满 5 分钟。ECMO 撤除后，自主换气估算及动脉 PaCO₂ 均需 ≤55 mmHg。重新需要呼吸支持或稳定条件失守时，从恢复稳定起重新计时。'],
    ['撤除循环支持', '使用过升压药、强心药、VA-ECMO 或 IABP 等循环支持的病例，从撤除支持且相关限时药效消退后开始，需有自主循环、收缩压 ≥90 mmHg 且 MAP ≥65 mmHg，连续保持 15 分钟。持续泵入循环支持药或撤除后 MAP <65 mmHg 属重大问题。'],
    ['血管活性药泵入', '持续泵入去甲肾上腺素、多巴酚丁胺、异丙肾上腺素、血管加压素或多巴胺时，按循环支持处理。持续静脉泵入尼卡地平、硝普钠或艾司洛尔也属重大问题，停泵后复评血压、心率。'],
    ['肾功能留观', `急性肾损伤、曾使用 CRRT 或设有慢性肾病肌酐例外的对乙酰氨基酚病例，须连续留观 ${renalMinutes} 分钟。有透析时，从疗程结束或确认撤除 CRRT 后开始。目标为自身尿量 ≥${urineTarget} mL/kg/h（剔除利尿药和渗透性利尿影响），自身尿量 <${severeOliguria} mL/kg/h 属重大问题。`],
    ['肌酐趋势', `常规按留观窗口内肌酐最低值判定，回升幅度须 <${creatinineRise} µmol/L。停透或撤 CRRT 后，首 ${renalMinutes} 分钟内取得的参考值容许回升 <${postDialysisCreatinineRise} µmol/L，之后取得的参考值按常规幅度判定。`],
    ['稳定轻度少尿', `自身尿量 ${severeOliguria} 至 <${urineTarget} mL/kg/h 时，在无循环支持、自主循环稳定、血钾和酸碱达标、肌酐 ≤${creatinineLimit} µmol/L（对乙酰氨基酚合并慢性肾病时按其肌酐上限）的情况下也可开始 ${renalMinutes} 分钟留观。自身尿量较最高值下降 ≥${urineFall} mL/kg/h 或肌酐回升超出相应范围时重新计时。`],
    ['补钠与神经留观', '有血钠纠正记录或入院血钠 <130 mmol/L 时，最近一次补钠后的 30 分钟内需等待药效并复查血钠。出现血钠纠正过快警报后需神经留观 2 小时。渗透性脱髓鞘属重大问题。'],
  ]],
  ['循环、呼吸与内科病例', [
    [caseNames('highK', 'hypogly', 'dka'), '按通用标准判断。糖尿病酮症酸中毒适用通用指标所列的专用血糖门槛。'],
    caseRule('sepsis', '感染负荷（模拟值）≤0.25，>0.50 属重大问题。'),
    caseRule('edema', '满足通用呼吸与血氧标准，肺淤血负荷（模拟值）≤0.45。可残留肺底少量湿啰音和局部少量 B 线。'),
    caseRule('asthma', '气道痉挛负荷 ≤30%。'),
    caseRule('pe', '肺栓塞负荷（模拟值）≤0.25。'),
    caseRule('ptx', '胸腔压力负荷 ≤20%。仍有压力负荷时须完成胸腔闭式引流。压力负荷 >20% 或仍有负荷且未引流均属重大问题。'),
    caseRule('tamponade', '心包压力负荷 ≤15%，>25% 属重大问题。'),
    caseRule('htnEmergency', `收缩压 ≤160 mmHg，血管收缩驱动（模拟值）≤${generator.vascularTone({}).limit}。`),
    caseRule('pancreatitis', `${volume('pancreatitis')}，${urine('pancreatitis')}。新生成的 N7 病例可用肝胆超声评估结石位置。无明确胆源性证据、仅见胆囊结石两类，满足其他条件即可出院。胆总管结石须经 ERCP 取出；仍有胆总管结石时签字出院属重大问题。`),
    caseRule('hhs', `血清渗透压 <300 mOsm/kg（2 × 血钠 + 血糖 + 尿素氮），尿量 >${modules.hhs.measures.urinePerKg} mL/kg/h，并达到通用指标所列的血钠及意识门槛。`),
    caseRule('hyponatremia', '控制病因（停用噻嗪并限制饮水），血钠 130–145 mmol/L，GCS 15 分。仍有抽搐属重大问题。'),
    caseRule('seizure', '抽搐停止。仍有抽搐属重大问题。'),
    caseRule('thyroid', '甲状腺毒症热负荷（模拟值）≤0.26。'),
    caseRule('myxedema', `心率 ${modules.myxedema.minDischargeHR}–119 次/分，甲减严重度（模拟值）≤0.35。`),
    caseRule('aki', `${creatinine('aki')}，通过自身尿量与肌酐趋势留观。`),
    caseRule('bph', `导尿解除尿潴留，${creatinine('bph')}，有效循环血量 ≤5.7 L。尿潴留未解除属重大问题。`),
    caseRule('liverFailure', `${coagulation('liverFailure')}。`),
    caseRule('heatstroke', '涉及迟发热损伤时，肝损伤负荷（模拟值）≤0.14，待发展的热损伤负荷 ≤0.07。肝损伤负荷 ≥0.25，或肝损伤已降至 ≤0.14 而待发展的热损伤负荷仍 ≥0.20，属重大问题。留观时复评肝功能和凝血。'),
  ]],
  ['中毒与药物相关病例', [
    caseRule('opioid', '呼吸 12–22 次/分，GCS 15 分，PaCO₂ ≤50 mmHg。自最近阿片暴露（到院前暴露按入院计）至少 6 小时，自末次纳洛酮用药至少 4 小时，两项均需满足。PaCO₂ ≥65 mmHg 属重大问题。'),
    caseRule('organophosphate', `心率 ${modules.organophosphate.minDischargeHR}–119 次/分，胆碱酯酶受抑制比例 ≤25%。`),
    caseRule('apap', `入院后观察至少 2 小时，${coagulation('apap')}，${creatinine('apap')}。合并慢性肾病时，肌酐上限取 130 µmol/L 与预计基础肌酐加 25 µmol/L 后向上取整两者中的较高值，并增加肾功能留观。`),
    caseRule('co', '碳氧血红蛋白 ≤10%，>15% 属重大问题。'),
    caseRule('tca', '三环类药物毒性（模拟值）≤0.25，>0.55 属重大问题。'),
    caseRule('digoxinTox', '地高辛毒性负荷（模拟值）≤0.18，>0.18 属重大问题。使用免疫 Fab 时，在输注结束后留观 10 分钟。轻型路径还需记录暂停院前地高辛，复查血药浓度、心电图。'),
    caseRule('mtxDelayed', `甲氨蝶呤 ≤1 µmol/L，细胞毒性（模拟值）≤0.25，${creatinine('mtxDelayed')}。甲氨蝶呤 >1 µmol/L 或救援药仍在输注属重大问题。低风险路径还需复查血药浓度，并实际给予亚叶酸钙。`),
  ]],
  ['出血、创伤与产科病例', [
    [caseNames('bleed', 'trauma'), '出血停止，血红蛋白 ≥80 g/L。仍在出血或血红蛋白 <60 g/L 属重大问题。'],
    ['抗凝药相关出血与低纤维蛋白原出血', '出血停止，血红蛋白 ≥80 g/L，内镜止血后留观 15 分钟。仍在出血、血红蛋白 <60 g/L 或凝血救援药仍在输注属重大问题。'],
    caseRule('warfarinBleed', '华法林抗凝效应（模拟值）≤0.15，维生素 K 依赖的凝血因子缺失程度（模拟值）≤0.35。抗凝效应 >0.15 或凝血因子缺失程度 >0.35 属重大问题。标准支持路径需另外记录暂停院前华法林并复查凝血。'),
    caseRule('dabigatranBleed', '达比加群负荷（模拟值）≤0.15，>0.15 属重大问题。标准支持路径需另外记录暂停院前达比加群并复查凝血酶时间。'),
    caseRule('fibrinogenBleed', '纤维蛋白原 ≥1.7 g/L，低于此值属重大问题。'),
    caseRule('tbi', '颅内血肿负荷（模拟值）≤0.12，>0.12 属重大问题。开颅清除后留观 15 分钟。'),
    caseRule('burn', 'MAP ≥68 mmHg。'),
    [caseNames('spleen', 'ectopic'), `腹腔或盆腔出血停止，${volume('spleen')}，${urine('spleen')}，MAP ≥68 mmHg，止血术后留观 15 分钟。仍在出血属重大问题。`],
    caseRule('fallTrauma', '完成胸腔闭式引流并解除气胸，控制腹腔出血，血红蛋白 ≥80 g/L，记录脊柱运动限制，完成创伤 CT，止血后留观 20 分钟。未完成胸腔闭式引流、气胸未解除、腹腔出血未止或血红蛋白 <60 g/L 属重大问题。'),
    caseRule('preeclampsia', `完成分娩（流程 ${E.DELIVERY_DURATION / 60} 分钟），产后留观 15 分钟。MAP ≤118 mmHg，血小板 ≥100 ×10⁹/L，${coagulation('preeclampsia')}。分娩尚未完成属重大问题。`),
    caseRule('amnioticFluidEmbolism', '产后出血停止，血红蛋白 ≥80 g/L、血小板 ≥100 ×10⁹/L、纤维蛋白原 ≥2 g/L，凝血消耗及肺循环负荷缓解。结束输血和急性呼吸循环支持，自主氧合、灌注与止血连续稳定 10 分钟。带可见活动性产后出血或 DIC 渗血签出属重大问题。'),
  ]],
  ['心律、冠脉与主动脉病例', [
    ['心律病例共用标准', '快速房颤、房室结折返性心动过速、三度房室传导阻滞、单形性室速均需维持合格心律、心率 50–110 次/分、收缩压 ≥90 mmHg、MAP ≥65 mmHg、GCS ≥13 分，连续观察 5 分钟。'],
    caseRule('atrialFibrillationRvr', '可在心室率 ≤110 次/分且诱因已纠正时保留房颤。容量不足型要求有效循环血量 ≥4.22 L，感染诱发型要求感染负荷 ≤0.20 且体温 ≤37.8℃。房颤心室率过快或诱因仍存在属重大问题。'),
    caseRule('completeHeartBlock', '持续三度阻滞时需要有效的临时起搏，可在起搏支持下达到出院条件。持续三度阻滞且无起搏支持属重大问题。'),
    [caseNames('avnrt', 'monomorphicVt'), '终止原心律失常，达到心律病例共用留观标准。'],
    caseRule('stemi', '心肌梗死负荷（模拟值）≤0.15，MAP ≥68 mmHg。PCI 后留观 15 分钟。梗死负荷 >0.15 属重大问题。'),
    ['非 ST 段抬高型心肌梗死与下壁心梗伴右室受累', '完成罪犯冠脉 PCI，术后留观 15 分钟，MAP ≥65 mmHg。未完成开通属重大问题。'],
    caseRule('nstemi', '记录间隔至少 30 分钟的两次肌钙蛋白结果，其中至少一次 >26 ng/L，两次相差 ≥8 ng/L。'),
    caseRule('inferiorRvMi', '用右胸导联心电图或床旁心脏超声记录右室受累证据。'),
    caseRule('aorticDissection', '完成升主动脉置换，术后留观 20 分钟。仍在手术中或尚未修复属重大问题。若使用手术室体外循环及控温准备，还需完成受控复温。'),
    caseRule('aorticDissectionB', '完成胸主动脉腔内修复（TEVAR），术后留观 20 分钟。介入进行中或尚未处理夹层伴低灌注属重大问题。'),
  ]],
];

root.DISCHARGE_STANDARDS = sections;
})(typeof globalThis !== 'undefined' ? globalThis : this);
