// node tools/compare-capture.ts recording.pcapng firmware.sfw
import { readFileSync } from 'node:fs';
import { compareFlash, readCapture } from '../src/core/capture.ts';
import { parseFirmware } from '../src/core/firmware.ts';

const [recording, firmware] = process.argv.slice(2);
if (!recording || !firmware) {
  console.error('Usage: npm run compare -- recording.pcapng firmware.sfw');
  process.exit(2);
}
const fw = await parseFirmware(new Uint8Array(readFileSync(firmware)));
console.log(`Firmware: ${fw.known?.label ?? `${fw.model} (not a file we have checked)`}`);
const result = compareFlash(readCapture(new Uint8Array(readFileSync(recording))), fw);
for (const n of result.notes) console.log(`  ${n}`);
for (const p of result.problems) console.log(`  PROBLEM: ${p}`);
console.log(result.ok ? 'MATCH: our packets are the same as the recording.' : 'DOES NOT MATCH: keep flashing locked.');
process.exit(result.ok ? 0 : 1);
