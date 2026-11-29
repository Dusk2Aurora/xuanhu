const assert = require('node:assert/strict');
require('../prototype/ecg');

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

const normal = trace(60, 4).strip;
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

for (const [rhythm, hr] of [['af', 146], ['avnrt', 179], ['complete_block', 38], ['monomorphic_vt', 176], ['pulseless_vt', 176]]) {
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

console.log('ECG morphology, RR regularity, QRS tones, electrolyte changes, and arrest rhythms passed');
