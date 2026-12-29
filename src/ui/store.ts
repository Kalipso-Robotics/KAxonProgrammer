/** Backups and the "flash in progress" note, kept in this browser only. */
import type { Generation } from '../core/firmware.ts';
import type { Mode, ServoInfo } from '../core/programmer.ts';

export interface Backup {
  id: string; time: number; reason: string;
  generation: Generation; mode: Mode; model: string; firmware: string; made: string;
  hex: string;
}
export interface FlashNote { generation: Generation; model: string; time: number }

const BACKUPS = 'kaxon.backups';
const FLASH = 'kaxon.flash';
const KEEP = 200;

const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
export const backupBlock = (b: Backup) => Uint8Array.from(b.hex.match(/../g) ?? [], (x) => parseInt(x, 16));

function load<T>(key: string, fallback: T): T {
  try { return JSON.parse(localStorage.getItem(key) ?? '') as T; } catch { return fallback; }
}
export const backups = (): Backup[] => load<Backup[]>(BACKUPS, []);

/** Saves a backup and checks it was really stored. Throws if the browser refuses. */
export function saveBackup(s: ServoInfo, reason: string): Backup {
  const list = backups();
  const hex = toHex(s.block);
  const same = list.find((b) => b.hex === hex && b.generation === s.generation && b.mode === s.mode);
  if (same) return same;
  const entry: Backup = {
    id: crypto.randomUUID(), time: Date.now(), reason, hex,
    generation: s.generation, mode: s.mode, model: s.model, firmware: s.firmware, made: s.made,
  };
  try {
    localStorage.setItem(BACKUPS, JSON.stringify([entry, ...list].slice(0, KEEP)));
  } catch { /* checked below */ }
  if (!backups().some((b) => b.id === entry.id)) {
    throw new Error('This browser would not store a backup, so nothing was sent to the servo. Turn off private browsing or free up space, then try again.');
  }
  return entry;
}

export const flashNote = () => load<FlashNote | null>(FLASH, null);
export function setFlashNote(n: FlashNote | null) {
  if (!n) { localStorage.removeItem(FLASH); return; }
  localStorage.setItem(FLASH, JSON.stringify(n));
  if (flashNote()?.model !== n.model) throw new Error('This browser would not store the recovery note.');
}
