import { DeviceGoneError, PRODUCT_ID, REPORT_ID, REPORT_LEN, V1_VENDOR, V2_VENDOR, type Transport } from './transport.ts';

const isAxon = (d: HIDDevice) =>
  d.productId === PRODUCT_ID && (d.vendorId === V1_VENDOR || d.vendorId === V2_VENDOR);

export const webHidAvailable = () => typeof navigator !== 'undefined' && 'hid' in navigator;

/** A programmer this browser was already allowed to use, if one is plugged in. */
export async function knownDevice(): Promise<HIDDevice | null> {
  return (await navigator.hid.getDevices()).find(isAxon) ?? null;
}

/** Ask the user to pick a programmer. Must be called from a click. */
export async function pickDevice(): Promise<HIDDevice | null> {
  const devices = await navigator.hid.requestDevice({
    filters: [
      { vendorId: V1_VENDOR, productId: PRODUCT_ID },
      { vendorId: V2_VENDOR, productId: PRODUCT_ID },
    ],
  });
  return devices.find(isAxon) ?? null;
}

export class WebHidTransport implements Transport {
  readonly simulated = false;
  private device: HIDDevice;
  private queue: Uint8Array[] = [];
  private waiter: { resolve(r: Uint8Array | null): void; reject(e: Error): void } | null = null;
  private gone = false;
  private outLen = REPORT_LEN - 1;

  constructor(device: HIDDevice) {
    this.device = device;
  }

  get vendorId() { return this.device.vendorId; }
  get productId() { return this.device.productId; }
  get productName() { return this.device.productName; }

  async open(): Promise<this> {
    if (!this.device.opened) await this.device.open();
    const outputs = this.device.collections.flatMap((c) => c.outputReports ?? []);
    const mine = outputs.find((r) => r.reportId === REPORT_ID);
    if (!mine) {
      await this.device.close();
      throw new Error('This programmer does not offer the USB report the app needs. It may be in firmware-update mode: unplug it and plug it back in.');
    }
    const bits = (mine.items ?? []).reduce((n, i) => n + (i.reportSize ?? 0) * (i.reportCount ?? 0), 0);
    this.outLen = Math.ceil(bits / 8) || REPORT_LEN - 1;
    this.device.addEventListener('inputreport', this.onReport);
    navigator.hid.addEventListener('disconnect', this.onDisconnect);
    return this;
  }

  private onReport = (e: HIDInputReportEvent) => {
    const data = new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength);
    const full = new Uint8Array(REPORT_LEN);
    full[0] = e.reportId;
    full.set(data.subarray(0, REPORT_LEN - 1), 1);
    if (this.waiter) this.waiter.resolve(full);
    else this.queue.push(full);
  };

  private onDisconnect = (e: HIDConnectionEvent) => {
    if (e.device !== this.device) return;
    this.gone = true;
    this.waiter?.reject(new DeviceGoneError());
  };

  async send(r: Uint8Array) {
    if (this.gone) throw new DeviceGoneError();
    const payload = new Uint8Array(this.outLen);
    payload.set(r.subarray(1, 1 + this.outLen));
    try {
      await this.device.sendReport(REPORT_ID, payload);
    } catch (e) {
      throw new DeviceGoneError(`Could not send to the programmer (${(e as Error).message}).`);
    }
  }

  receive(timeoutMs: number): Promise<Uint8Array | null> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    if (this.gone) return Promise.reject(new DeviceGoneError());
    return new Promise((resolve, reject) => {
      const done = () => { clearTimeout(timer); this.waiter = null; };
      const timer = setTimeout(() => { done(); resolve(null); }, timeoutMs);
      this.waiter = {
        resolve: (r) => { done(); resolve(r); },
        reject: (e) => { done(); reject(e); },
      };
    });
  }

  drain() { this.queue.length = 0; }

  async close() {
    this.device.removeEventListener('inputreport', this.onReport);
    navigator.hid.removeEventListener('disconnect', this.onDisconnect);
    this.waiter?.reject(new DeviceGoneError());
    if (this.device.opened) await this.device.close().catch(() => {});
  }
}
