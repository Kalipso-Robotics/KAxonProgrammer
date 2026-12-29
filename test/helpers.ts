import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { parseText, type Firmware, type Generation } from '../src/core/firmware.ts';
import { v1SampleBlock } from '../src/core/v1.ts';
import { v2SampleBlock } from '../src/core/v2.ts';

const dir = new URL('../firmware/', import.meta.url);
export const axonFiles = existsSync(dir)
  ? readdirSync(dir).filter((f) => /\.sf[wm]$/.test(f)).map((name) => ({ name, data: new Uint8Array(readFileSync(new URL(name, dir))) }))
  : [];
export const sha = (d: Uint8Array) => createHash('sha256').update(d).digest('hex');

/** A made-up firmware with the same shape as Axon's: 13 erases, then records. */
export function fakeText(generation: Generation, model: string, mode: 'servo' | 'cr' = 'servo'): string {
  const rec = (a: number, d: number[]) => {
    const b = [d.length, a >> 8, a & 0xff, 0, ...d];
    b.push(-b.reduce((x, y) => x + y, 0) & 0xff);
    return `:${b.map((x) => x.toString(16).toUpperCase().padStart(2, '0')).join('')}`;
  };
  const lines = [`@08${generation === 1 ? '01' : '22'}${model}`];
  for (let p = 0x400; p <= 0x1c00; p += 0x200) lines.push(`$${p.toString(16).toUpperCase().padStart(4, '0')}`);
  for (let a = 0x400; a < 0x800; a += 16) lines.push(rec(a, Array.from({ length: 16 }, (_, i) => (a * 7 + i * 13) & 0xff)));
  if (generation === 2) lines.push(rec(0x1af0, [...new TextEncoder().encode(mode === 'cr' ? 'ASSV34' : 'ASSV32')]));
  const block = generation === 1 ? v1SampleBlock(model, mode) : v2SampleBlock(model, mode);
  const base = generation === 1 ? 0x1c00 : 0x1c01;
  for (let i = 0; i < block.length; i += 16) lines.push(rec(base + i, [...block.subarray(i, i + 16)]));
  lines.push(':00000001FF');
  return lines.join('\r\n');
}
export const fakeFirmware = (g: Generation, model: string, mode?: 'servo' | 'cr'): Firmware => parseText(fakeText(g, model, mode), g);
