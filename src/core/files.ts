/** Axon settings files: `.svo` (V1, the raw 95-byte block) and `.svp` (V2, 59 bytes plus a "V4" tag). */
import type { Generation } from './firmware.ts';
import type { Field } from './fields.ts';
import type { Mode } from './programmer.ts';
import { V1_BLOCK, V1_CR_FIELDS, V1_SERVO_FIELDS, v1Damaged, v1Model, v1ModeOf } from './v1.ts';
import { V2_BLOCK, V2_CR_FIELDS, V2_SERVO_FIELDS, v2Damaged, v2Model } from './v2.ts';

export interface SettingsFile { generation: Generation; model: string; block: Uint8Array }

export const extension = (g: Generation) => (g === 1 ? 'svo' : 'svp');

export function toFile(generation: Generation, block: Uint8Array): Uint8Array {
  if (generation === 1) return block.slice();
  const out = new Uint8Array(95);
  out.set(block);
  out.set([0x56, 0x34], 93);
  return out;
}

export function parseFile(data: Uint8Array): SettingsFile {
  if (data.length !== V1_BLOCK) throw new Error("This isn't an Axon .svo or .svp settings file.");
  if (!v1Damaged(data)) return { generation: 1, model: v1Model(data), block: data.slice() };
  const block = data.slice(0, V2_BLOCK);
  if (data[93] === 0x56 && data[94] >= 0x34 && !v2Damaged(block)) return { generation: 2, model: v2Model(block), block };
  throw new Error("This settings file is damaged, or from a version this app doesn't know.");
}

export function fieldsFor(generation: Generation, mode: Mode): Field[] {
  if (generation === 1) return mode === 'servo' ? V1_SERVO_FIELDS : V1_CR_FIELDS;
  return mode === 'servo' ? V2_SERVO_FIELDS : V2_CR_FIELDS;
}

/** V1 files are checked for their mode. V2 blocks don't reveal it, so the servo's mode is assumed. */
export const fileMode = (f: SettingsFile, servo: Mode): Mode => (f.generation === 1 ? v1ModeOf(f.block) : servo);
