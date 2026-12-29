/** Named servo settings, described once and used by the app, files and checks alike. */
export type Value = number | string | boolean;

interface Base<T extends Value> {
  key: string;
  label: string;
  group: string;
  help?: string;
  read(block: Uint8Array): T;
  write(block: Uint8Array, value: T): void;
}
export interface NumberField extends Base<number> {
  kind: 'number';
  /** Limits in the servo's own raw units. */
  min: number;
  max: number;
  /** Shown value = raw * scale. */
  scale: number;
  unit: string;
  decimals: number;
}
export interface ToggleField extends Base<boolean> { kind: 'toggle' }
export interface SelectField extends Base<string> { kind: 'select'; options: { value: string; label: string }[] }
export interface TextField extends Base<string> { kind: 'text'; maxLength: number }
export type Field = NumberField | ToggleField | SelectField | TextField;
export type Values = Record<string, Value>;

const byte = (off: number) => ({
  read: (b: Uint8Array) => b[off],
  write: (b: Uint8Array, v: number) => { b[off] = v; },
});

type NumberSpec = Partial<Omit<NumberField, 'kind'>> & Pick<NumberField, 'key' | 'label' | 'group' | 'min' | 'max'>;
export const number = (off: number, s: NumberSpec): NumberField =>
  ({ kind: 'number', scale: 1, unit: '', decimals: 0, ...byte(off), ...s });
export const percent = (off: number, s: NumberSpec): NumberField =>
  number(off, { scale: 100 / 255, unit: '%', decimals: 0, ...s });
export const toggle = (off: number, mask: number, s: Pick<ToggleField, 'key' | 'label' | 'group' | 'help'>): ToggleField => ({
  kind: 'toggle',
  read: (b) => (b[off] & mask) !== 0,
  write: (b, v) => { b[off] = v ? b[off] | mask : b[off] & ~mask; },
  ...s,
});

export const readAll = (fields: Field[], block: Uint8Array): Values =>
  Object.fromEntries(fields.map((f) => [f.key, f.read(block)]));

export function format(f: Field, v: Value): string {
  if (f.kind === 'number') return `${((v as number) * f.scale).toFixed(f.decimals)}${f.unit ? ` ${f.unit}` : ''}`;
  if (f.kind === 'toggle') return v ? 'On' : 'Off';
  if (f.kind === 'select') return f.options.find((o) => o.value === v)?.label ?? String(v);
  return String(v) || '(empty)';
}

/** Why a value can't be written, or null if it is fine. */
export function invalid(f: Field, v: Value): string | null {
  if (f.kind === 'number' && !(Number.isInteger(v) && (v as number) >= f.min && (v as number) <= f.max)) {
    return `${f.label} must be between ${format(f, f.min)} and ${format(f, f.max)}`;
  }
  if (f.kind === 'toggle' && typeof v !== 'boolean') return `${f.label} must be on or off`;
  if (f.kind === 'select' && !f.options.some((o) => o.value === v)) return `${f.label} has an unknown value`;
  if (f.kind === 'text' && !(typeof v === 'string' && v.length <= f.maxLength && /^[ -~]*$/.test(v))) {
    return `${f.label} must be at most ${f.maxLength} plain characters`;
  }
  return null;
}

/** Fields whose value differs from what `block` holds. */
export const changed = (fields: Field[], block: Uint8Array, values: Values): Field[] =>
  fields.filter((f) => f.key in values && values[f.key] !== f.read(block));

/** New block with only the changed settings patched in. Every other byte is copied as is. */
export function encode(fields: Field[], block: Uint8Array, values: Values): Uint8Array {
  const out = block.slice();
  for (const f of changed(fields, block, values)) {
    const why = invalid(f, values[f.key]);
    if (why) throw new Error(`${why}.`);
    (f.write as (b: Uint8Array, v: Value) => void)(out, values[f.key]);
  }
  return out;
}

/** Take over settings from another block. Values this servo can't accept are listed, not applied. */
export function transfer(from: Field[], source: Uint8Array, to: Field[]): { values: Values; rejected: string[] } {
  const values: Values = {};
  const rejected: string[] = [];
  for (const f of to) {
    const src = from.find((x) => x.key === f.key);
    if (!src) continue;
    const v = src.read(source);
    if (invalid(f, v)) rejected.push(f.label);
    else values[f.key] = v;
  }
  return { values, rejected };
}
