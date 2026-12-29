import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changed, encode, readAll, type Values } from '../src/core/fields.ts';
import { exportPresets, importPresets, presetValues, samePreset, type Preset } from '../src/core/presets.ts';
import { V1_CR_FIELDS, V1_SERVO_FIELDS, v1SampleBlock } from '../src/core/v1.ts';
import { V2_SERVO_FIELDS, v2SampleBlock } from '../src/core/v2.ts';

const arm: Preset = { name: 'Arm', generation: 1, mode: 'servo', model: 'SA81BHMW', values: { range: 200, power: 170, inversion: true } };

test('one preset gives several servos the same settings and leaves the rest alone', () => {
  for (const [model, neutral] of [['SA81BHMW', 5], ['SA33', -12]] as const) {
    const block = encode(V1_SERVO_FIELDS, v1SampleBlock(model, 'servo'), { neutral });
    const before = readAll(V1_SERVO_FIELDS, block);
    const { values, skipped } = presetValues(arm, 1, V1_SERVO_FIELDS);
    const out = encode(V1_SERVO_FIELDS, block, { ...before, ...values });
    assert.deepEqual(readAll(V1_SERVO_FIELDS, out), { ...before, ...arm.values });
    assert.deepEqual(skipped, []);
    assert.equal(changed(V1_SERVO_FIELDS, out, { ...before, ...values }).length, 0);
  }
});

test('other mode uses shared settings only; other generation is refused', () => {
  assert.deepEqual(presetValues(arm, 1, V1_CR_FIELDS), { values: { power: 170, inversion: true }, skipped: ['Range'] });
  assert.throws(() => presetValues(arm, 2, V2_SERVO_FIELDS), /V1 servos/);
});

test('files round-trip, with every setting of both generations', () => {
  const all: Preset[] = [
    { ...arm, values: readAll(V1_SERVO_FIELDS, v1SampleBlock('SA33', 'servo')) },
    { ...arm, generation: 2, model: 'MAXMK2', values: readAll(V2_SERVO_FIELDS, v2SampleBlock('MAXMK2', 'servo')) },
  ];
  assert.deepEqual(importPresets(exportPresets(all)), all);
});

test('damaged or unsafe files are refused as a whole', () => {
  const file = (change: object) => exportPresets([arm, { ...arm, ...change } as Preset]);
  const values = (v: object) => file({ values: v as Values });
  for (const text of ['', 'null', '{}', '[]', exportPresets([]), file({ name: ' ' }), file({ name: 'x'.repeat(41) }), file({ generation: 3 }),
    file({ mode: 'x' }), file({ values: null }), values({}), values({ range: 999 }), values({ range: '20' }), values({ inversion: 'yes' }),
    values({ inversion: 1 }), values({ power: 170.5 }), values({ sensitivity: 2 }), values({ constructor: 1 })]) {
    assert.throws(() => importPresets(text), /presets file/, text);
  }
});

test('names match without regard to case, within one servo type', () => {
  assert.ok(samePreset(arm, { ...arm, name: 'ARM' }));
  assert.ok(!samePreset(arm, { ...arm, mode: 'cr' }));
  assert.ok(!samePreset(arm, { ...arm, generation: 2 }));
});
