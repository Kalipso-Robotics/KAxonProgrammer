import type { Field } from './fields.ts';
import type { Firmware, Generation } from './firmware.ts';
import { DeviceGoneError, sleep, type Transport } from './transport.ts';

export type Mode = 'servo' | 'cr';

export interface ServoInfo {
  generation: Generation;
  mode: Mode;
  /** Identity reply, used to notice a swapped servo. */
  identity: string;
  firmware: string;
  /** Model name as stored in the servo, for example SA81BHMW. */
  model: string;
  made: string;
  block: Uint8Array;
  fields: Field[];
  canDefault: boolean;
}

export interface FlashOptions {
  /** Servo as read just before flashing, or null for recovery. */
  servo: ServoInfo | null;
  /** Called right before the first erase. */
  onBeforeErase?(): void | Promise<void>;
  onProgress?(done: number, total: number): void;
}

export class FlashError extends Error {
  /** True once an erase has been sent: the servo needs a full reflash. */
  readonly erased: boolean;
  constructor(message: string, erased: boolean) {
    super(message);
    this.name = 'FlashError';
    this.erased = erased;
  }
}

export class LockedError extends Error {}

const MODELS: Record<string, string> = {
  SA81BHMW: 'Axon MAX+', SA33: 'Axon MINI+', MAXMK2: 'Axon MAX MK2', MINIMK2: 'Axon MINI MK2',
};
export const modelLabel = (model: string) => MODELS[model] ?? (model || 'Unknown servo');

export const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Stored names are ASCII padded with '*'. Returns '' if the area holds anything else. */
export function storedName(b: Uint8Array): string {
  const s = String.fromCharCode(...b);
  return /^[ -~\0]*$/.test(s) ? s.replace(/[*\0 ]/g, '') : '';
}

/** Behaviour shared by both generations. Subclasses speak the actual protocol. */
export abstract class Programmer {
  abstract readonly generation: Generation;
  readonly transport: Transport;
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;

  constructor(transport: Transport) { this.transport = transport; }

  /** Set when a flash failed after erasing. Cleared by a completed flash. */
  needsRecovery = false;
  /** Whether a half-flashed servo may be probed. V2 programmers can freeze if it is. */
  protected readonly probeWhenBroken: boolean = true;

  get busy() { return this.pending > 0; }

  /** Run one operation at a time, so packets from two operations never mix. */
  protected exclusive<T>(fn: () => Promise<T>): Promise<T> {
    this.pending++;
    const run = this.tail.then(fn, fn).finally(() => { this.pending--; });
    this.tail = run.catch(() => {});
    return run;
  }

  protected abstract doOpen(): Promise<void>;
  protected abstract doIdentify(): Promise<string | null>;
  protected abstract doRead(): Promise<ServoInfo>;
  protected abstract doWrite(block: Uint8Array): Promise<void>;
  protected abstract doDefault(): Promise<void>;
  protected abstract doFlash(fw: Firmware, o: FlashOptions): Promise<void>;
  protected abstract doBootCheck(id: [number, number]): Promise<string>;
  /** Block offsets the official software changes. A write may touch nothing else. */
  protected abstract writable(mode: Mode): ReadonlySet<number>;
  protected abstract gates(): { write: boolean; flash: boolean };

  get canWrite() { return this.transport.simulated || this.gates().write; }
  get canFlash() { return this.transport.simulated || this.gates().flash; }

  open() { return this.exclusive(() => this.doOpen()); }
  close() { return this.transport.close(); }

  /** Identity of the attached servo, or null if none answers. */
  probe() {
    return this.exclusive(async () => (this.needsRecovery && !this.probeWhenBroken ? null : this.doIdentify()));
  }
  read() { return this.exclusive(() => this.doRead()); }

  /** Several reads in a row that must agree, to catch a loose cable. */
  private async steadyRead(): Promise<ServoInfo> {
    const first = await this.doRead();
    for (let i = 0; i < 2; i++) {
      const again = await this.doRead();
      if (again.identity !== first.identity || !sameBytes(again.block, first.block)) {
        throw new Error('The servo gave different answers when read twice. Check the servo plug and cable, then try again. Nothing was changed.');
      }
    }
    return first;
  }

  private async mustMatch(base: ServoInfo) {
    const now = await this.steadyRead();
    if (now.identity !== base.identity || !sameBytes(now.block, base.block)) {
      throw new Error('This is not the servo that was read, or its settings changed since. Read it again first. Nothing was written.');
    }
  }

  /** Write settings, then read them back. `base` is the servo as it was read before editing. */
  write(base: ServoInfo, block: Uint8Array): Promise<ServoInfo> {
    return this.exclusive(async () => {
      if (!this.canWrite) throw new LockedError('Writing is still locked for this programmer.');
      const allowed = this.writable(base.mode);
      const touched = [...block.keys()].filter((i) => block[i] !== base.block[i]);
      if (block.length !== base.block.length || touched.some((i) => !allowed.has(i))) {
        throw new Error('Refused: the change would touch data that is not a setting. Nothing was written.');
      }
      await this.mustMatch(base);
      await this.doWrite(block);
      await sleep(this.transport.simulated ? 0 : 100);
      const after = await this.doRead();
      const wrong = [...allowed].filter((i) => after.block[i] !== block[i]);
      if (wrong.length) throw new Error('The servo did not store every setting. Read it again and check the values before using it.');
      return after;
    });
  }

  factoryDefault(base: ServoInfo): Promise<ServoInfo> {
    return this.exclusive(async () => {
      if (!this.canWrite) throw new LockedError('Writing is still locked for this programmer.');
      if (!base.canDefault) throw new Error("Axon's software does not allow a factory default on this servo.");
      await this.mustMatch(base);
      await this.doDefault();
      await sleep(this.transport.simulated ? 0 : 300);
      return this.doRead();
    });
  }

  /** Replace the servo's program. See docs/PROTOCOL.md for the packet sequence. */
  flash(fw: Firmware, o: FlashOptions): Promise<void> {
    return this.exclusive(async () => {
      if (!this.canFlash) throw new LockedError('Flashing is still locked for real servos.');
      if (fw.generation !== this.generation) throw new FlashError(`This file is for a V${fw.generation} servo, but this is a V${this.generation} programmer.`, false);
      if (!fw.known && !this.transport.simulated) throw new FlashError('This file is not one of the Axon files we have checked.', false);
      if (o.servo) {
        await this.mustMatch(o.servo);
        if (o.servo.model !== fw.model) {
          throw new FlashError(`This file is for ${modelLabel(fw.model)}, but the servo is ${modelLabel(o.servo.model)}. Nothing was changed.`, false);
        }
      } else if (!this.needsRecovery || this.probeWhenBroken) {
        const working = await this.doRead().catch((e) => { if (e instanceof DeviceGoneError) throw e; return null; });
        if (working) throw new FlashError('This servo is working, so it does not need recovery. Read it and flash it the normal way.', false);
      }
      try {
        await this.doFlash(fw, o);
        this.needsRecovery = false;
      } catch (e) {
        if (e instanceof FlashError && e.erased) this.needsRecovery = true;
        throw e;
      }
    });
  }

  /** Enter the bootloader and leave again without erasing. Returns the bootloader version. */
  bootCheck(base: ServoInfo, id: [number, number]): Promise<string> {
    return this.exclusive(async () => {
      if (!this.canFlash) throw new LockedError('The bootloader check is still locked for real servos.');
      await this.mustMatch(base);
      return this.doBootCheck(id);
    });
  }

  /** Send every step and stop at the first reply that isn't the expected one. */
  protected async runSteps(
    fw: Firmware, key: Uint8Array, o: FlashOptions,
    exchange: (packet: Uint8Array) => Promise<number | null>,
  ) {
    await o.onBeforeErase?.();
    for (const [i, step] of fw.steps.entries()) {
      const plain = crypto.getRandomValues(new Uint8Array(key.length));
      plain.set(step.body);
      const what = `${step.kind === 'erase' ? 'erasing' : 'writing'} ${step.address.toString(16).toUpperCase().padStart(4, '0')}`;
      let got: number | null;
      try {
        got = await exchange(plain.map((b, n) => b ^ key[n]));
      } catch (e) {
        throw new FlashError(`${e instanceof DeviceGoneError ? 'The programmer was disconnected' : (e as Error).message} while ${what}.`, true);
      }
      if (got !== step.expect) {
        throw new FlashError(`${got === null ? 'No answer' : 'Wrong answer'} from the servo while ${what}.`, true);
      }
      o.onProgress?.(i + 1, fw.steps.length);
    }
  }
}

/** Shared bootloader-handshake checks. */
export const BOOT = { ENTER: 0x80, KEY: 0x81, DATA: 0x82, EXIT: 0x83, KEY_LEN: 22 } as const;

export function checkBoot(data: Uint8Array, id: [number, number]): string {
  if (data[0] !== 0x56) throw new FlashError("The servo's bootloader did not answer. Nothing was erased.", false);
  if (data[4] !== id[0] || data[5] !== id[1]) throw new FlashError('This file does not match the servo\'s bootloader. Nothing was erased.', false);
  return String.fromCharCode(...data.subarray(0, 4));
}
