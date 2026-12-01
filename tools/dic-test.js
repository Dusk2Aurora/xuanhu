'use strict';
const assert = require('node:assert/strict');
const G = require('../prototype/generator.js');
const E = require('../prototype/engine.js');
function bed(init) {
  return E.create({ id: 'dic-test', init: { ...G.BASE, ...init } });
}
function advance(S, minutes) {
  for (let i = 0; i < minutes * 60 && S.running; i++) E.tick(S, 1);
}
const isolated = bed({ fibrinogen: 1, plt: 75, coag: 0.5 });
advance(isolated, 5);
assert.ok(!isolated.visibleDIC);
const infected = bed({ infection: 1 });
infected.tags.push('sepsis');
advance(infected, 35);
assert.ok(infected.visibleDIC);
assert.ok(infected.fibrinogen < 1.55 && infected.plt < 150);
assert.ok(E.dischargeCheck(infected).majorReasons.some(reason => reason.includes('DIC')));
infected.infection = 0;
advance(infected, 50);
assert.ok(infected.running && !infected.visibleDIC);
assert.ok(infected.fibrinogen > 1.75);
const heatCase = G.generate(7, 100, ['heatstroke']);
const heat = E.create(heatCase, heatCase.patient);
for (let i = 0; i < 30 * 60 && heat.running && !heat.visibleDIC; i++) {
  E.tick(heat, 1);
  G.step(heat, 1, E);
}
assert.ok(heat.running && heat.visibleDIC, '持续热射病可在濒死前出现弥漫性渗血');
console.log('DIC progression, observable bleeding, resolution and isolated abnormalities passed');
