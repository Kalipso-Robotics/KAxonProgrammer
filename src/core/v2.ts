/**
 * V2: the Axon Programmer MK2 (0473:13AA) with MAX MK2 and MINI MK2.
 * Packet and block layouts: docs/PROTOCOL.md.
 */
import { encode, number, percent, toggle, type Field } from './fields.ts';
import type { Firmware } from './firmware.ts';
import { GATES } from './gates.ts';
import { BOOT, checkBoot, FlashError, Programmer, sameBytes, storedName, type FlashOptions, type Mode, type ServoInfo } from './programmer.ts';
import { report, sleep } from './transport.ts';
import { lostSignal } from './v1.ts';

export const V2_BLOCK = 59;
const WRITE_LEN = 44;
const FLAGS = 20;
const MAX_VOLTS = 9.1;
const CMD = {
  IDENTIFY: 0x91, STATUS: 0xaf, POWER: 0xb0, SOURCE: 0xaa, PULSE_SET: 0xab, PULSE_ENABLE: 0xac,
  DETECT: 0x8a, READ: 0xcd, WRITE: 0xcb, DEFAULT: 0x5a,
} as const;

export interface V2Status {
  volts: number; amps: number; pulse: number;
  source: 'none' | 'usb' | 'joystick' | 'receiver';
  powered: boolean;
}

const power = percent(6, { key: 'power', label: 'PWM power', group: 'Power and feel', min: 26, max: 255, help: 'Maximum motor power.' });
const inversion = toggle(FLAGS, 0x01, { key: 'inversion', label: 'Inversion', group: 'Motion', help: 'Reverses the direction of rotation.' });
const beep = toggle(26, 0x01, { key: 'beep', label: 'Power-on sound', group: 'Other' });

const stage = (n: number): Field[] => [
  percent(11 + n, { key: `ol${n}Power`, label: `Stage ${n} power`, group: 'Overload protection', min: 26, max: 255 }),
  number(14 + n, { key: `ol${n}Time`, label: `Stage ${n} after`, group: 'Overload protection', min: 0, max: 156, scale: 0.077, unit: 's', decimals: 1 }),
];

export const V2_SERVO_FIELDS: Field[] = [
  number(9, { key: 'left', label: 'Left range', group: 'Motion', min: 10, max: 255, help: 'Travel to the left of neutral. Factory value is 250.' }),
  number(8, { key: 'right', label: 'Right range', group: 'Motion', min: 10, max: 255, help: 'Travel to the right of neutral. Factory value is 250.' }),
  number(22, {
    key: 'neutral', label: 'Neutral', group: 'Motion', min: -25, max: 25, help: 'Shifts the center position.',
    read: (b) => new DataView(b.buffer, b.byteOffset).getInt16(22, true),
    write: (b, v) => new DataView(b.buffer, b.byteOffset).setInt16(22, v, true),
  }),
  inversion,
  number(10, {
    key: 'softStart', label: 'Soft start level', group: 'Motion', min: 1, max: 11,
    read: (b) => (b[10] > 10 ? 11 : b[10]), write: (b, v) => { b[10] = v === 11 ? 0xff : v; },
  }),
  power,
  {
    kind: 'select', key: 'sensitivity', label: 'Sensitivity', group: 'Power and feel', help: 'Smallest signal change the servo reacts to.',
    options: [{ value: '25', label: 'Ultra high' }, { value: '50', label: 'High' }, { value: '100', label: 'Medium' }, { value: '150', label: 'Low' }],
    read: (b) => (b[2] <= 25 ? '25' : b[2] <= 50 ? '50' : b[2] <= 100 ? '100' : '150'),
    write: (b, v) => { b[2] = Number(v); },
  },
  number(1, { key: 'damping', label: 'Damping', group: 'Power and feel', min: 1, max: 255 }),
  {
    kind: 'select', key: 'signal', label: 'Signal type', group: 'Signal', help: 'Leave on Normal for FTC.',
    options: [{ value: 'normal', label: 'Normal' }, { value: 'sanwa', label: 'Sanwa SR' }, { value: 'futaba-sr', label: 'Futaba SR' }, { value: 'futaba-ur', label: 'Futaba UR' }],
    read: (b) => (b[FLAGS] & 0x10 ? 'futaba-sr' : b[FLAGS] & 0x80 ? (b[18] === 143 ? 'futaba-ur' : 'sanwa') : 'normal'),
    write: (b, v) => {
      b[FLAGS] = (b[FLAGS] & 0x6f) | (v === 'futaba-sr' ? 0x10 : v === 'normal' ? 0 : 0x80);
      if (v !== 'futaba-sr') b[18] = v === 'futaba-ur' ? 143 : 220;
    },
  },
  lostSignal(FLAGS, 0x40, 0x48, 0x48),
  ...stage(1), ...stage(2), ...stage(3),
  beep,
  {
    kind: 'text', key: 'name', label: 'Name', group: 'Other', maxLength: 12, help: 'A label stored in the servo.',
    read: (b) => String.fromCharCode(...b.subarray(32, 44)).replace(/[*\0]+$/, ''),
    write: (b, v) => { b.set(new TextEncoder().encode(v.padEnd(12, '*')), 32); },
  },
];

export const V2_CR_FIELDS: Field[] = [
  inversion,
  power,
  number(15, { key: 'proptl', label: 'ProPTL', group: 'Overload protection', min: 1, max: 250, scale: 0.1, unit: 's', decimals: 1, help: 'Protection delay. Standard three-stage protection is not available in CR mode.' }),
  beep,
];

const WRITABLE: Record<Mode, ReadonlySet<number>> = {
  servo: new Set([1, 2, 6, 8, 9, 10, 12, 13, 14, 15, 16, 17, 18, FLAGS, 22, 23, 26, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43]),
  cr: new Set([6, 15, FLAGS, 26]),
};

export const v2Model = (b: Uint8Array) => storedName(b.subarray(47, 59));

export function v2Damaged(b: Uint8Array): string | null {
  if (b.length !== V2_BLOCK) return 'it has the wrong size';
  if (b.every((x) => x === b[0])) return 'it is blank';
  if (!v2Model(b)) return 'it has no model name';
  return null;
}

const w16 = (v: number) => [v >> 8, v & 0xff];

export class V2Programmer extends Programmer {
  readonly generation = 2;
  protected override readonly probeWhenBroken = false;
  protected gates() { return { write: GATES.v2Write, flash: GATES.v2Flash }; }
  protected writable(mode: Mode) { return WRITABLE[mode]; }

  /** `match` is the value expected in reply[4]; stale replies are skipped. */
  private async exchange(packet: Uint8Array, match?: number, timeout = 400): Promise<Uint8Array | null> {
    this.transport.drain();
    await this.transport.send(packet);
    for (let i = 0; i < 3; i++) {
      const r = await this.transport.receive(timeout);
      if (!r) return null;
      if (match === undefined || r[4] === match) return r;
    }
    return null;
  }

  private pause(ms: number) { return sleep(this.transport.simulated ? 0 : ms); }

  protected async doOpen() {
    const r = await this.exchange(report(CMD.IDENTIFY));
    if (r?.[5] !== 0x22) throw new Error('The programmer did not answer. Unplug its USB cable, plug it back in and connect again.');
  }

  private async doStatus(): Promise<V2Status> {
    const r = await this.exchange(report(CMD.STATUS), CMD.STATUS);
    if (!r) throw new Error('The programmer stopped answering. Unplug its USB cable, plug it back in and connect again.');
    const amps = (((r[13] << 8) | r[14]) / 4096) * (3.3 / 0.6);
    return {
      pulse: (r[5] << 8) | r[6],
      volts: (((r[9] << 8) | r[10]) / 4096) * 3.3 * 5.99,
      amps: amps < 0.08 ? 0 : amps,
      source: ({ 0: 'none', 1: 'usb', 3: 'receiver' } as const)[r[15]] ?? 'joystick',
      powered: r[16] === 3,
    };
  }
  status() { return this.exclusive(() => this.doStatus()); }

  private async powerServo() {
    const s = await this.doStatus();
    if (s.powered) return;
    if (s.volts > MAX_VOLTS) throw new Error(`The supply is ${s.volts.toFixed(1)} V, which is too high for the servo. Use at most 8.4 V.`);
    await this.exchange(report(CMD.POWER, 0, 1));
    await this.pause(600);
  }

  /** Drive the servo from the computer at `us` microseconds. */
  pulse(us: number) {
    return this.exclusive(async () => {
      if (!this.canWrite) throw new LockedMotion();
      if (!Number.isInteger(us) || us < 500 || us > 2500) throw new Error('Pulse must be 500 to 2500 µs.');
      if ((await this.doStatus()).source !== 'usb') {
        await this.exchange(report(CMD.PULSE_ENABLE, 0, ...w16(20000), ...w16(us), ...w16(2500), ...w16(500), ...w16(1500), ...w16(20000)));
        await this.pause(100);
      }
      await this.exchange(report(CMD.PULSE_SET, 0, 0, 0, ...w16(us)));
    });
  }
  private async signalOff() {
    await this.exchange(report(CMD.PULSE_ENABLE, 0, 0, 0, 0, 0, ...w16(2500), ...w16(500), ...w16(1500), ...w16(20000)));
  }
  pulseOff() { return this.exclusive(() => this.signalOff()); }
  useJoystick() { return this.exclusive(async () => { await this.exchange(report(CMD.SOURCE, 0, 2)); }); }

  private async detect() {
    const r = await this.exchange(report(CMD.DETECT, 0, 0, 4), CMD.DETECT);
    return r && r[1] === 1 && r[7] === 0x22 && (r[5] === 0x34 || r[5] === 0x04) ? r.slice(5, 9) : null;
  }

  protected async doIdentify() {
    return (await this.detect())?.join('.') ?? null;
  }

  protected async doRead(): Promise<ServoInfo> {
    await this.powerServo();
    let id: Uint8Array | null = null;
    for (let i = 0; i < 5 && !id; i++) {
      if (i) await this.pause(200);
      id = await this.detect();
    }
    if (!id) throw new Error('No servo found. Check that it is plugged into the programmer the right way round.');
    const r = await this.exchange(report(CMD.READ, 0, 0, V2_BLOCK), V2_BLOCK);
    if (r?.[1] !== 1) throw new Error('Could not read the servo settings. Check the plug and try again.');
    const block = r.slice(5, 5 + V2_BLOCK);
    const why = v2Damaged(block);
    if (why) throw new Error(`The servo's settings look wrong: ${why}. Check the plug and read again.`);
    const mode: Mode = id[1] === 0x41 || id[1] === 0x31 ? 'cr' : 'servo';
    return {
      generation: 2, mode, block,
      identity: id.join('.'),
      firmware: `AISV${Array.from(id.subarray(1), (x) => x.toString(16).toUpperCase().padStart(2, '0')).join('')}`,
      model: v2Model(block),
      made: `${2000 + block[46]}-${String(block[45]).padStart(2, '0')}-${String(block[44]).padStart(2, '0')}`,
      fields: mode === 'servo' ? V2_SERVO_FIELDS : V2_CR_FIELDS,
      canDefault: true,
    };
  }

  protected async doWrite(block: Uint8Array) {
    // Axon's software sends the whole block but asks for only the first 44 bytes to be stored.
    const r = await this.exchange(report(CMD.WRITE, 0, 0, WRITE_LEN, ...block), WRITE_LEN, 1000);
    if (r?.[1] !== 1) throw new Error('The servo did not accept the write. Read it again to see what it stored.');
  }

  protected async doDefault() {
    const r = await this.exchange(report(CMD.DEFAULT, 0, 0, 1), CMD.DEFAULT, 1000);
    if (r?.[5] !== 0xaa) throw new Error('The servo refused the factory default.');
  }

  // ---- bootloader ----

  private bootExit() {
    return this.exchange(report(BOOT.EXIT, BOOT.KEY_LEN, 0, 0, 0xff, 0x55, 0xaa), undefined, 3000).catch(() => null);
  }

  private async bootEnter(id: [number, number]) {
    // A signal left on corrupts bootloader replies and can freeze the programmer.
    // After a failed flash the signal is already off and the servo may still be in its
    // bootloader, where even a status request can cause the freeze, so ask nothing.
    if (!this.needsRecovery && (await this.doStatus()).source !== 'none') {
      await this.signalOff();
      await this.pause(300);
      if ((await this.doStatus()).source !== 'none') throw new FlashError("The programmer's signal output could not be switched off. Nothing was erased.", false);
    }
    try {
      const hello = await this.exchange(report(BOOT.ENTER, 4, 1, 2, 3, 4), undefined, 3000);
      if (hello?.[1] !== 1) throw new FlashError("The servo's bootloader did not answer. Nothing was erased.", false);
      const version = checkBoot(hello.subarray(5), id);
      const sent = crypto.getRandomValues(new Uint8Array(BOOT.KEY_LEN));
      const reply = await this.exchange(report(BOOT.KEY, BOOT.KEY_LEN, ...sent), undefined, 3000);
      if (reply?.[1] !== 1 || sameBytes(reply.subarray(3, 3 + BOOT.KEY_LEN), sent)) {
        throw new FlashError('The bootloader key exchange failed. Nothing was erased.', false);
      }
      return { version, key: sent.map((b, i) => b ^ reply[5 + i]) };
    } catch (e) {
      await this.bootExit();
      throw e;
    }
  }

  protected async doBootCheck(id: [number, number]) {
    const { version } = await this.bootEnter(id);
    await this.bootExit();
    return version;
  }

  protected async doFlash(fw: Firmware, o: FlashOptions) {
    if (!this.needsRecovery) await this.powerServo();
    const { key } = await this.bootEnter(fw.id);
    // After a failed step the servo stays in its bootloader, ready for another try.
    await this.runSteps(fw, key, o, async (p) => {
      const r = await this.exchange(report(BOOT.DATA, BOOT.KEY_LEN, ...p), undefined, 1500);
      return r ? r[5] : null;
    });
    await this.bootExit();
  }
}

class LockedMotion extends Error {
  constructor() { super('Driving the servo is still locked for this programmer.'); }
}

export function v2SampleBlock(model: string, mode: Mode): Uint8Array {
  const b = new Uint8Array(V2_BLOCK);
  b[0] = 60; b[7] = 40; b[18] = 220;
  b.fill(0x2a, 32, 44);
  b.set([20, 8, 25], 44);
  b.set(new TextEncoder().encode(model.padEnd(12, '*')), 47);
  if (mode === 'cr') return encode(V2_CR_FIELDS, b, { power: 255, proptl: 30, beep: true });
  return encode(V2_SERVO_FIELDS, b, {
    left: 250, right: 250, softStart: 11, power: 255, sensitivity: '25', damping: 120, beep: true,
    ol1Power: 200, ol1Time: 40, ol2Power: 150, ol2Time: 65, ol3Power: 100, ol3Time: 90,
  });
}
