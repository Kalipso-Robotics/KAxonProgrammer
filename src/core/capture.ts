/**
 * Checks a USB recording of Axon's Windows tool against the packets this app
 * would send. Reads Wireshark .pcapng or .pcap files made with USBPcap.
 */
import type { Firmware } from './firmware.ts';
import { REPORT_ID, REPORT_LEN } from './transport.ts';

export interface Packet { toDevice: boolean; device: string; data: Uint8Array }

const USBPCAP = 249;

export function readCapture(file: Uint8Array): Packet[] {
  const v = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const out: Packet[] = [];
  const magic = file.length >= 24 ? v.getUint32(0, true) : 0;
  if (magic === 0xa1b2c3d4 || magic === 0xa1b23c4d) {
    if (v.getUint32(20, true) !== USBPCAP) throw new Error('This recording was not made with USBPcap.');
    for (let at = 24; at + 16 <= file.length;) {
      const n = v.getUint32(at + 8, true);
      usbpcap(file.subarray(at + 16, at + 16 + n), out);
      at += 16 + n;
    }
    return out;
  }
  if (magic !== 0x0a0d0d0a) throw new Error('This is not a Wireshark .pcapng or .pcap file.');
  let links: number[] = [];
  let le = true;
  for (let at = 0; at + 12 <= file.length;) {
    const type = v.getUint32(at, le);
    if (type === 0x0a0d0d0a) { le = v.getUint32(at + 8, true) === 0x1a2b3c4d; links = []; }
    const length = v.getUint32(at + 4, le);
    if (length < 12 || at + length > file.length) break;
    if (type === 1) links.push(v.getUint16(at + 8, le));
    if (type === 6 && links[v.getUint32(at + 8, le)] === USBPCAP) {
      usbpcap(file.subarray(at + 28, at + 28 + v.getUint32(at + 20, le)), out);
    }
    at += length;
  }
  return out;
}

function usbpcap(p: Uint8Array, out: Packet[]) {
  if (p.length < 27) return;
  const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
  let data = p.subarray(v.getUint16(0, true));
  const fromDevice = (p[16] & 1) !== 0;
  const control = p[22] === 2;
  // HID reports may also travel as control transfers, after an 8-byte setup header.
  if (control && !fromDevice && data.length === REPORT_LEN + 8) data = data.subarray(8);
  if (data.length !== REPORT_LEN || data[0] !== REPORT_ID) return;
  if (!control && fromDevice !== ((p[21] & 0x80) !== 0)) return;
  out.push({ toDevice: !fromDevice, device: `${v.getUint16(17, true)}.${v.getUint16(19, true)}`, data: data.slice() });
}

export interface Comparison { ok: boolean; notes: string[]; problems: string[] }

const hx = (b: ArrayLike<number>) => Array.from(b, (x) => x.toString(16).toUpperCase().padStart(2, '0')).join(' ');

/** Compare the flash in a recording with what `fw` should produce. */
export function compareFlash(packets: Packet[], fw: Firmware): Comparison {
  const notes: string[] = [];
  const problems: string[] = [];
  const done = () => ({ ok: problems.length === 0, notes, problems });
  const start = packets.findLastIndex((p) => p.toDevice && p.data[1] === 0x80);
  if (start < 0) {
    problems.push(`No flash found in this recording (${packets.length} programmer packets seen).`);
    return done();
  }
  const session = packets.slice(start).filter((p) => p.device === packets[start].device);
  const before = packets.slice(Math.max(0, start - 8), start).filter((p) => p.toDevice);
  notes.push(`Commands just before the flash: ${before.map((p) => hx(p.data.subarray(1, 6))).join(' | ') || 'none'}`);

  // Pair each request with the reply that follows it.
  const pairs: { req: Uint8Array; res: Uint8Array | null }[] = [];
  for (const p of session) {
    if (p.toDevice) pairs.push({ req: p.data, res: null });
    else if (pairs.length && !pairs[pairs.length - 1].res) pairs[pairs.length - 1].res = p.data;
  }
  const [enter, keyX] = pairs;
  const expectEnter = [0x80, 4, 1, 2, 3, 4];
  if (hx(enter.req.subarray(1, 7)) !== hx(expectEnter)) problems.push(`Bootloader entry differs: ${hx(enter.req.subarray(1, 9))}`);
  if (enter.res) {
    notes.push(`Bootloader ${String.fromCharCode(...enter.res.subarray(5, 9))}, id ${hx(enter.res.subarray(9, 11))}`);
    if (enter.res[9] !== fw.id[0] || enter.res[10] !== fw.id[1]) problems.push('The bootloader id in the recording does not match this firmware file.');
  } else problems.push('No reply to bootloader entry.');
  if (keyX?.req[1] !== 0x81 || keyX.req[2] !== 22 || !keyX.res) {
    problems.push(`Key exchange differs: ${keyX ? hx(keyX.req.subarray(1, 5)) : 'missing'}`);
    return done();
  }
  const key = keyX.req.slice(3, 25).map((b, i) => b ^ keyX.res![5 + i]);

  const data = pairs.slice(2).filter((p) => p.req[1] === 0x82);
  const other = pairs.slice(2).filter((p) => p.req[1] !== 0x82);
  if (data.length !== fw.steps.length) problems.push(`Recording has ${data.length} data packets; we would send ${fw.steps.length}.`);
  let matched = 0;
  for (const [i, step] of fw.steps.entries()) {
    const p = data[i];
    if (!p) break;
    const plain = p.req.slice(3, 25).map((b, n) => b ^ key[n]);
    const same = p.req[2] === 22 && step.body.every((b, n) => b === plain[n]);
    const answered = p.res?.[1] !== 0 && p.res?.[5] === step.expect;
    if (same && answered) matched++;
    else if (problems.length < 12) {
      problems.push(`Packet ${i + 1}: ${same ? `reply was ${p.res ? hx(p.res.subarray(0, 6)) : 'missing'}, expected ${hx([step.expect])}` : `Axon sent ${hx(plain)}, we would send ${hx(step.body)}`}`);
    }
  }
  notes.push(`${matched} of ${fw.steps.length} data packets match.`);
  const exit = other.find((p) => p.req[1] === 0x83);
  const wantExit = fw.generation === 1 ? [22, 0xff, 0x55, 0xaa] : [22, 0, 0, 0xff, 0x55, 0xaa];
  if (!exit) problems.push('No bootloader exit found.');
  else if (!wantExit.every((b, i) => exit.req[2 + i] === b)) problems.push(`Bootloader exit differs: ${hx(exit.req.subarray(1, 12))}`);
  const lastData = pairs.findLastIndex((p) => p.req[1] === 0x82);
  const during = pairs.slice(2, lastData).filter((p) => p.req[1] !== 0x82);
  if (during.length) problems.push(`Axon sends other commands during the flash: ${during.slice(0, 5).map((p) => hx(p.req.subarray(1, 6))).join(' | ')}`);
  return done();
}
