import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changed, encode, invalid, readAll, transfer, type Field, type Value } from '../src/core/fields.ts';
import { fieldsFor, fileMode, parseFile, toFile } from '../src/core/files.ts';
import { rescaleRange, V1_CR_FIELDS, V1_SERVO_FIELDS, v1ModeOf, v1SampleBlock } from '../src/core/v1.ts';
import { V2_CR_FIELDS, V2_SERVO_FIELDS, v2SampleBlock } from '../src/core/v2.ts';

const cases: [string, Field[], Uint8Array][] = [
  ['V1 servo', V1_SERVO_FIELDS, v1SampleBlock('SA81BHMW', 'servo')],
  ['V1 CR', V1_CR_FIELDS, v1SampleBlock('SA81BHMW', 'cr')],
  ['V2 servo', V2_SERVO_FIELDS, v2SampleBlock('MAXMK2', 'servo')],
  ['V2 CR', V2_CR_FIELDS, v2SampleBlock('MAXMK2', 'cr')],
];
const samples = (f: Field): Value[] => {
  if (f.kind === 'number') return Array.from({ length: f.max - f.min + 1 }, (_, i) => f.min + i);
  if (f.kind === 'toggle') return [true, false, true];
  if (f.kind === 'select') return f.options.map((o) => o.value);
  return ['', 'LEFT ARM', 'twelve chars'];
};

for (const [name, fields, block] of cases) {
  test(`${name}: every value of every setting survives, alone`, () => {
    for (const f of fields) {
      for (const v of samples(f)) {
        const before = readAll(fields, block);
        const out = encode(fields, block, { ...before, [f.key]: v });
        assert.deepEqual(readAll(fields, out), { ...before, [f.key]: v }, `${f.key} = ${v}`);
      }
    }
  });
  test(`${name}: no change means identical bytes`, () => {
    const noisy = block.map((b, i) => (i < 0x26 && b === 0 && i > 0x1a ? 0x5a : b));
    assert.deepEqual(encode(fields, noisy, readAll(fields, noisy)), noisy);
    assert.equal(changed(fields, noisy, readAll(fields, noisy)).length, 0);
  });
}

test('V1 bytes match the documented layout', () => {
  const b = v1SampleBlock('SA81BHMW', 'servo');
  const out = encode(V1_SERVO_FIELDS, b, { range: 200, neutral: -10, power: 255, damping: 300, sensitivity: '2', inversion: true, lostSignal: 'neutral', signal: '900-2100' });
  assert.deepEqual([...out.subarray(0, 7)], [0x32, 0x3e, 0x15, 0x88, 200, 200, 118]);
  assert.deepEqual([out[0x0f], out[0x11], out[0x12], out[0x13]], [235, 255, 255, 255]);
  assert.deepEqual([out[0x0a], out[0x0b], out[0x27], out[0x28], out[0x29], out[0x2a], out[0x2b], out[0x2c]], [1, 44, 1, 44, 1, 44, 1, 44]);
  assert.equal(out[0x0c], 0x30);
  assert.equal(out[0x25], 0x80 | 0x60 | 0x02 | 0x01);
});

test('out-of-range values are refused', () => {
  const b = v1SampleBlock('SA33', 'servo');
  assert.throws(() => encode(V1_SERVO_FIELDS, b, { power: 99 }), /PWM power must be/);
  assert.throws(() => encode(V1_SERVO_FIELDS, b, { range: 256 }));
  assert.throws(() => encode(V1_SERVO_FIELDS, b, { range: 1.5 }));
  assert.throws(() => encode(V1_SERVO_FIELDS, b, { sensitivity: '9' }));
  assert.ok(invalid(V2_SERVO_FIELDS.find((f) => f.key === 'name')!, 'thirteen chars'));
});

test('range is rescaled between signal types like Axon does', () => {
  assert.equal(rescaleRange('500-2500', 'narrow', 200), 100);
  assert.equal(rescaleRange('narrow', '500-2500', 100), 200);
  assert.equal(rescaleRange('500-2500', 'ssr', 255), 103);
  assert.equal(rescaleRange('900-2100', '500-2500', 77), 77);
  assert.equal(rescaleRange('narrow', '500-2500', 200), 255);
});

test('settings files round-trip and are told apart', () => {
  for (const mode of ['servo', 'cr'] as const) {
    const v1 = parseFile(toFile(1, v1SampleBlock('SA33', mode)));
    assert.deepEqual([v1.generation, v1.model, v1ModeOf(v1.block), fileMode(v1, 'servo')], [1, 'SA33', mode, mode]);
    const v2 = parseFile(toFile(2, v2SampleBlock('MINIMK2', mode)));
    assert.deepEqual([v2.generation, v2.model], [2, 'MINIMK2']);
  }
  assert.throws(() => parseFile(new Uint8Array(95)));
  assert.throws(() => parseFile(new Uint8Array(94)));
  assert.throws(() => parseFile(new Uint8Array(95).fill(0xff)));
});

test('moving between modes carries only shared settings', () => {
  const src = encode(V1_SERVO_FIELDS, v1SampleBlock('SA33', 'servo'), { inversion: true, power: 200 });
  const { values, rejected } = transfer(fieldsFor(1, 'servo'), src, fieldsFor(1, 'cr'));
  assert.deepEqual(values, { inversion: true, power: 200 });
  assert.deepEqual(rejected, []);
});
