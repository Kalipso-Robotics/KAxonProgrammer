import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encode, readAll } from '../src/core/fields.ts';
import { FlashError, LockedError, type Programmer } from '../src/core/programmer.ts';
import { SimulatedServo, SimulatedTransport, type Fault } from '../src/core/simulator.ts';
import { V1Programmer } from '../src/core/v1.ts';
import { V2Programmer } from '../src/core/v2.ts';
import type { Generation } from '../src/core/firmware.ts';
import { fakeFirmware } from './helpers.ts';

const MODEL = { 1: 'SA81BHMW', 2: 'MAXMK2' } as const;
const OTHER = { 1: 'SA33', 2: 'MINIMK2' } as const;

async function setup(g: Generation, mode: 'servo' | 'cr' = 'servo') {
  const servo = new SimulatedServo(g, MODEL[g], mode);
  const t = new SimulatedTransport(g, servo);
  const p: Programmer = g === 1 ? new V1Programmer(t) : new V2Programmer(t);
  await p.open();
  return { servo, t, p };
}
/** Same simulator, but the driver believes it is real hardware. */
const asReal = (t: SimulatedTransport) => Object.create(t, { simulated: { value: false } }) as SimulatedTransport;

for (const g of [1, 2] as const) {
  for (const mode of ['servo', 'cr'] as const) {
    test(`V${g} ${mode}: read, write and verify`, async () => {
      const { servo, p } = await setup(g, mode);
      const info = await p.read();
      assert.deepEqual([info.model, info.mode], [MODEL[g], mode]);
      const next = encode(info.fields, info.block, { power: 180, inversion: true });
      const after = await p.write(info, next);
      assert.equal(readAll(info.fields, servo.block).power, 180);
      assert.equal(readAll(info.fields, after.block).inversion, true);
    });
  }

  test(`V${g}: refuses a write after the servo was swapped`, async () => {
    const { t, p } = await setup(g);
    const info = await p.read();
    t.servo = new SimulatedServo(g, OTHER[g]);
    const before = t.servo.block.slice();
    await assert.rejects(p.write(info, encode(info.fields, info.block, { power: 180 })), /not the servo that was read/);
    assert.deepEqual(t.servo.block.slice(), before);
  });

  test(`V${g}: refuses to touch bytes that are not settings`, async () => {
    const { t, p } = await setup(g);
    const info = await p.read();
    const evil = info.block.slice();
    evil[g === 1 ? 0x41 : 48] ^= 1;
    t.sent.length = 0;
    await assert.rejects(p.write(info, evil), /not a setting/);
    assert.equal(t.sent.length, 0);
  });

  test(`V${g}: factory default restores settings`, async () => {
    const { p } = await setup(g);
    const info = await p.read();
    const changed = await p.write(info, encode(info.fields, info.block, { power: 180 }));
    assert.deepEqual((await p.factoryDefault(changed)).block, info.block);
  });

  test(`V${g}: no servo reads as absent`, async () => {
    const { t, p } = await setup(g);
    t.servo = null;
    assert.equal(await p.probe(), null);
    await assert.rejects(p.read(), /No servo found/);
  });

  test(`V${g}: flash servo to CR and back`, async () => {
    const { servo, p } = await setup(g);
    let erasing = 0;
    let last: [number, number] = [0, 0];
    const cr = fakeFirmware(g, MODEL[g], 'cr');
    await p.flash(cr, { servo: await p.read(), onBeforeErase: () => { erasing++; }, onProgress: (a, b) => { last = [a, b]; } });
    for (const [a, v] of cr.image) assert.equal(servo.memory[a], v);
    assert.deepEqual([erasing, last], [1, [cr.steps.length, cr.steps.length]]);
    const info = await p.read();
    assert.equal(info.mode, 'cr');
    await p.flash(fakeFirmware(g, MODEL[g]), { servo: info });
    assert.equal((await p.read()).mode, 'servo');
  });

  test(`V${g}: wrong model and wrong generation are refused before the bootloader`, async () => {
    const { t, p } = await setup(g);
    const servo = await p.read();
    t.sent.length = 0;
    await assert.rejects(p.flash(fakeFirmware(g, OTHER[g]), { servo }), /but the servo is/);
    await assert.rejects(p.flash(fakeFirmware(g === 1 ? 2 : 1, MODEL[g]), { servo }), /V\d programmer/);
    assert.ok(t.sent.every((r) => r[1] < 0x80 || r[1] > 0x83));
  });

  test(`V${g}: wrong bootloader id erases nothing`, async () => {
    const { servo, t, p } = await setup(g);
    servo.bootId[1] ^= 0xff;
    await assert.rejects(p.flash(fakeFirmware(g, MODEL[g]), { servo: await p.read() }), (e) => e instanceof FlashError && !e.erased);
    assert.ok(!t.sent.some((r) => r[1] === 0x82));
    assert.ok(t.sent.some((r) => r[1] === 0x83), 'leaves the bootloader');
    assert.ok(await p.read());
  });

  test(`V${g}: a failure at every packet is reported and recoverable`, async () => {
    const fw = fakeFirmware(g, MODEL[g]);
    for (const kind of ['silent', 'wrong', 'unplug'] as Fault[]) {
      for (let at = 1; at <= fw.steps.length; at++) {
        const { servo, t, p } = await setup(g);
        const info = await p.read();
        t.fault = { at, kind };
        await assert.rejects(p.flash(fw, { servo: info }), (e) => e instanceof FlashError && e.erased, `${kind} at ${at}`);
        assert.equal(await p.probe().catch(() => null), null);
        let again = p;
        if (kind === 'unplug') {
          const t2 = new SimulatedTransport(g, servo);
          again = g === 1 ? new V1Programmer(t2) : new V2Programmer(t2);
          await again.open();
        }
        await again.flash(fw, { servo: null });
        assert.equal((await again.read()).model, MODEL[g]);
      }
    }
  });

  test(`V${g}: recovery refuses a working servo`, async () => {
    const { p } = await setup(g);
    await assert.rejects(p.flash(fakeFirmware(g, MODEL[g]), { servo: null }), /does not need recovery/);
  });

  test(`V${g}: bootloader check erases nothing`, async () => {
    const { servo, t, p } = await setup(g);
    const info = await p.read();
    const memory = servo.memory.slice();
    assert.equal(await p.bootCheck(info, [0x08, g === 1 ? 0x01 : 0x22]), 'V0.3');
    assert.deepEqual(servo.memory, memory);
    assert.ok(!t.sent.some((r) => r[1] === 0x82));
    assert.ok(await p.read());
  });

  test(`V${g}: flashing is locked on real hardware`, async () => {
    const { t } = await setup(g);
    const p: Programmer = g === 1 ? new V1Programmer(asReal(t)) : new V2Programmer(asReal(t));
    const info = await p.read();
    t.sent.length = 0;
    await assert.rejects(p.flash(fakeFirmware(g, MODEL[g]), { servo: info }), LockedError);
    await assert.rejects(p.bootCheck(info, [8, 1]), LockedError);
    assert.equal(t.sent.length, 0);
  });
}

test('V2: writing is locked on real hardware', async () => {
  const { t } = await setup(2);
  const p = new V2Programmer(asReal(t));
  const info = await p.read();
  t.sent.length = 0;
  await assert.rejects(p.write(info, info.block), LockedError);
  await assert.rejects(p.pulse(1500), /locked/);
  assert.equal(t.sent.length, 0);
});

test('V2: status, pulse and joystick', async () => {
  const { t } = await setup(2);
  const p = new V2Programmer(t);
  assert.ok(Math.abs((await p.status()).volts - 5.02) < 0.01);
  await p.pulse(1800);
  assert.deepEqual([(await p.status()).source, (await p.status()).pulse], ['usb', 1800]);
  await assert.rejects(p.pulse(2600));
  await p.useJoystick();
  assert.equal((await p.status()).source, 'joystick');
});

test('operations never overlap', async () => {
  const { p } = await setup(1);
  const all = await Promise.all([p.read(), p.probe(), p.read(), p.probe()]);
  assert.deepEqual(all.map(Boolean), [true, true, true, true]);
});
