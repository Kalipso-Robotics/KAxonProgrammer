/** One USB HID conversation with a programmer. Every report is 64 bytes; byte 0 is the report ID (4). */
export interface Transport {
  readonly productId: number;
  readonly vendorId: number;
  readonly productName: string;
  /** True for the built-in simulators. Real-hardware locks check this. */
  readonly simulated: boolean;
  send(report: Uint8Array): Promise<void>;
  /** Next input report, or null on timeout. Rejects if the device is gone. */
  receive(timeoutMs: number): Promise<Uint8Array | null>;
  /** Throw away replies that are already queued. */
  drain(): void;
  close(): Promise<void>;
}

export const REPORT_ID = 0x04;
export const REPORT_LEN = 64;
export const PRODUCT_ID = 0x13aa;
export const V1_VENDOR = 0x0471;
export const V2_VENDOR = 0x0473;

export class DeviceGoneError extends Error {
  constructor(message = 'The programmer was disconnected.') {
    super(message);
    this.name = 'DeviceGoneError';
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export const hex = (b: ArrayLike<number>) =>
  Array.from(b, (x) => x.toString(16).toUpperCase().padStart(2, '0')).join(' ');

/** Build a zero-padded 64-byte report from the bytes that follow the report ID. */
export function report(...payload: number[]): Uint8Array {
  if (payload.length > REPORT_LEN - 1) throw new Error('Packet too long.');
  const r = new Uint8Array(REPORT_LEN);
  r[0] = REPORT_ID;
  r.set(payload, 1);
  return r;
}

export type PacketLog = (direction: '>' | '<', bytes: Uint8Array) => void;

/** Wrap a transport so every packet is reported to `log`. */
export function traced(t: Transport, log: PacketLog): Transport {
  return {
    productId: t.productId,
    vendorId: t.vendorId,
    productName: t.productName,
    simulated: t.simulated,
    async send(r) { log('>', r); await t.send(r); },
    async receive(ms) {
      const r = await t.receive(ms);
      if (r) log('<', r);
      return r;
    },
    drain: () => t.drain(),
    close: () => t.close(),
  };
}
