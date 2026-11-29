const assert = require('node:assert/strict');
const { monitorRhythmLabel } = require('../prototype/ecg');
const E = require('../prototype/engine');

function trace(hr, frameMs, extra = {}) {
  const patient = { rhythm: 'sinus', hr, k: 4, ...extra };
  const monitor = new EcgMonitor(), beats = [];
  for (let t = 0; t <= 6000; t += frameMs) {
    if (monitor.update(patient, t)) beats.push(t);
  }
  const strip = Array.from(monitor.samples, (_, i) => monitor.samples[(monitor.write + i) % monitor.count]);
  return { beats, strip };
}

for (const hr of [42, 60, 120, 180]) {
  for (const frameMs of [8, 16, 40]) {
    const { beats, strip } = trace(hr, frameMs);
    const rr = 60000 / hr;
    assert.ok(beats.length >= 4);
    beats.slice(1).forEach((at, i) => assert.ok(Math.abs(at - beats[i] - rr) <= frameMs + 4));
    const rPeaks = strip.filter((v, i) => v > 0.65 && v > strip[i - 1] && v >= strip[i + 1]);
    const audible = beats.filter(t => t > 2000).length;
    assert.ok(Math.abs(rPeaks.length - audible) <= 1, 'Visible QRS count must match audible beats');
  }
}

{
  const { beats, strip } = trace(60, 4, { ventricularEctopy: true });
  const visibleBeats = beats.filter(t => t > 2000);
  const intervals = visibleBeats.slice(1).map((at, i) => at - visibleBeats[i]);
  const premature = intervals.findIndex(interval => interval < 800);
  assert.ok(premature >= 0, 'PVC shortens its coupling interval');
  assert.ok(intervals[premature + 1] > 1200, 'PVC is followed by a compensatory pause');
  assert.ok(Math.abs(intervals[premature] + intervals[premature + 1] - 2000) <= 8, 'The pause is fully compensatory');

  const peaks = strip.flatMap((v, i) => v > 0.65 && v > strip[i - 1] && v >= strip[i + 1] ? [i] : []);
  assert.equal(peaks.length, visibleBeats.length, 'The PVC produces a visible QRS and a tone');
  const [sinusPeak, pvcPeak] = peaks.slice(premature, premature + 2);
  assert.ok(Math.abs(2000 + pvcPeak * 4 - visibleBeats[premature + 1]) <= 8);
  const width = i => strip.slice(i - 12, i + 12).filter(v => v > 0.5).length;
  assert.ok(width(pvcPeak) > 2 * width(sinusPeak), 'PVC has a wider QRS than sinus beats');
  assert.ok(strip[pvcPeak - 40] < 0.04 && strip[sinusPeak - 40] > 0.1, 'No sinus P wave precedes the PVC');

  const patient = E.create({ id: 'ectopy-report-test', init: {} });
  Object.assign(patient, { rhythm: 'sinus', hr: 60, ventricularEctopy: true });
  const monitorLabel = monitorRhythmLabel(patient);
  assert.match(monitorLabel, /室性早搏/);
  const ready = E.orderTest(patient, 'ecg');
  patient.ventricularEctopy = false;
  patient.t = ready;
  E.pollTests(patient);
  const [report] = E.reports(patient, 'ecg');
  assert.equal(report.values.ventricularEctopy, 1);
  assert.deepEqual(report.rows[0], { label: '心律', value: monitorLabel, flag: '异常' });
  assert.match(report.rows.find(row => row.label === '早搏形态').value, /提前.*宽大 QRS.*完全代偿间歇/);

  patient.t = E.orderTest(patient, 'ecg');
  E.pollTests(patient);
  const repeat = E.reports(patient, 'ecg').at(-1);
  assert.equal(repeat.values.ventricularEctopy, 0);
  assert.equal(repeat.rows[0].value, monitorRhythmLabel(patient));
}

const normal = trace(60, 4).strip;
const baselineBeat = normal.findIndex((v, i) => v > 0.9 && v > normal[i - 1] && v >= normal[i + 1]);
const lowK = trace(60, 4, { k: 2.3 });
assert.ok(lowK.strip[baselineBeat + 70] < normal[baselineBeat + 70] - 0.15, 'T wave flattens');
assert.ok(lowK.strip[baselineBeat + 108] > normal[baselineBeat + 108] + 0.15, 'U wave follows T');
const digoxin = trace(60, 4, { digoxinLoad: 1 });
assert.ok(digoxin.strip[baselineBeat + 40] < normal[baselineBeat + 40] - 0.1, 'Depressed digitalis ST');
const effusion = trace(60, 4, { tamponade: 0.9 });
const amplitudes = [0, 250, 500].map(offset => effusion.strip[baselineBeat + offset]);
assert.ok(Math.max(...amplitudes) < 0.6 && Math.abs(amplitudes[0] - amplitudes[1]) > 0.15);
assert.equal(amplitudes[0], amplitudes[2]);
for (const result of [effusion, digoxin, lowK]) assert.deepEqual(result.beats, trace(60, 4).beats);
assert.deepEqual(trace(60, 4, { stemi: 0.13, reperfused: true }).strip, normal);
const highK = trace(60, 4, { k: 8 }).strip;
assert.ok(highK.filter(v => v > 0.45).length > normal.filter(v => v > 0.45).length);

function tPeakDelay(strip) {
  const rPeak = strip.findIndex((v, i) => v > 0.65 && v > strip[i - 1] && v >= strip[i + 1]);
  const repolarization = strip.slice(rPeak + 40, rPeak + 115);
  return (40 + repolarization.indexOf(Math.max(...repolarization))) * 4;
}
const normocalcemic = trace(60, 4, { ca: 1.18 });
const hypocalcemic = trace(60, 4, { ca: 0.75 });
const hypercalcemic = trace(60, 4, { ca: 1.80 });
assert.deepEqual(normocalcemic.strip, normal);
assert.deepEqual(hypocalcemic.beats, normocalcemic.beats);
assert.deepEqual(hypercalcemic.beats, normocalcemic.beats);
assert.ok(tPeakDelay(hypocalcemic.strip) - tPeakDelay(normal) >= 60);
assert.ok(tPeakDelay(normal) - tPeakDelay(hypercalcemic.strip) >= 40);

const inherited = trace(60, 4, { ca: 1.18, traits: [{ id: 'long_qt' }] });
assert.deepEqual(inherited.beats, normocalcemic.beats);
assert.ok(tPeakDelay(inherited.strip) - tPeakDelay(normal) >= 60);

const vf = trace(0, 16, { rhythm: 'vf' });
assert.equal(vf.beats.length, 0);
assert.ok(Math.max(...vf.strip) - Math.min(...vf.strip) > 0.3);
const flat = trace(0, 16, { rhythm: 'asystole' });
assert.equal(flat.beats.length, 0);
assert.ok(flat.strip.every(v => v === 0));

for (const [rhythm, hr] of [['af', 146], ['avnrt', 179], ['complete_block', 38], ['pea', 40], ['monomorphic_vt', 176], ['pulseless_vt', 176]]) {
  const { beats, strip } = trace(hr, 4, { rhythm });
  const peaks = strip.filter((v, i) => v > 0.65 && v > strip[i - 1] && v >= strip[i + 1]);
  assert.ok(beats.length >= 3, `${rhythm}: ventricular tracing has no QRS tones`);
  assert.ok(Math.abs(peaks.length - beats.filter(t => t > 2000).length) <= 1, `${rhythm}: QRS count and tones differ`);
  const intervals = beats.slice(1).map((at, i) => at - beats[i]);
  const variation = Math.max(...intervals) - Math.min(...intervals);
  assert.ok(rhythm === 'af' ? variation > 150 : variation <= 8, `${rhythm}: unexpected RR regularity`);
}

const vt = trace(176, 4, { rhythm: 'monomorphic_vt' });
const pulselessVt = trace(176, 4, { rhythm: 'pulseless_vt' });
assert.deepEqual(vt, pulselessVt, 'Pulse assessment distinguishes the two VT presentations');
const narrow = trace(176, 4, { rhythm: 'avnrt' });
assert.ok(vt.strip.filter(v => v > 0.60).length > narrow.strip.filter(v => v > 0.60).length * 1.8);

const block = trace(38, 4, { rhythm: 'complete_block', atrialRate: 80 });
const atrialPeaks = block.strip.map((v, i) => ({ v, i })).filter(({ v, i }) => v > 0.12 && v < 0.18 &&
  v >= block.strip[i - 1] && v > block.strip[i + 1] && block.beats.every(at => Math.abs(at - (2000 + i * 4)) > 440));
assert.ok(atrialPeaks.length >= 2, 'Complete heart block shows P waves independently of QRS');

console.log('ECG morphology, RR regularity, QRS tones, premature ventricular beats, electrolyte changes, and arrest rhythms passed');
