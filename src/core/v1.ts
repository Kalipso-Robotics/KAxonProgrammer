/**
 * V1: the original Axon programmer (0471:13AA) with MAX+, MINI+ and MICRO+.
 * Packet and block layouts: docs/PROTOCOL.md.
 */
import { encode, number, percent, toggle, type Field, type SelectField } from './fields.ts';
import type { Firmware } from './firmware.ts';
import { GATES } from './gates.ts';
import { BOOT, checkBoot, FlashError, Programmer, storedName, type FlashOptions, type Mode, type ServoInfo } from './programmer.ts';
import { report, sleep } from './transport.ts';

export const V1_BLOCK = 95;
const CHUNK = 59;
const FLAGS = 0x25;
const CMD = { SET_MODE: 0x90, GET_MODE: 0x91, IDENTIFY: 0x8a, READ: 0xcd, WRITE: 0xcb, DEFAULT: 0x5a } as const;

const u16 = (b: Uint8Array, i: number) => (b[i] << 8) | b[i + 1];
const put16 = (b: Uint8Array, i: number, v: number) => { b[i] = v >> 8; b[i + 1] = v & 0xff; };
/** Some servos keep the live power and damping in a second slot. */
const alternate = (b: Uint8Array) => (b[0x26] & 0x40) !== 0;

const SIGNALS: Record<string, { label: string; hi: number; lo: number; flag: number; scale: number }> = {
  '500-2500': { label: '500 – 2500 µs (normal)', hi: 0x3bd0, lo: 0x0bf6, flag: 0, scale: 1 },
  '900-2100': { label: '900 – 2100 µs', hi: 0x323e, lo: 0x1588, flag: 0, scale: 1 },
  '1100-1900': { label: '1100 – 1900 µs', hi: 0x2d75, lo: 0x1a51, flag: 0, scale: 1 },
  narrow: { label: 'Narrow band, 450 – 1050 µs', hi: 0x191f, lo: 0x0ac4, flag: 0x08, scale: 2 },
  ssr: { label: 'Sanwa SSR, 130 – 470 µs', hi: 0x0b3e, lo: 0x031c, flag: 0x04, scale: 2.47 },
};

/** Axon's software rescales Range when the signal type changes, so travel stays similar. */
export const rescaleRange = (from: string, to: string, range: number) =>
  Math.min(255, Math.max(1, Math.trunc((range * SIGNALS[from].scale) / SIGNALS[to].scale + 1e-9)));

const inversion: Field = {
  ...toggle(FLAGS, 0x02, { key: 'inversion', label: 'Inversion', group: 'Motion', help: 'Reverses the direction of rotation.' }),
  kind: 'toggle',
  // Bit 0 flips together with bit 1, as Axon's software does.
  write: (b, on) => { if (((b[FLAGS] & 0x02) !== 0) !== on) b[FLAGS] ^= 0x03; },
};

const signal: SelectField = {
  kind: 'select', key: 'signal', label: 'Signal type', group: 'Signal',
  help: 'Leave on 500 – 2500 µs for FTC.',
  options: Object.entries(SIGNALS).map(([value, s]) => ({ value, label: s.label })),
  read(b) {
    if (b[FLAGS] & 0x08) return 'narrow';
    if (b[FLAGS] & 0x04) return 'ssr';
    const us = u16(b, 0) * (8 / 49);
    return us > 2450 ? '500-2500' : us > 2005 ? '900-2100' : '1100-1900';
  },
  write(b, v) {
    const s = SIGNALS[v];
    b[FLAGS] = (b[FLAGS] & ~0x0c) | s.flag;
    put16(b, 0, s.hi);
    put16(b, 2, s.lo);
  },
};

const lostSignal = (flagsAt: number, keep: number, neutral: number, clear: number): SelectField => ({
  kind: 'select', key: 'lostSignal', label: 'If the signal is lost', group: 'Signal',
  help: 'Called "Lose PPM Protection" in Axon\'s software.',
  options: [{ value: 'release', label: 'Release' }, { value: 'keep', label: 'Keep position' }, { value: 'neutral', label: 'Go to neutral' }],
  read: (b) => (b[flagsAt] & keep ? (b[flagsAt] & (neutral & ~keep) ? 'neutral' : 'keep') : 'release'),
  write: (b, v) => { b[flagsAt] = (b[flagsAt] & ~clear) | (v === 'keep' ? keep : v === 'neutral' ? neutral : 0); },
});
export { lostSignal };

const stage = (n: number): Field[] => [
  percent(0x35 + 2 * (n - 1), { key: `ol${n}Power`, label: `Stage ${n} power`, group: 'Overload protection', min: 74, max: 255 }),
  number(0x36 + 2 * (n - 1), { key: `ol${n}Time`, label: `Stage ${n} after`, group: 'Overload protection', min: 0, max: 102, scale: 0.102, unit: 's', decimals: 1 }),
];

export const V1_SERVO_FIELDS: Field[] = [
  number(4, {
    key: 'range', label: 'Range', group: 'Motion', min: 1, max: 255, help: 'Total travel. 255 is about 355°.',
    write: (b, v) => { b[4] = v; b[5] = v; },
  }),
  number(6, {
    key: 'neutral', label: 'Neutral', group: 'Motion', min: -127, max: 127, help: 'Shifts the center position. Large shifts can cause side effects.',
    read: (b) => b[6] - 0x80, write: (b, v) => { b[6] = v + 0x80; },
  }),
  inversion,
  toggle(FLAGS, 0x10, { key: 'softStart', label: 'Soft start', group: 'Motion', help: 'Limits how fast the servo starts moving.' }),
  percent(0x12, {
    key: 'power', label: 'PWM power', group: 'Power and feel', min: 100, max: 255, help: 'Maximum motor power.',
    read: (b) => (alternate(b) ? b[0x13] : b[0x12]),
    write: (b, v) => { b[0x11] = b[0x12] = b[0x13] = v; b[0x0f] = v - 20; },
  }),
  {
    kind: 'select', key: 'sensitivity', label: 'Sensitivity', group: 'Power and feel', help: 'Smallest signal change the servo reacts to.',
    options: [{ value: '0', label: 'Ultra high' }, { value: '1', label: 'High' }, { value: '2', label: 'Medium' }, { value: '3', label: 'Low' }],
    read: (b) => String(Math.min(3, Math.max(0, (b[0x0c] >> 4) - 1))),
    write: (b, v) => { b[0x0c] = (Number(v) + 1) << 4; },
  },
  number(0x0a, {
    key: 'damping', label: 'Damping', group: 'Power and feel', min: 50, max: 600, help: 'Axon recommends leaving this alone.',
    read: (b) => u16(b, alternate(b) ? 0x27 : 0x0a),
    write: (b, v) => { for (const i of [0x0a, 0x27, 0x29, 0x2b]) put16(b, i, v); },
  }),
  signal,
  lostSignal(FLAGS, 0x40, 0x60, 0x60),
  toggle(FLAGS, 0x80, { key: 'overload', label: 'Overload protection', group: 'Overload protection', help: 'Cuts power in stages when the servo is stalled.' }),
  ...stage(1), ...stage(2), ...stage(3),
];

export const V1_CR_FIELDS: Field[] = [
  inversion,
  percent(0x12, { key: 'power', label: 'PWM power', group: 'Power and feel', min: 100, max: 255, help: 'Maximum motor power.' }),
  number(0x36, { key: 'proptl', label: 'ProPTL', group: 'Overload protection', min: 0, max: 255, scale: 0.1, unit: 's', decimals: 1, help: 'Protection delay. Standard three-stage protection is not available in CR mode.' }),
];

const between = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const WRITABLE: Record<Mode, ReadonlySet<number>> = {
  servo: new Set([...between(0, 6), 0x0a, 0x0b, 0x0c, 0x0f, 0x11, 0x12, 0x13, FLAGS, ...between(0x27, 0x2c), ...between(0x35, 0x3a)]),
  cr: new Set([0x12, FLAGS, 0x36]),
};

export const v1Model = (b: Uint8Array) => storedName(b.subarray(0x40, 0x48));

/** Best guess at a saved block's mode; `.svo` files don't say. Servo mode keeps Range twice. */
export const v1ModeOf = (b: Uint8Array): Mode => (b[4] === b[5] && b[0x0c] >> 4 <= 4 ? 'servo' : 'cr');

/** Why a block can't be real servo settings, or null. */
export function v1Damaged(b: Uint8Array): string | null {
  if (b.length !== V1_BLOCK) return 'it has the wrong size';
  if (b.every((x) => x === b[0])) return 'it is blank';
  if (!v1Model(b)) return 'it has no model name';
  return null;
}

export class V1Programmer extends Programmer {
  readonly generation = 1;
  protected gates() { return { write: true, flash: GATES.v1Flash }; }
  protected writable(mode: Mode) { return WRITABLE[mode]; }

  private get gap() { return this.transport.simulated ? 0 : 25; }

  private async exchange(packet: Uint8Array, timeout = 1000): Promise<Uint8Array | null> {
    this.transport.drain();
    await this.transport.send(packet);
    return this.transport.receive(timeout);
  }

  private async memRead(cmd: number, address: number, length: number): Promise<Uint8Array | null> {
    const out = new Uint8Array(length);
    for (let off = 0; off < length; off += CHUNK) {
      const n = Math.min(CHUNK, length - off);
      const at = address + off;
      if (this.gap) await sleep(this.gap);
      const r = await this.exchange(report(cmd, at >> 8, at & 0xff, n));
      if (!r) throw new Error('The programmer did not answer. Unplug its USB cable, plug it back in and connect again.');
      if (r[1] === 0 || r[2] !== 0) return null;
      out.set(r.subarray(5, 5 + n), off);
    }
    return out;
  }

  private async memWrite(cmd: number, address: number, data: Uint8Array) {
    for (let off = 0; off < data.length; off += CHUNK) {
      const part = data.subarray(off, off + CHUNK);
      const at = address + off;
      if (this.gap) await sleep(this.gap);
      const r = await this.exchange(report(cmd, at >> 8, at & 0xff, part.length, ...part));
      if (!r || r[1] === 0) throw new Error('The servo did not accept the write. Read it again to see what it stored.');
    }
  }

  protected async doOpen() {
    let mode = await this.memRead(CMD.GET_MODE, 0, 32);
    if (mode?.[0] === 0) {
      await this.memWrite(CMD.SET_MODE, 0x0100, mode);
      mode = await this.memRead(CMD.GET_MODE, 0, 32);
    }
    if (mode?.[0] !== 1) throw new Error('The programmer is not ready. Unplug it, plug it back in and connect again.');
  }

  private identifyRaw() { return this.memRead(CMD.IDENTIFY, 0, 4); }

  protected async doIdentify() {
    const id = await this.identifyRaw();
    return id && id[0] !== 0 ? id.join('.') : null;
  }

  protected async doRead(): Promise<ServoInfo> {
    const id = await this.identifyRaw();
    if (!id) throw new Error('No servo found. Check that it is plugged into the programmer the right way round.');
    const mode: Mode | null = id[0] === 3 && id[2] === 1 ? 'servo' : id[0] === 4 ? 'cr' : null;
    if (!mode) throw new Error(`This servo type (${id[0].toString(16)}) is not supported.`);
    const block = await this.memRead(CMD.READ, 0, V1_BLOCK);
    if (!block) throw new Error('Could not read the servo settings. Check the plug and try again.');
    const why = v1Damaged(block);
    if (why) throw new Error(`The servo's settings look wrong: ${why}. Check the plug and read again.`);
    const [day, month, year] = block.subarray(0x30, 0x33);
    return {
      generation: 1, mode, block,
      identity: id.join('.'),
      firmware: `V${Array.from(id.subarray(1), (x) => x.toString(16).toUpperCase().padStart(2, '0')).join('')}`,
      model: v1Model(block),
      made: `${2000 + year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
      fields: mode === 'servo' ? V1_SERVO_FIELDS : V1_CR_FIELDS,
      // Axon's software only offers this in servo mode, for servos made since May 2020.
      canDefault: mode === 'servo' && year * 12 + month >= 20 * 12 + 5,
    };
  }

  protected doWrite(block: Uint8Array) { return this.memWrite(CMD.WRITE, 0, block); }

  protected async doDefault() {
    const r = await this.memRead(CMD.DEFAULT, 0, 1);
    if (r?.[0] !== 0xaa) throw new Error('The servo refused the factory default.');
  }

  // ---- bootloader ----

  private async boot(cmd: number, payload: Uint8Array, timeout = 3000): Promise<Uint8Array | null> {
    const r = await this.exchange(report(cmd, payload.length, ...payload), timeout);
    return r && r[1] !== 0 && r[2] === 0 ? r.subarray(5) : null;
  }

  private bootExit() {
    const p = new Uint8Array(BOOT.KEY_LEN).fill(0xff);
    p[1] = 0x55;
    p[2] = 0xaa;
    return this.boot(BOOT.EXIT, p).catch(() => null);
  }

  private async bootEnter(id: [number, number]) {
    const hello = await this.boot(BOOT.ENTER, Uint8Array.of(1, 2, 3, 4));
    if (!hello) throw new FlashError("The servo's bootloader did not answer. Nothing was erased.", false);
    const version = checkBoot(hello, id);
    if (version[1] === '0' && version[3] === '2') throw new FlashError("This servo's bootloader is too old to update. Nothing was erased.", false);
    const sent = crypto.getRandomValues(new Uint8Array(BOOT.KEY_LEN));
    const reply = await this.boot(BOOT.KEY, sent);
    if (!reply) throw new FlashError('The bootloader key exchange failed. Nothing was erased.', false);
    return { version, key: sent.map((b, i) => b ^ reply[i]) };
  }

  protected async doBootCheck(id: [number, number]) {
    try {
      return (await this.bootEnter(id)).version;
    } finally {
      await this.bootExit();
    }
  }

  protected async doFlash(fw: Firmware, o: FlashOptions) {
    // Axon's tool switches newer programmers to another mode when no servo answers.
    const raw = !o.servo && this.transport.productName > '1.2';
    if (raw) await this.exchange(report(CMD.SET_MODE, 0));
    try {
      const { key } = await this.bootEnter(fw.id);
      await this.runSteps(fw, key, o, async (p) => (await this.boot(BOOT.DATA, p))?.[0] ?? null);
    } finally {
      // Sent after errors too, as Axon's tool does.
      await this.bootExit();
      if (raw) await this.exchange(report(CMD.SET_MODE, 1)).catch(() => null);
    }
  }
}

/** Block for a simulated servo, built from ordinary setting values. */
export function v1SampleBlock(model: string, mode: Mode): Uint8Array {
  const b = new Uint8Array(V1_BLOCK);
  b.set([0x3b, 0xd0, 0x0b, 0xf6]);
  b[6] = 0x80;
  b.set([15, 6, 23], 0x30);
  b.set(new TextEncoder().encode(model.padEnd(8, '*')), 0x40);
  if (mode === 'cr') {
    b[4] = 36; b[5] = 33; b[0x0c] = 0xfa; b[0x12] = 220; b[0x36] = 30;
    return b;
  }
  return encode(V1_SERVO_FIELDS, b, {
    range: 130, power: 230, damping: 85, sensitivity: '0', overload: true,
    ol1Power: 150, ol1Time: 50, ol2Power: 120, ol2Time: 80, ol3Power: 100, ol3Time: 100,
  });
}
