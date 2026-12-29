import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareFlash, readCapture } from '../src/core/capture.ts';
import { APP_END, APP_START, parseFirmware, parseText } from '../src/core/firmware.ts';
import { modelLabel } from '../src/core/programmer.ts';
import { SimulatedServo, SimulatedTransport } from '../src/core/simulator.ts';
import { readAll } from '../src/core/fields.ts';
import { traced } from '../src/core/transport.ts';
import { V1_SERVO_FIELDS, V1Programmer } from '../src/core/v1.ts';
import { V2_SERVO_FIELDS, V2Programmer } from '../src/core/v2.ts';
import { axonFiles, fakeFirmware, fakeText, sha } from './helpers.ts';

test('damaged firmware text is refused', () => {
  const ok = fakeText(1, 'SA33');
  parseText(ok, 1);
  const broken: [string, string][] = [
    ['checksum', ok.replace(/(:10040000)(..)/, (_, a, b) => a + (b === '00' ? '01' : '00'))],
    ['no end', ok.replace(':00000001FF', '')],
    ['truncated', ok.slice(0, ok.length / 2)],
    ['bootloader erase', ok.replace('$0400', '$0200')],
    ['missing erase', ok.replace('$1C00\r\n', '')],
    ['past the end', ok.replace('$1C00', '$1E00')],
    ['header', ok.slice(1)],
    ['junk line', ok.replace('$0600', 'hello')],
  ];
  for (const [why, text] of broken) assert.throws(() => parseText(text, 1), /can't be used/, why);
});

test('files that are not firmware are refused', async () => {
  for (const n of [0, 16, 95, 4096, 70000]) await assert.rejects(parseFirmware(crypto.getRandomValues(new Uint8Array(Math.min(n, 65536)))));
});

test('Axon files', { skip: axonFiles.length ? false : 'no files in firmware/' }, async (t) => {
  for (const { name, data } of axonFiles) {
    await t.test(name, async () => {
      const fw = await parseFirmware(data);
      assert.equal(fw.sha256, sha(data));
      assert.ok(fw.known, 'is one of the checked files');
      assert.ok(modelLabel(fw.model).startsWith('Axon'));
      assert.equal(fw.steps.filter((s) => s.kind === 'erase').length, 13);
      assert.ok([...fw.image.keys()].every((a) => a >= APP_START && a <= APP_END));

      // Flash it to the simulated servo, starting from the opposite mode.
      const from = fw.known.mode === 'cr' ? 'servo' : 'cr';
      const servo = new SimulatedServo(fw.generation, fw.model, from);
      const sim = new SimulatedTransport(fw.generation, servo);
      const p = fw.generation === 1 ? new V1Programmer(sim) : new V2Programmer(sim);
      await p.open();
      await p.flash(fw, { servo: await p.read() });
      const info = await p.read();
      assert.deepEqual([info.mode, info.model], [fw.known.mode, fw.model]);
      for (const [a, v] of fw.image) assert.equal(servo.memory[a], v);
      if (info.mode === 'servo') {
        const values = readAll(fw.generation === 1 ? V1_SERVO_FIELDS : V2_SERVO_FIELDS, info.block);
        t.diagnostic(`${name} defaults ${JSON.stringify(values)}`);
      }

      const flipped = data.slice();
      flipped[flipped.length >> 1] ^= 1;
      await assert.rejects(parseFirmware(flipped), 'one damaged bit is caught');
      await assert.rejects(parseFirmware(data.slice(0, -160)), 'a cut-off download is caught');
    });
  }
});

/** Wrap packets as a USBPcap .pcapng, the way Wireshark on Windows saves them. */
function pcapng(packets: { toDevice: boolean; data: Uint8Array }[]): Uint8Array {
  const block = (type: number, body: Uint8Array) => {
    const len = 12 + Math.ceil(body.length / 4) * 4;
    const b = new Uint8Array(len);
    const v = new DataView(b.buffer);
    v.setUint32(0, type, true); v.setUint32(4, len, true); b.set(body, 8); v.setUint32(len - 4, len, true);
    return b;
  };
  const shb = new Uint8Array(16); new DataView(shb.buffer).setUint32(0, 0x1a2b3c4d, true);
  const idb = new Uint8Array(8); new DataView(idb.buffer).setUint16(0, 249, true);
  const parts = [block(0x0a0d0d0a, shb), block(1, idb)];
  for (const p of packets) {
    const body = new Uint8Array(20 + 27 + 64);
    const v = new DataView(body.buffer);
    v.setUint32(12, 91, true); v.setUint32(16, 91, true);
    v.setUint16(20, 27, true);
    body[36] = p.toDevice ? 0 : 1; v.setUint16(37, 1, true); v.setUint16(39, 5, true);
    body[41] = p.toDevice ? 1 : 0x81; body[42] = 1; v.setUint32(43, 64, true);
    body.set(p.data, 47);
    parts.push(block(6, body));
  }
  return Uint8Array.from(parts.flatMap((p) => [...p]));
}

for (const g of [1, 2] as const) {
  test(`V${g}: recording comparison accepts a true flash and spots differences`, async () => {
    const model = g === 1 ? 'SA33' : 'MINIMK2';
    const fw = fakeFirmware(g, model);
    const log: { toDevice: boolean; data: Uint8Array }[] = [];
    const sim = new SimulatedTransport(g, new SimulatedServo(g, model));
    const t = traced(sim, (d, b) => log.push({ toDevice: d === '>', data: b.slice() }));
    const p = g === 1 ? new V1Programmer(t) : new V2Programmer(t);
    await p.flash(fw, { servo: await p.read() });
    const good = compareFlash(readCapture(pcapng(log)), fw);
    assert.deepEqual(good.problems, []);
    assert.ok(!compareFlash(readCapture(pcapng(log)), fakeFirmware(g, model, 'cr')).ok);
    const i = log.findIndex((x) => x.toDevice && x.data[1] === 0x82);
    assert.ok(!compareFlash(readCapture(pcapng(log.toSpliced(i, 2))), fw).ok);
    assert.ok(!compareFlash([], fw).ok);
  });
}
