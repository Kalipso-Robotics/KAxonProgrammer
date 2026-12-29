/** Named sets of settings that can be reused on any servo of the same generation. */
import { invalid, type Field, type Values } from './fields.ts';
import { fieldsFor } from './files.ts';
import type { Generation } from './firmware.ts';
import type { Mode } from './programmer.ts';

export interface Preset {
  name: string;
  generation: Generation;
  mode: Mode;
  /** Model it was made on, shown as a hint only. */
  model: string;
  values: Values;
}

export const NAME_MAX = 40;
const FORMAT = 'kaxon-presets';

/** Two presets are the same entry if they share a name within one generation and mode. */
export const samePreset = (a: Preset, b: Preset) =>
  a.generation === b.generation && a.mode === b.mode && a.name.toLowerCase() === b.name.toLowerCase();

/** Which of a preset's values fit this servo. `skipped` are settings it doesn't have in this mode. */
export function presetValues(p: Preset, generation: Generation, fields: Field[]): { values: Values; skipped: string[] } {
  if (p.generation !== generation) throw new Error(`"${p.name}" is for V${p.generation} servos. This is a V${generation} servo.`);
  const values: Values = {};
  const skipped: string[] = [];
  for (const f of fieldsFor(p.generation, p.mode)) {
    if (!(f.key in p.values)) continue;
    const target = fields.find((x) => x.key === f.key);
    if (target && !invalid(target, p.values[f.key])) values[f.key] = p.values[f.key];
    else skipped.push(f.label);
  }
  return { values, skipped };
}

/** Rebuild a preset from untrusted data, or explain what is wrong with it. */
function check(x: unknown): Preset {
  const p = (x ?? {}) as Partial<Preset>;
  const name = typeof p.name === 'string' ? p.name.trim() : '';
  if (!name || name.length > NAME_MAX) throw new Error('it has a preset without a usable name');
  if ((p.generation !== 1 && p.generation !== 2) || (p.mode !== 'servo' && p.mode !== 'cr')) throw new Error(`"${name}" is for an unknown servo type`);
  if (typeof p.values !== 'object' || p.values === null) throw new Error(`"${name}" has no settings`);
  const values: Values = {};
  const fields = fieldsFor(p.generation, p.mode);
  for (const [key, value] of Object.entries(p.values)) {
    const f = fields.find((y) => y.key === key);
    if (!f) throw new Error(`"${name}" has an unknown setting`);
    const why = invalid(f, value);
    if (why) throw new Error(`in "${name}", ${why}`);
    values[key] = value;
  }
  if (!Object.keys(values).length) throw new Error(`"${name}" has no settings`);
  return { name, generation: p.generation, mode: p.mode, model: typeof p.model === 'string' ? p.model.slice(0, 12) : '', values };
}

export const exportPresets = (presets: Preset[]) => `${JSON.stringify({ format: FORMAT, version: 1, presets }, null, 2)}\n`;

export function importPresets(text: string): Preset[] {
  let data: { format?: unknown; version?: unknown; presets?: unknown } | null;
  try { data = JSON.parse(text); } catch { data = null; }
  if (data?.format !== FORMAT || data.version !== 1 || !Array.isArray(data.presets) || !data.presets.length) {
    throw new Error("This isn't a KAxon presets file.");
  }
  try { return data.presets.map(check); } catch (e) {
    throw new Error(`This presets file can't be used: ${(e as Error).message}. Nothing was imported.`);
  }
}
