/**
 * Simulated programmers and servos for tests and demo mode.
 *
 * They model the documented protocol, including the bootloader. They can show
 * that the app follows that protocol and handles failures. They cannot show that
 * a real servo's bootloader behaves the same way.
 */
import { APP_START, PAGE, type Generation } from './firmware.ts';
import { DeviceGoneError, PRODUCT_ID, REPORT_ID, REPORT_LEN, V1_VENDOR, V2_VENDOR, type Transport } from './transport.ts';
import { V1_BLOCK, v1ModeOf, v1SampleBlock } from './v1.ts';
import { V2_BLOCK, v2SampleBlock } from './v2.ts';
import type { Mode } from './programmer.ts';

export type Fault = 'silent' | 'wrong' | 'unplug';

const PARAMS = { 1: 0x1c00, 2: 0x1c01 } as const;
const LENGTH = { 1: V1_BLOCK, 2: V2_BLOCK } as const;
const LAST_PAGE = 0x1c00;
const FULL_FLASH = (LAST_PAGE - APP_START) / PAGE + 1;

export class SimulatedServo {
  readonly generation: Generation;
  readonly bootId: [number, number];
  readonly memory = new Uint8Array(0x2000).fill(0xff);
  /** False while the program is erased or only partly written. */
  programOk = true;
  private factory: Uint8Array;
  private mode: Mode;

  constructor(generation: Generation, model: string, mode: Mode = 'servo') {
    this.generation = generation;
    this.bootId = generation === 1 ? [0x08, 0x01] : [0x08, 0x22];
    this.factory = generation === 1 ? v1SampleBlock(model, mode) : v2SampleBlock(model, mode);
    this.mode = mode;
    this.memory.set(this.factory, PARAMS[generation]);
  }

  get block() {
    const at = PARAMS[this.generation];
    return this.memory.subarray(at, at + LENGTH[this.generation]);
  }
  reset() { this.block.set(this.factory); }

  identity(): number[] {
    if (this.generation === 1) return this.mode === 'servo' ? [0x03, 0x32, 0x01, 0x02] : [0x04, 0x32, 0x01, 0x02];
    return this.mode === 'servo' ? [0x34, 0x11, 0x22, 0x08] : [0x34, 0x41, 0x22, 0x08];
  }

  /** Called when a flash ran to the end. */
  finish() {
    this.programOk = true;
    this.factory = this.block.slice();
    if (this.generation === 1) this.mode = v1ModeOf(this.block);
    // Axon's V2 build tag at 1AF0 reads ASSV32 for servo mode and ASSV34 for CR mode.
    else this.mode = String.fromCharCode(...this.memory.subarray(0x1af0, 0x1af6)) === 'ASSV34' ? 'cr' : 'servo';
  }
}

export class SimulatedTransport implements Transport {
  readonly simulated = true;
  readonly productId = PRODUCT_ID;
  readonly vendorId: number;
  readonly productName = 'USBBootloaderV1.4';
  servo: SimulatedServo | null;
  /** Fail when the n-th bootloader data packet arrives (1 = first). */
  fault: { at: number; kind: Fault } | null = null;
  /** Every report received, for tests. */
  readonly sent: Uint8Array[] = [];
  unplugged = false;
  source = 2;
  pulse = 1500;

  private generation: Generation;
  private queue: Uint8Array[] = [];
  private boot: { key: Uint8Array | null; packets: number; erased: Set<number>; bytes: number } | null = null;
  private delay: number;

  constructor(generation: Generation, servo: SimulatedServo | null, delay = 0) {
    this.generation = generation;
    this.vendorId = generation === 1 ? V1_VENDOR : V2_VENDOR;
    this.servo = servo;
    this.delay = delay;
  }

  async send(r: Uint8Array) {
    if (this.unplugged) throw new DeviceGoneError();
    if (r.length !== REPORT_LEN || r[0] !== REPORT_ID) throw new Error('Simulator: malformed report');
    this.sent.push(r.slice());
    const reply = this.handle(r);
    if (reply) this.queue.push(reply);
  }

  async receive() {
    if (this.delay) await new Promise((r) => setTimeout(r, this.delay));
    if (this.unplugged) throw new DeviceGoneError();
    return this.queue.shift() ?? null;
  }

  drain() { this.queue.length = 0; }
  async close() {}

  private reply(status: number, echo: number, data: ArrayLike<number> = []): Uint8Array {
    const r = new Uint8Array(REPORT_LEN);
    r[0] = REPORT_ID;
    r[1] = status;
    r[4] = echo;
    r.set(Array.from(data).slice(0, REPORT_LEN - 5), 5);
    return r;
  }

  private handle(r: Uint8Array): Uint8Array | null {
    const cmd = r[1];
    if (cmd >= 0x80 && cmd <= 0x83) return this.bootloader(r);
    const servo = this.boot || !this.servo?.programOk ? null : this.servo;
    const fail = this.reply(this.generation === 1 ? 0 : 0xfa, cmd);
    const at = (r[2] << 8) | r[3];
    const n = r[4];

    if (cmd === 0x91) return this.reply(1, cmd, this.generation === 1 ? [1] : [0x22]);
    if (cmd === 0x90 && this.generation === 1) return this.reply(1, cmd);
    if (this.generation === 2) {
      if (this.boot && (cmd === 0xaf || cmd === 0x8a)) throw new Error('Simulator: V2 programmer frozen by traffic during a bootloader session');
      if (cmd === 0xaf) return this.status();
      if (cmd === 0xaa) this.source = r[3];
      if (cmd === 0xac) this.source = r[3] | r[4] ? 1 : 0;
      if (cmd === 0xab) this.pulse = (r[5] << 8) | r[6];
      if ([0xaa, 0xab, 0xac, 0xb0].includes(cmd)) return this.reply(1, cmd);
    }
    if (cmd === 0x8a) return servo ? this.reply(1, cmd, servo.identity()) : fail;
    if (!servo) return fail;
    if (cmd === 0xcd) return this.reply(1, n, servo.block.subarray(at, at + n));
    if (cmd === 0xcb) {
      if (at + n > servo.block.length) return fail;
      servo.block.set(r.subarray(5, 5 + n), at);
      return this.reply(1, n, r.subarray(5, 5 + n));
    }
    if (cmd === 0x5a) { servo.reset(); return this.reply(1, cmd, [0xaa]); }
    throw new Error(`Simulator: unknown command ${cmd.toString(16)}`);
  }

  private status() {
    const d = new Uint8Array(20);
    d[0] = this.pulse >> 8; d[1] = this.pulse & 0xff;
    const volts = Math.round((5.02 / 3.3 / 5.99) * 4096);
    d[4] = volts >> 8; d[5] = volts & 0xff;
    const amps = this.source ? Math.round((0.14 * 0.6 / 3.3) * 4096) : 0;
    d[8] = amps >> 8; d[9] = amps & 0xff;
    d[10] = this.source;
    d[11] = 3;
    return this.reply(1, 0xaf, d);
  }

  private bootloader(r: Uint8Array): Uint8Array | null {
    const servo = this.servo;
    if (!servo) return this.reply(0, 0);
    const cmd = r[1];
    if (cmd === 0x80) {
      if (this.generation === 2 && this.source !== 0) return this.reply(0, 0);
      this.boot = { key: null, packets: 0, erased: new Set(), bytes: 0 };
      return this.reply(1, 0, [...new TextEncoder().encode('V0.3'), ...servo.bootId]);
    }
    if (!this.boot) return this.reply(0, 0);
    if (cmd === 0x81) {
      this.boot.key = crypto.getRandomValues(new Uint8Array(22));
      return this.reply(1, 0, this.boot.key.map((k, i) => k ^ r[3 + i]));
    }
    if (cmd === 0x83) {
      if (this.boot.erased.size === FULL_FLASH && this.boot.bytes > PAGE) servo.finish();
      this.boot = null;
      return this.reply(1, 0);
    }
    const { key } = this.boot;
    if (!key) return this.reply(0, 0);
    this.boot.packets++;
    if (this.fault?.at === this.boot.packets) {
      const { kind } = this.fault;
      this.fault = null;
      servo.programOk = false;
      if (kind === 'unplug') { this.unplugged = true; this.boot = null; return null; }
      // A fresh bootloader session starts over, so forget what was erased.
      this.boot.erased.clear();
      return kind === 'silent' ? null : this.reply(1, 0, [0xee]);
    }
    const body = r.subarray(3, 25).map((b, i) => b ^ key[i]);
    const address = (body[1] << 8) | body[2];
    if (body[0] === 0x0a) {
      servo.programOk = false;
      servo.memory.fill(0xff, address, address + PAGE);
      this.boot.erased.add(address);
      return this.reply(1, 0, [0x55]);
    }
    if (body[0] !== 0x3a) return this.reply(1, 0, [0xee]);
    const n = body[1];
    const to = (body[2] << 8) | body[3];
    if (!this.boot.erased.has(to - (to % PAGE))) return this.reply(1, 0, [0xee]);
    servo.memory.set(body.subarray(5, 5 + n), to);
    this.boot.bytes += n;
    const sum = body.subarray(1, 5 + n).reduce((a, b) => a + b, 0);
    return this.reply(1, 0, [-sum & 0xff]);
  }
}
