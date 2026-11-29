/* Four seconds of single-lead monitor history. Each sample and QRS tone uses
 * the same beat phase, driven by wall time even during simulation fast-forward. */
(function (root) {
'use strict';

const STEP_MS = 4, STRIP_MS = 4000;
const SAMPLES = STRIP_MS / STEP_MS + 1;
const unit = value => Math.max(0, Math.min(1, value));
const LABELS = Object.freeze({
  sinus: '窦性心律', vf: '心室颤动', asystole: '心静止', pea: '有组织心电活动', af: '心房颤动', avnrt: '规则窄 QRS 心动过速',
  complete_block: '三度房室传导阻滞', monomorphic_vt: '单形性室速', pulseless_vt: '单形性室速',
});
const AF_INTERVALS = [0.61, 1.22, 0.83, 1.41, 0.72, 1.07, 1.35, 0.79];
const PVC_COUPLING = 0.62;

function hasVentricularEctopy(patient) {
  return patient.rhythm === 'sinus' && !!patient.ventricularEctopy;
}

function rhythmLabel(patient) {
  if (hasVentricularEctopy(patient)) return '窦性心律伴室性早搏';
  if (patient.rhythm === 'complete_block' && patient.paced) return '心室起搏（三度房室传导阻滞）';
  return LABELS[patient.rhythm] || '心律未识别';
}

function monitorRhythmLabel(patient) {
  if (patient.rhythm === 'complete_block') return patient.paced ? '心室起搏' : '缓慢心室节律';
  if (patient.rhythm === 'af') return 'RR 间期不规则';
  return rhythmLabel(patient);
}

// Ionized calcium shifts ventricular repolarization. These bounds tune the simulated tracing.
function calciumQtShift(calcium) {
  if (!Number.isFinite(calcium)) return 0;
  return 0.12 * unit((1.10 - calcium) / 0.45) - 0.08 * unit((calcium - 1.35) / 0.55);
}

function qtShift(calcium, longQt) {
  // Baseline delay for the simulated trait, in seconds at 60 bpm.
  return calciumQtShift(calcium) + (longQt ? 0.07 : 0);
}

function bump(t, centre, width) {
  const z = (t - centre) / width;
  return Math.abs(z) > 4 ? 0 : Math.exp(-0.5 * z * z);
}

function canReadStSegment({ rhythm, paced }) {
  return !(rhythm === 'complete_block' && paced) && !['vf', 'asystole', 'pea', 'monomorphic_vt', 'pulseless_vt'].includes(rhythm);
}

function lowPotassiumEffect(k) {
  return unit((3.5 - (k ?? 4)) / 1.2);
}

// Effusion attenuates the signal. A large effusion can also alternate QRS amplitude.
function effusionGain(load, beat) {
  const attenuation = 0.48 * unit(((load || 0) - 0.2) / 0.65);
  const alternation = 0.20 * unit(((load || 0) - 0.6) / 0.30);
  return 1 - attenuation - (beat % 2) * alternation;
}

function wideVentricularComplex(nearR) {
  return 0.94 * bump(nearR, 0, 0.031) - 0.34 * bump(nearR, 0.065, 0.025);
}

function sinus(phase, interval, patient, rr = interval, previousEctopic = false, nextEctopic = false) {
  const sinceR = phase * interval, untilR = sinceR - interval;
  const nearR = phase < 0.5 ? sinceR : untilR;
  const ectopicComplex = phase < 0.5 ? previousEctopic : nextEctopic;
  const rhythm = patient.rhythm;
  const paced = rhythm === 'complete_block' && patient.paced;
  const potassium = patient.k ?? 4;
  const highK = unit((potassium - 5.5) / 2.6);
  const lowK = lowPotassiumEffect(potassium);
  const digoxin = unit(patient.digoxinLoad || 0);
  const wide = unit(Math.max(patient.qrsWide || 0, patient.tca || 0, paced ? 0.9 : 0, (potassium - 6.2) / 2.6));
  const qrs = 1 + 1.6 * wide;
  const pr = Math.min(0.16 + 0.045 * highK + 0.09 * digoxin, 0.38 * rr);
  const rateScale = Math.sqrt(rr);
  const normalTCentre = Math.min(0.28 * rateScale, 0.52 * rr);
  const tCentre = Math.min(normalTCentre + qtShift(patient.ca, patient.traits?.some(t => t.id === 'long_qt')) * rateScale, 0.62 * rr);
  const p = rhythm === 'sinus' && !nextEctopic ? 0.14 * (1 - highK) * bump(untilR, -pr, Math.min(0.023, rr * 0.055)) : 0;
  const complex = ectopicComplex ? wideVentricularComplex(nearR) :
    -0.13 * bump(nearR, -0.021 * qrs, 0.006 * qrs) + (1 - 0.20 * wide) * bump(nearR, 0, 0.011 * qrs) -
    0.24 * bump(nearR, 0.027 * qrs, 0.009 * qrs);
  if (previousEctopic) return p + complex - 0.21 * bump(sinceR, Math.min(0.22 * rateScale, 0.56 * rr), 0.038);
  const t = (0.28 + 0.34 * highK - 0.24 * lowK) * bump(sinceR, tCentre, Math.min(0.052 - 0.025 * highK, 0.095 * rr));
  const u = 0.22 * lowK * bump(sinceR, tCentre + Math.min(0.15 * rateScale, 0.17 * rr), Math.min(0.037, 0.06 * rr));
  const coronarySt = !patient.reperfused && canReadStSegment(patient)
    ? 0.21 * unit(patient.stemi || 0) - 0.34 * unit(patient.coronaryIschemia || 0) : 0;
  const stDeviation = coronarySt - 0.12 * lowK;
  const st = stDeviation * unit((sinceR - 0.038 * qrs) / 0.025) *
    unit((tCentre - sinceR) / 0.045);
  const pacingSpike = paced ? 0.45 * bump(nearR, -0.055, 0.0025) : 0;
  const digitalisSt = -0.17 * digoxin * bump(sinceR, tCentre * 0.58, tCentre * 0.22);
  return p + complex + t + u + st + digitalisSt + pacingSpike;
}

function fibrillation(t) {
  const angle = 2 * Math.PI * t;
  const envelope = 0.22 + 0.09 * Math.sin(0.81 * angle);
  return envelope * Math.sin(4.6 * angle + 1.3 * Math.sin(0.73 * angle)) +
    0.10 * Math.sin(6.37 * angle + 0.8 * Math.sin(0.41 * angle)) + 0.06 * Math.sin(8.19 * angle);
}

function ventricularWave(phase, rr, patient, seconds) {
  const sinceR = phase * rr, nearR = phase < 0.5 ? sinceR : sinceR - rr;
  switch (patient.rhythm) {
    case 'monomorphic_vt':
    case 'pulseless_vt':
      return wideVentricularComplex(nearR) -
        0.16 * bump(sinceR, Math.min(0.19, 0.56 * rr), 0.035);
    case 'af':
      return sinus(phase, rr, patient) + 0.14 * fibrillation(seconds + 0.3);
    case 'avnrt':
      return sinus(phase, rr, patient) - 0.10 * bump(nearR, 0.044, 0.010);
    case 'complete_block': {
      const atrialPeriod = 60 / (patient.atrialRate || 82);
      const atrialPhase = ((seconds + 0.18) % atrialPeriod) - atrialPeriod / 2;
      return sinus(phase, rr, patient) + 0.14 * bump(atrialPhase, 0, 0.021);
    }
    default:
      return sinus(phase, rr, patient);
  }
}

class EcgMonitor {
  constructor() {
    this.samples = new Float32Array(SAMPLES);
    this.clear();
  }

  clear() {
    this.patient = this.rhythm = null;
    this.count = this.write = 0;
    this.lastSample = null;
  }

  pause() { this.lastSample = null; }

  beatInterval(rr) {
    if (this.rhythm === 'af') return rr * AF_INTERVALS[this.beatIndex];
    // Coupling and pause together span two sinus intervals.
    if (this.ectopicBeat) return rr * (2 - PVC_COUPLING);
    return this.nextEctopicBeat ? rr * PVC_COUPLING : rr;
  }

  update(patient, now) {
    if (patient !== this.patient) {
      this.clear();
      this.patient = patient;
    }
    if (this.lastSample !== null && now - this.lastSample > 500) {
      this.count = this.write = 0; // A suspended tab has no observed signal in the gap.
      this.lastSample = null;
    }
    if (this.lastSample === null) this.lastSample = now - STEP_MS;
    if (patient.rhythm !== this.rhythm) {
      this.phase = 0.6;
      this.beatIndex = 0;
      this.ventricularBeat = 0;
      this.ectopicBeat = this.nextEctopicBeat = false;
      this.rhythm = patient.rhythm;
    }
    const rr = patient.hr > 0 ? 60 / patient.hr : 0;
    const ventricularEctopy = hasVentricularEctopy(patient);
    // Cancel a pending PVC while the tracing still shows the previous complex.
    if (!ventricularEctopy && this.nextEctopicBeat && this.phase < 0.5) {
      this.phase *= PVC_COUPLING;
      this.nextEctopicBeat = false;
    }
    let interval = this.beatInterval(rr);
    let rPeak = false;
    while (this.lastSample + STEP_MS <= now) {
      this.lastSample += STEP_MS;
      let voltage = 0;
      if (this.rhythm === 'vf') {
        voltage = fibrillation(this.lastSample / 1000);
      } else if (this.rhythm !== 'asystole' && Object.hasOwn(LABELS, this.rhythm) && rr > 0) {
        this.phase += STEP_MS / (1000 * interval);
        if (this.phase >= 1) {
          this.phase -= 1;
          rPeak = true;
          this.ventricularBeat++;
          if (this.rhythm === 'af') {
            this.beatIndex = (this.beatIndex + 1) % AF_INTERVALS.length;
          } else if (this.rhythm === 'sinus') {
            this.ectopicBeat = this.nextEctopicBeat;
            // Model one early ventricular complex after every two sinus complexes.
            this.nextEctopicBeat = ventricularEctopy && !this.ectopicBeat && this.ventricularBeat % 3 === 1;
          }
          const nextInterval = this.beatInterval(rr);
          this.phase *= interval / nextInterval;
          interval = nextInterval;
        }
        // The samples just before and after R belong to the same complex.
        const beat = this.ventricularBeat + (this.phase >= 0.5 ? 1 : 0);
        const wave = this.ectopicBeat || this.nextEctopicBeat
          ? sinus(this.phase, interval, patient, rr, this.ectopicBeat, this.nextEctopicBeat)
          : ventricularWave(this.phase, interval, patient, this.lastSample / 1000);
        voltage = wave * effusionGain(patient.tamponade, beat);
      }
      this.samples[this.write] = voltage;
      this.write = (this.write + 1) % SAMPLES;
      if (this.count < SAMPLES) this.count++;
    }
    return rPeak;
  }

  draw(canvas) {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    const dpr = root.devicePixelRatio || 1;
    const width = Math.round(w * dpr), height = Math.round(h * dpr);
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(width / w, 0, 0, height / h, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.beginPath();
    for (let col = 0; col <= 20; col++) {
      const x = col * w / 20; // One grid division is 200 ms.
      ctx.moveTo(x, 0); ctx.lineTo(x, h);
    }
    for (let row = 1; row < 5; row++) {
      const y = row * h / 5;
      ctx.moveTo(0, y); ctx.lineTo(w, y);
    }
    ctx.strokeStyle = 'rgba(211,58,58,.12)'; ctx.lineWidth = 1; ctx.stroke();
    ctx.beginPath();
    const first = (this.write - this.count + SAMPLES) % SAMPLES;
    for (let i = 0; i < this.count; i++) {
      const x = (SAMPLES - this.count + i) * (w - 1) / (SAMPLES - 1);
      const y = h * (0.67 - 0.54 * this.samples[(first + i) % SAMPLES]);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = '#d33a3a'; ctx.lineWidth = 1.5; ctx.lineJoin = 'round'; ctx.stroke();
  }
}
root.EcgMonitor = EcgMonitor;
const API = { calciumQtShift, qtShift, rhythmLabel, monitorRhythmLabel, canReadStSegment, lowPotassiumEffect, effusionGain, hasVentricularEctopy };
if (typeof module !== 'undefined' && module.exports) module.exports = API;
root.LIFE_ECG = API;
})(globalThis);
