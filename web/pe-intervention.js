/* 肺动脉导管取栓。造影证据来自已回报的本床检查，介入过程使用模拟时钟。 */
(function (root) {
'use strict';

const name = '肺动脉导管取栓';
const cost = 22000;
const duration = 20 * 60;
const baseRisk = 0.07;
const repeatClotLoad = 0.50;
const lysisReassessmentDelay = 15 * 60;

function lastSuccessfulCompletion(S) {
  const order = S.peIntervention;
  if (order?.completedAt != null && (order.outcome == null || order.outcome === 'completed')) return order.completedAt;
  return order?.previousSuccessAt ?? null;
}

function status(S) {
  const order = S.peIntervention;
  if (!order) return '未启动';
  if (order.outcome === 'interrupted' || (order.completedAt == null && S.death)) return '介入中止';
  if (order.outcome === 'failed') return '介入失败';
  return order.completedAt == null ? '介入中' : '已完成';
}

function reassessedAfterLysis(S, report, previousSuccessAt) {
  const alteplase = root.SUBSTANCES?.byId('alteplase');
  if (!alteplase) return false;
  return (S.given || []).some(order => {
    if (order.id !== alteplase.id || order.t <= (previousSuccessAt ?? -Infinity)) return false;
    // 旧存档的静滴医嘱在给药时已输入全量，没有输注计时。
    if (order.infusionMinutes == null) {
      return order.route === alteplase.route && order.d >= alteplase.dose &&
        report.sampledAt >= order.t + lysisReassessmentDelay;
    }
    const progress = root.LIFE.infusionProgress(S, order);
    return progress && progress.elapsedMinutes >= order.infusionMinutes && progress.deliveredDose >= alteplase.dose &&
      report.sampledAt >= progress.completedAt + lysisReassessmentDelay;
  });
}

function start(S) {
  if (!canRequest(S)) return { ok: false, reason: '当前无法启动取栓' };
  const report = (S.diagnosticReports || []).filter(item => item.type === 'ctpa').at(-1);
  if (!report?.rows?.some(row => row.label === '肺动脉' && row.flag === '异常')) {
    return { ok: false, reason: '会诊尚缺本床肺动脉造影阳性报告，请复核检查。' };
  }
  if (!(S.clot > 0.25)) return { ok: false, reason: '介入会诊未发现仍需取栓的明显血栓负荷。' };
  const bleeding = Object.values(S.bleedingSites || {}).some(rate => rate > 0) || S.hematoma > 0.12;
  const previousSuccessAt = lastSuccessfulCompletion(S);
  const E = root.LIFE;
  const { running, timed } = E.activeCirculationSupport(S);
  const unstable = S.map < 65 || E.advancedDevice(S, 'vaEcmo').active || running.length > 0 || timed.length > 0;
  if (previousSuccessAt != null) {
    if (!(report.sampledAt > previousSuccessAt && report.values?.pulmonaryClotBurden >= repeatClotLoad)) {
      return { ok: false, reason: '再次介入需复查 CT 肺动脉造影，确认术后出现明显血栓负荷。' };
    }
    if (!(unstable && (bleeding || S.cranied || reassessedAfterLysis(S, report, previousSuccessAt)))) {
      return { ok: false, reason: '再次介入需评估循环不稳，并确认出血风险或完成溶栓后复查仍见明显血栓。' };
    }
  } else if (!E.allowsRiskyActions(S) && !bleeding && !unstable && !reassessedAfterLysis(S, report, previousSuccessAt)) {
    return { ok: false, reason: '循环稳定，会诊建议先评估抗凝、出血风险，并在完成溶栓后复查。' };
  }
  const blocked = root.LIFE?.procedureRetryBlock(S, 'peIntervention', baseRisk);
  if (blocked) return { ok: false, reason: blocked.reason, reportId: blocked.reportId };
  S.peInterventionCost = billedCost(S) + cost;
  S.peIntervention = { startedAt: S.t, dueAt: S.t + duration, completedAt: null, cost, previousSuccessAt };
  S.cost += cost;
  S.log.push(['操作', name + '已启动，预计 20 个模拟分钟，费用 ¥' + cost, 'info', S.t, null, true]);
  return { ok: true };
}

function advance(S, resolveProcedure = root.LIFE?.resolveProcedure) {
  const order = S.peIntervention;
  if (!order || order.completedAt != null || S.death || S.t + 1e-7 < order.dueAt) return;
  order.completedAt = order.dueAt;
  if (resolveProcedure && !resolveProcedure(S, 'peIntervention', name, cost, baseRisk, { alreadyCharged: true }).ok) {
    order.outcome = 'failed';
    return;
  }
  order.outcome = 'completed';
  S.clot = Math.max(0, (S.clot || 0) * 0.18);
  S.log.push(['操作', name + '完成，复评血压、氧合及右心负荷', 'good', order.completedAt, null, true]);
}

function finish(S) {
  const order = S.peIntervention;
  if (!order || order.completedAt != null) return;
  order.completedAt = S.death?.t ?? S.t;
  order.outcome = 'interrupted';
  S.log.push(['操作', name + '中止', 'warn', order.completedAt, null, true]);
}

function active(S) { return !!S.peIntervention && !S.death && S.peIntervention.completedAt == null; }

function canRequest(S) {
  return S.running && !S.death && !active(S) && (lastSuccessfulCompletion(S) == null || S.clot >= repeatClotLoad);
}

function billedCost(S) { return S.peInterventionCost ?? S.peIntervention?.cost ?? 0; }

const api = { name, cost, duration, start, active, status, advance, finish, canRequest, billedCost };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
root.PE_INTERVENTION = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
