/**
 * Axon firmware files: `.sfw` (V1) and `.sfm` (V2).
 *
 * Both are AES-128-CBC with a zero IV around the same kind of text:
 *   @<id1><id2><model>   header
 *   $<hh><ll>...         erase the 512-byte page at that address
 *   :LLAAAA00...CC       Intel HEX record
 * The first 16 bytes hold an encrypted length (V1) or are skipped (V2).
 */
export type Generation = 1 | 2;

export type FlashStep =
  | { kind: 'erase'; address: number; body: Uint8Array; expect: number }
  | { kind: 'write'; address: number; body: Uint8Array; expect: number };

export interface Firmware {
  generation: Generation;
  id: [number, number];
  model: string;
  steps: FlashStep[];
  /** Every programmed byte, by address. */
  image: Map<number, number>;
  sha256: string;
  /** Set when the file is byte-for-byte one of the Axon files we have checked. */
  known: KnownFirmware | null;
}

export interface KnownFirmware { label: string; mode: 'servo' | 'cr' }

/** SHA-256 of the files Axon published, as downloaded and checked on 2026-12-29. */
const KNOWN: Record<string, KnownFirmware> = {
  '6573946de5eeeb3dbf739ea79cfc71c649ba7cbd29bb3e781227a32cdca7db2e': { label: 'MAX+ Servo Mode', mode: 'servo' },
  '1e7428593cac311dea15f470f6ae194ff128bef9de134d6679b4fefbd1985631': { label: 'MAX+ CR Mode', mode: 'cr' },
  'c9f038a854629c1f237e5008c9444a829d2fe5744203bcc959c8fd0c2e95c2c3': { label: 'MINI+ Servo Mode', mode: 'servo' },
  '684ba8d5f904b183e635469b6f55341b0bf7cb49546a6f069d59504cf9ae6380': { label: 'MINI+ CR Mode', mode: 'cr' },
  '2ac8e4541a90ff28e447f65cd6b39f6fe7e4d27a01f542c3944d496d3b5b1d77': { label: 'MAX MK2 Servo Mode', mode: 'servo' },
  'eb6874e2769f8475ca5ab3bc42c6e3de2078171587809bd73246b5a626241587': { label: 'MAX MK2 CR Mode', mode: 'cr' },
  '07f0976f7cf6cd2404f3efcaf8d109f191d73a5958474065bd0d863e1abde418': { label: 'MINI MK2 Servo Mode', mode: 'servo' },
  'a00f203ca736220d583dd4043c2b638347adb4ae02542df8b17677816157d6d0': { label: 'MINI MK2 CR Mode', mode: 'cr' },
};

export const PAGE = 512;
/** Everything below this is left alone by every Axon file; the bootloader appears to live there. */
export const APP_START = 0x0400;
export const APP_END = 0x1dff;

const V1_KEY = new Uint8Array(16).fill(0x54);
const V2_KEY = Uint8Array.from([0x77, 0x0b, 0xac, 0xd9, 0x28, 0x01, 0xce, 0x8a, 0x30, 0x2d, 0xa2, 0x10, 0xcd, 0x24, 0x8d, 0x1f]);

/**
 * AES-128-CBC without padding. WebCrypto insists on PKCS#7 padding, so we add a
 * valid padding block: encrypting nothing with the last block as IV gives one.
 */
async function decryptCbc(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', key as BufferSource, 'AES-CBC', false, ['encrypt', 'decrypt']);
  const pad = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv: data.slice(-16) }, k, new Uint8Array(0)));
  const joined = new Uint8Array(data.length + 16);
  joined.set(data);
  joined.set(pad, data.length);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: new Uint8Array(16) }, k, joined));
}

const bad = (why: string) => new Error(`This firmware file can't be used: ${why}.`);

function hexBytes(s: string): number[] {
  if (s.length % 2 || /[^0-9a-f]/i.test(s)) throw bad('it contains a damaged line');
  return s.match(/../g)?.map((x) => parseInt(x, 16)) ?? [];
}

export async function parseFirmware(raw: Uint8Array): Promise<Firmware> {
  if (raw.length <= 32 || raw.length > 65536 || raw.length % 16) throw bad("it isn't an Axon .sfw or .sfm file");
  const header = await decryptCbc(V1_KEY, raw.slice(0, 16));
  const generation: Generation = header.subarray(4).every((b) => b === 0x78) ? 1 : 2;
  let plain = await decryptCbc(generation === 1 ? V1_KEY : V2_KEY, raw.slice(16));
  if (generation === 1) {
    const length = new DataView(header.buffer, header.byteOffset).getUint32(0, true);
    if (length > plain.length || length < plain.length - 16) throw bad('its length is wrong, so the download may be incomplete');
    plain = plain.subarray(0, length);
  }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', raw as BufferSource));
  const sha256 = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
  return parseText(new TextDecoder('latin1').decode(plain), generation, sha256);
}

export function parseText(text: string, generation: Generation, sha256 = ''): Firmware {
  const lines = text.replaceAll('\0', '').split(/\r?\n|\r/).map((l) => l.trim()).filter(Boolean);
  const head = /^@([0-9a-f]{2})([0-9a-f]{2})([ -~]+)$/i.exec(lines[0] ?? '');
  if (!head) throw bad("it isn't an Axon .sfw or .sfm file");

  const steps: FlashStep[] = [];
  const image = new Map<number, number>();
  const erased = new Set<number>();
  let ended = false;
  for (const line of lines.slice(1)) {
    if (ended) throw bad('there is data after its end marker');
    if (line.startsWith('$')) {
      const [hi, lo] = hexBytes(line.slice(1, 5));
      if (hi === undefined || lo === undefined) throw bad('it contains a damaged line');
      const address = (hi << 8) | lo;
      if (address % PAGE || address < APP_START || address + PAGE - 1 > APP_END) throw bad('it would erase memory outside the servo program');
      erased.add(address);
      steps.push({ kind: 'erase', address, body: Uint8Array.of(0x0a, hi, lo), expect: 0x55 });
    } else if (line.startsWith(':')) {
      const rec = hexBytes(line.slice(1));
      if (rec.length < 5 || rec.length !== rec[0] + 5 || rec.reduce((a, b) => a + b, 0) & 0xff) throw bad('a checksum is wrong');
      if (rec[3] === 1) { ended = true; continue; }
      if (rec[3] !== 0) throw bad('it uses an unknown record type');
      if (rec[0] > 16) throw bad('a record is too long');
      const address = (rec[1] << 8) | rec[2];
      for (let i = 0; i < rec[0]; i++) {
        const a = address + i;
        if (!erased.has(a - (a % PAGE))) throw bad('it writes to memory it has not erased');
        if (image.has(a)) throw bad('it writes the same memory twice');
        image.set(a, rec[4 + i]);
      }
      // V1's Windows tool leaves the checksum out of the packet; V2's sends it.
      const body = Uint8Array.from([0x3a, ...(generation === 1 ? rec.slice(0, -1) : rec)]);
      steps.push({ kind: 'write', address, body, expect: rec[rec.length - 1] });
    } else {
      throw bad('it contains an unexpected line');
    }
  }
  if (!ended) throw bad('its end marker is missing, so the download may be incomplete');
  if (!image.size) throw bad('it contains no program');
  return {
    generation,
    id: [parseInt(head[1], 16), parseInt(head[2], 16)],
    model: head[3].replaceAll(' ', ''),
    steps, image, sha256,
    known: KNOWN[sha256] ?? null,
  };
}
