import './style.css';
import { changed, encode, format, invalid, readAll, transfer, type Field, type NumberField, type Values } from '../core/fields.ts';
import { extension, fieldsFor, fileMode, parseFile, toFile } from '../core/files.ts';
import { parseFirmware, type Firmware } from '../core/firmware.ts';
import { exportPresets, importPresets, NAME_MAX, presetValues, samePreset, type Preset } from '../core/presets.ts';
import { FlashError, modelLabel, type Mode, type Programmer, type ServoInfo } from '../core/programmer.ts';
import { SimulatedServo, SimulatedTransport } from '../core/simulator.ts';
import { DeviceGoneError, hex, traced, V1_VENDOR, type Transport } from '../core/transport.ts';
import { rescaleRange, V1Programmer } from '../core/v1.ts';
import { V2Programmer, type V2Status } from '../core/v2.ts';
import { knownDevice, pickDevice, webHidAvailable, WebHidTransport } from '../core/webhid.ts';
import { ask, download, h, pickFile } from './dom.ts';
import { backupBlock, backups, deletePreset, flashNote, presets, saveBackup, savePresets, setFlashNote } from './store.ts';

const app = document.querySelector<HTMLDivElement>('#app')!;

// ---- state ----
let programmer: Programmer | null = null;
let servo: ServoInfo | null = null;
let draft: Values = {};
let working: string | null = null;
let flashing: { label: string; done: number; total: number } | null = null;
let notice: { kind: 'good' | 'bad' | 'info'; text: string } | null = null;
let status: V2Status | null = null;
let missed = 0;
let readFailedFor: string | null = null;
let logPackets = false;
const logLines: string[] = [];

const demo = () => programmer?.transport.simulated ?? false;
const dirty = () => (servo ? changed(servo.fields, servo.block, draft) : []);

function log(text: string) {
  logLines.push(`${new Date().toLocaleTimeString([], { hour12: false })}  ${text}`);
  if (logLines.length > 3000) logLines.splice(0, 500);
  const pre = document.querySelector('#log');
  if (pre) { pre.textContent = logLines.slice(-400).join('\n'); pre.scrollTop = pre.scrollHeight; }
}
function say(kind: 'good' | 'bad' | 'info', text: string) { notice = { kind, text }; log(text); }
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Run a user action: one at a time, with errors shown and the page refreshed. */
async function act(label: string, fn: () => Promise<void>) {
  if (working) return;
  working = label;
  notice = null;
  render();
  try {
    await fn();
  } catch (e) {
    if (e instanceof DeviceGoneError) { await dropped(); if (e.message) say('bad', e.message); }
    else say('bad', message(e));
  } finally {
    working = null;
    render();
  }
}

// ---- connection ----
async function attach(t: Transport) {
  const tt = traced(t, (dir, b) => { if (logPackets) log(`${dir} ${hex(b.subarray(0, 32))}`); });
  const p = t.vendorId === V1_VENDOR ? new V1Programmer(tt) : new V2Programmer(tt);
  try { await p.open(); } catch (e) { await t.close(); throw e; }
  programmer = p;
  missed = 0;
  readFailedFor = null;
  log(`Connected: V${p.generation} programmer${t.simulated ? ' (demo)' : ` ${t.productName}`}`);
  if (await p.probe()) await load();
}

async function dropped() {
  const p = programmer;
  programmer = null; servo = null; draft = {}; status = null;
  await p?.close().catch(() => {});
}

const connect = () => act('Connecting', async () => {
  const device = await pickDevice();
  if (device) await attach(await new WebHidTransport(device).open());
});
const startDemo = (g: 1 | 2) => act('Starting demo', () =>
  attach(new SimulatedTransport(g, new SimulatedServo(g, g === 1 ? 'SA81BHMW' : 'MAXMK2'), 1)));
const disconnect = async () => {
  if (dirty().length && !(await ask({ title: 'Discard your changes?', body: ['You have changes that are not written to the servo.'], confirm: 'Discard' }))) return;
  await dropped();
  notice = null;
  log('Disconnected');
  render();
};

function show(s: ServoInfo) { servo = s; draft = readAll(s.fields, s.block); missed = 0; }

async function load() {
  show(await programmer!.read());
  log(`Read ${modelLabel(servo!.model)}, ${servo!.mode === 'cr' ? 'CR' : 'servo'} mode, firmware ${servo!.firmware}, made ${servo!.made}`);
  log(`Settings: ${hex(servo!.block)}`);
  if (!demo()) saveBackup(servo!, 'read');
}
const reread = () => act('Reading servo', async () => {
  if (dirty().length && !(await ask({ title: 'Discard your changes?', body: ['Reading again replaces the values you changed.'], confirm: 'Discard and read' }))) return;
  await load();
});

/** Watch for the servo being plugged in or out while nothing else is happening. */
async function poll() {
  const p = programmer;
  if (!p || working || flashing || p.busy || p.needsRecovery || document.hidden) return;
  try {
    if (p instanceof V2Programmer) {
      status = await p.status();
      paintStatus();
    }
    const id = await p.probe();
    if (p !== programmer || working) return;
    if (!id) {
      readFailedFor = null;
      if (servo && ++missed >= 2) { servo = null; draft = {}; say('info', 'Servo unplugged.'); render(); }
      return;
    }
    missed = 0;
    if ((!servo || servo.identity !== id) && readFailedFor !== id) {
      readFailedFor = id;
      await act('Reading servo', load);
    }
  } catch (e) {
    if (p !== programmer) return;
    if (e instanceof DeviceGoneError) { await dropped(); say('info', 'Programmer unplugged.'); }
    else { await dropped(); say('bad', message(e)); }
    render();
  }
}
setInterval(() => void poll(), 1500);

// ---- actions ----
function changeList(s: ServoInfo, fields: Field[], values: Values) {
  return h('table', {}, h('tbody', {}, ...fields.map((f) => h('tr', {},
    h('th', { scope: 'row' }, f.label), h('td', {}, format(f, f.read(s.block))), h('td', { 'aria-label': 'to' }, '→'), h('td', { className: 'new' }, format(f, values[f.key]))))));
}

const write = () => act('Writing', async () => {
  const s = servo!;
  const fields = dirty();
  const values = { ...draft };
  const block = encode(s.fields, s.block, values);
  if (!(await ask({ title: `Write to this ${modelLabel(s.model)}?`, body: [changeList(s, fields, values)], confirm: 'Write to servo' }))) return;
  if (!demo()) saveBackup(s, 'before write');
  show(await programmer!.write(s, block));
  say('good', `Written and checked: ${fields.map((f) => f.label).join(', ')}.`);
});

const factory = () => act('Resetting', async () => {
  const s = servo!;
  if (!(await ask({ title: 'Reset to factory settings?', body: ['Every setting on this servo goes back to its default. A backup is kept.'], confirm: 'Reset servo', danger: true }))) return;
  if (!demo()) saveBackup(s, 'before factory reset');
  show(await programmer!.factoryDefault(s));
  say('good', 'Factory settings restored.');
});

/** Put settings from elsewhere into the form. Nothing is written until the user presses Write. */
function adopt(from: { generation: 1 | 2; mode: Mode; model: string; block: Uint8Array }, what: string) {
  const s = servo!;
  if (from.generation !== s.generation) throw new Error(`${what} is for a V${from.generation} servo. This is a V${s.generation} servo.`);
  const { values, rejected } = transfer(fieldsFor(from.generation, from.mode), from.block, s.fields);
  draft = { ...draft, ...values };
  const n = dirty().length;
  const notes = [
    n ? `${what} loaded. ${n} setting${n > 1 ? 's differ' : ' differs'} from the servo. Check them, then press Write.` : `${what} matches the servo already.`,
    from.model !== s.model ? `It came from a ${modelLabel(from.model)}.` : '',
    from.mode !== s.mode ? 'It came from the other mode, so only shared settings were used.' : '',
    rejected.length ? `Skipped (out of range): ${rejected.join(', ')}.` : '',
  ];
  say('info', notes.filter(Boolean).join(' '));
}
const openFile = () => act('Opening file', async () => {
  const file = await pickFile('.svo,.svp');
  if (!file) return;
  const parsed = parseFile(new Uint8Array(await file.arrayBuffer()));
  adopt({ ...parsed, mode: fileMode(parsed, servo!.mode) }, file.name);
});
const saveFile = () => {
  const s = servo!;
  const why = s.fields.map((f) => (draft[f.key] === f.read(s.block) ? null : invalid(f, draft[f.key]))).find(Boolean);
  if (why) { say('bad', `${why}.`); render(); return; }
  download(`${modelLabel(s.model).replaceAll(' ', '-')}-${s.mode}.${extension(s.generation)}`, toFile(s.generation, encode(s.fields, s.block, draft)));
};

// ---- presets ----
const applyPreset = (p: Preset) => {
  const s = servo!;
  try {
    const { values, skipped } = presetValues(p, s.generation, s.fields);
    // Start from the servo, so nothing left over from another preset is written.
    draft = { ...readAll(s.fields, s.block), ...values };
    const n = dirty().length;
    say('info', [
      n ? `"${p.name}" filled in. ${n} setting${n > 1 ? 's differ' : ' differs'} from this servo. Check, then press Write.` : `This servo already matches "${p.name}".`,
      p.model && p.model !== s.model ? `It was made on a ${modelLabel(p.model)}, so check the power setting.` : '',
      skipped.length ? `Not available on this servo: ${skipped.join(', ')}.` : '',
    ].filter(Boolean).join(' '));
  } catch (e) { say('bad', message(e)); }
  render();
};

const newPreset = () => act('Saving preset', async () => {
  const s = servo!;
  const values = { ...draft };
  const name = h('input', { type: 'text', id: 'preset-name', maxLength: NAME_MAX, required: true, pattern: '.*\\S.*', title: 'Type a name', autocomplete: 'off', autofocus: true });
  // A servo's own name label is personal to it, so it starts unticked.
  const boxes = s.fields.map((f) => ({ f, box: h('input', { type: 'checkbox', checked: f.key !== 'name' }) }));
  const ok = await ask({
    title: 'Save as preset', confirm: 'Save preset', form: true,
    body: [
      h('label', { htmlFor: 'preset-name' }, 'Name'), name,
      h('p', { className: 'quiet' }, 'Untick anything that should stay different on each servo, such as Neutral or Inversion.'),
      h('div', { className: 'picks' }, ...boxes.map(({ f, box }) => h('label', { className: 'check' }, box, h('span', {}, f.label, h('small', {}, format(f, values[f.key])))))),
    ],
  });
  if (!ok) return;
  const picked = boxes.filter(({ box }) => box.checked).map(({ f }) => f);
  if (!picked.length) throw new Error('Tick at least one setting to save a preset.');
  const why = picked.map((f) => invalid(f, values[f.key])).find(Boolean);
  if (why) throw new Error(`${why}. The preset was not saved.`);
  const p: Preset = {
    name: name.value.trim(), generation: s.generation, mode: s.mode, model: s.model,
    values: Object.fromEntries(picked.map((f) => [f.key, values[f.key]])),
  };
  if (presets().some((x) => samePreset(x, p)) && !(await ask({ title: `Replace "${p.name}"?`, body: ['A preset with this name already exists.'], confirm: 'Replace' }))) return;
  savePresets([p]);
  say('good', `Preset "${p.name}" saved.`);
});

const removePreset = (p: Preset) => act('Deleting preset', async () => {
  if (!(await ask({ title: `Delete "${p.name}"?`, body: ['This only removes the preset. Servos keep their settings.'], confirm: 'Delete', danger: true }))) return;
  deletePreset(p);
  say('info', `Preset "${p.name}" deleted.`);
});

const loadPresets = () => act('Importing presets', async () => {
  const file = await pickFile('.json');
  if (!file) return;
  const added = importPresets(await file.text());
  const clash = presets().filter((x) => added.some((p) => samePreset(p, x)));
  if (clash.length && !(await ask({ title: 'Replace presets with the same name?', body: [clash.map((p) => p.name).join(', ')], confirm: 'Replace' }))) return;
  savePresets(added);
  say('good', `Imported ${added.length} preset${added.length > 1 ? 's' : ''}.`);
});

function presetsView(s: ServoInfo) {
  const all = presets();
  const mine = all.filter((p) => p.generation === s.generation);
  return h('section', { className: 'card' }, h('h2', {}, 'Presets'),
    mine.length
      ? h('ul', { className: 'backups' }, ...mine.map((p) => {
        const n = Object.keys(p.values).length;
        return h('li', {},
          h('span', {}, p.name, h('small', {}, `${p.mode === 'cr' ? 'CR' : 'Servo'} mode, ${n} setting${n > 1 ? 's' : ''}`)),
          h('button', { type: 'button', className: 'btn small', disabled: !!working, 'aria-label': `Apply ${p.name}`, onclick: () => applyPreset(p) }, 'Apply'),
          h('button', { type: 'button', className: 'btn small', disabled: !!working, 'aria-label': `Delete ${p.name}`, onclick: () => void removePreset(p) }, 'Delete'));
      }))
      : h('p', { className: 'quiet' }, 'Save these settings under a name, then apply them to your other servos.'),
    h('div', { className: 'actions' },
      button('Save as preset', newPreset, { cls: 'small' }),
      button('Import', loadPresets, { cls: 'small' }),
      all.length ? button('Export all', () => download('kaxon-presets.json', exportPresets(presets())), { cls: 'small' }) : null));
}

// ---- flashing ----
let leaving: ((e: BeforeUnloadEvent) => void) | null = null;

async function runFlash(fw: Firmware, target: ServoInfo | null) {
  const p = programmer!;
  let lock: WakeLockSentinel | null = null;
  leaving = (e) => e.preventDefault();
  addEventListener('beforeunload', leaving);
  try {
    lock = await navigator.wakeLock?.request('screen').catch(() => null) ?? null;
    flashing = { label: target ? 'Flashing' : 'Recovering', done: 0, total: fw.steps.length };
    render();
    await p.flash(fw, {
      servo: target,
      onBeforeErase: () => { if (!demo()) setFlashNote({ generation: fw.generation, model: fw.model, time: Date.now() }); },
      onProgress: (done, total) => { flashing!.done = done; flashing!.total = total; paintProgress(); },
    });
    log('Flash finished. Waiting for the servo to restart.');
    servo = null;
    for (let i = 0; i < 20 && !servo; i++) {
      await new Promise((r) => setTimeout(r, demo() ? 50 : 500));
      if (await p.probe()) show(await p.read());
    }
    if (!servo) throw new Error('The flash finished, but the servo has not come back yet. Unplug the servo, plug it back in and read it.');
    if (!demo()) setFlashNote(null);
  } catch (e) {
    servo = null;
    if (e instanceof FlashError && e.erased) {
      const gone = e.message.includes('disconnected');
      if (gone) await dropped();
      throw new Error(`${e.message} The servo is not usable yet. ${gone ? 'Plug the programmer back in, connect, and press' : 'Leave everything plugged in and press'} Recover to flash it again.`);
    }
    throw e;
  } finally {
    flashing = null;
    removeEventListener('beforeunload', leaving);
    await lock?.release().catch(() => {});
  }
}

async function chooseFirmware(): Promise<Firmware | null> {
  const file = await pickFile('.sfw,.sfm');
  if (!file) return null;
  const fw = await parseFirmware(new Uint8Array(await file.arrayBuffer()));
  log(`${file.name}: ${fw.known?.label ?? fw.model}, ${fw.steps.length} steps, SHA-256 ${fw.sha256}`);
  if (!fw.known) throw new Error("This isn't one of the Axon files we've checked, so it can't be used here.");
  if (fw.generation !== programmer!.generation) throw new Error(`${fw.known.label} is for V${fw.generation} servos. This is a V${programmer!.generation} programmer.`);
  return fw;
}

const flash = () => act('Preparing to flash', async () => {
  const s = servo!;
  const fw = await chooseFirmware();
  if (!fw) return;
  if (fw.model !== s.model) throw new Error(`${fw.known!.label} is for ${modelLabel(fw.model)}, but this servo is ${modelLabel(s.model)}. Nothing was changed.`);
  const backup = demo() ? null : saveBackup(s, 'before flash');
  const ok = await ask({
    title: `Flash ${fw.known!.label}?`, confirm: 'Flash servo', danger: true,
    check: 'The cables are secure and I will not touch them until it finishes.',
    body: [
      h('p', {}, `Replaces the program on this ${modelLabel(s.model)} and resets its settings. Your current settings are backed up.`),
      h('p', {}, 'Keep this tab open and in front. If a flash is interrupted, the servo will not work until it is flashed again.'),
    ],
  });
  if (!ok) return;
  if (backup) download(`${modelLabel(s.model).replaceAll(' ', '-')}-before-flash.${extension(s.generation)}`, toFile(s.generation, s.block));
  await runFlash(fw, s);
  const { values, rejected } = transfer(s.fields, s.block, servo!.fields);
  draft = { ...draft, ...values };
  const n = dirty().length;
  say('good', `Flash complete. The servo is now in ${servo!.mode === 'cr' ? 'CR' : 'servo'} mode.${n ? ` ${n} of your old settings ${n > 1 ? 'are' : 'is'} filled in below. Press Write to restore ${n > 1 ? 'them' : 'it'}, or Undo to keep the defaults.` : ''}${rejected.length ? ` Skipped: ${rejected.join(', ')}.` : ''}`);
});

const recover = () => act('Preparing recovery', async () => {
  const note = flashNote();
  const fw = await chooseFirmware();
  if (!fw) return;
  const noted = note?.generation === fw.generation ? note.model : null;
  if (noted && noted !== fw.model) {
    throw new Error(`The interrupted flash was on ${modelLabel(noted)}, but ${fw.known!.label} is for ${modelLabel(fw.model)}. Choose the matching file.`);
  }
  const ok = await ask({
    title: `Recover with ${fw.known!.label}?`, confirm: 'Recover servo', danger: true,
    check: `The label on this servo says ${modelLabel(fw.model).replace('Axon ', '')}.`,
    body: [
      h('p', {}, 'Use this only for a servo that stopped responding after an interrupted flash.'),
      h('p', {}, noted
        ? `The interrupted flash was on ${modelLabel(noted)}, which matches this file.`
        : 'There is no record of the interrupted flash, and the servo cannot report its own model. Flashing the wrong model could damage it, so check the label.'),
    ],
  });
  if (!ok) return;
  await runFlash(fw, null);
  say('good', 'The servo is working again. Restore your settings from a backup if you need them.');
});

const bootCheck = () => act('Checking bootloader', async () => {
  const v = await programmer!.bootCheck(servo!, servo!.generation === 1 ? [0x08, 0x01] : [0x08, 0x22]);
  say('good', `Bootloader ${v} answered and nothing was erased.`);
});

// ---- views ----
const button = (label: string, onclick: () => void, o: { cls?: string; disabled?: boolean; title?: string } = {}) =>
  h('button', { type: 'button', className: `btn ${o.cls ?? ''}`, onclick, disabled: o.disabled || !!working, title: o.title ?? '' }, label);

function control(f: Field): HTMLElement {
  const id = `f-${f.key}`;
  const helpId = f.help ? `${id}-help` : undefined;
  const set = (v: Values[string]) => {
    if (servo?.generation === 1 && f.key === 'signal') {
      draft.range = rescaleRange(String(draft.signal), String(v), Number(draft.range));
      draft.signal = v;
      render();
      document.getElementById(id)?.focus();
      return;
    }
    draft[f.key] = v;
    paintDraft();
  };
  const off = f.key.startsWith('ol') && draft.overload === false;
  const common = { id, disabled: off || !!working, 'aria-describedby': helpId };
  let input: HTMLElement;
  if (f.kind === 'toggle') {
    input = h('input', { ...common, type: 'checkbox', role: 'switch', className: 'switch', checked: draft[f.key] as boolean, onchange: (e: Event) => { set((e.target as HTMLInputElement).checked); if (f.key === 'overload') render(); } });
  } else if (f.kind === 'select') {
    input = h('select', { ...common, onchange: (e: Event) => set((e.target as HTMLSelectElement).value) },
      ...f.options.map((o) => h('option', { value: o.value, selected: o.value === draft[f.key] }, o.label)));
  } else if (f.kind === 'text') {
    input = h('input', { ...common, type: 'text', maxLength: f.maxLength, value: String(draft[f.key]), oninput: (e: Event) => set((e.target as HTMLInputElement).value) });
  } else input = numberInput(f, common, set);
  return h('div', { className: `field ${f.kind}${off ? ' off' : ''}`, 'data-key': f.key },
    h('div', { className: 'field-label' }, h('label', { htmlFor: id }, f.label), h('span', { className: 'was' }), f.help ? h('p', { id: helpId }, f.help) : null),
    h('div', { className: 'field-input' }, input));
}

function numberInput(f: NumberField, common: object, set: (v: number) => void) {
  const show = (raw: number) => (raw * f.scale).toFixed(f.decimals);
  const raw = Number(draft[f.key]);
  const box = h('input', {
    ...common, type: 'number', step: 'any', value: show(raw), min: show(f.min), max: show(f.max),
    onchange: () => {
      const v = Number(box.value);
      const next = box.value.trim() && Number.isFinite(v) ? Math.min(f.max, Math.max(f.min, Math.round(v / f.scale))) : Number(draft[f.key]);
      box.value = show(next);
      slider.value = String(next);
      set(next);
    },
  });
  const slider = h('input', {
    type: 'range', min: String(f.min), max: String(f.max), step: '1', 'aria-label': `${f.label} slider`,
    disabled: (common as { disabled: boolean }).disabled,
    oninput: () => { box.value = show(Number(slider.value)); set(Number(slider.value)); },
  });
  slider.value = String(raw);
  return h('div', { className: 'numberbox' }, slider, h('span', { className: 'box' }, box, h('span', { className: 'unit' }, f.unit)));
}

const SVG = 'http://www.w3.org/2000/svg';
function dial(): SVGSVGElement | null {
  if (servo?.mode !== 'servo') return null;
  const v1 = servo.generation === 1;
  // V1: Range 0-255 is about 0-355 degrees. V2's scale isn't documented, so it is drawn relative to 255.
  const left = v1 ? (Number(draft.range) / 255) * 177.5 : (Number(draft.left) / 255) * 150;
  const right = v1 ? left : (Number(draft.right) / 255) * 150;
  const center = v1 ? (Number(draft.neutral) / 127) * 45 : Number(draft.neutral);
  const pt = (deg: number, r: number) => `${(100 + r * Math.sin((deg * Math.PI) / 180)).toFixed(2)} ${(100 - r * Math.cos((deg * Math.PI) / 180)).toFixed(2)}`;
  const el = (tag: string, a: Record<string, string>, text?: string) => {
    const e = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(a)) e.setAttribute(k, v);
    if (text) e.textContent = text;
    return e;
  };
  const s = document.createElementNS(SVG, 'svg');
  s.setAttribute('viewBox', '0 0 200 200');
  s.setAttribute('class', 'dial');
  s.setAttribute('role', 'img');
  const travel = v1 ? `About ${Math.round(left * 2)}° of travel` : `Travel ${draft.left} left, ${draft.right} right`;
  s.setAttribute('aria-label', travel);
  for (let d = 0; d < 360; d += 15) {
    const [a, b] = [pt(d, 92).split(' '), pt(d, d % 45 ? 88 : 84).split(' ')];
    s.append(el('line', { x1: a[0], y1: a[1], x2: b[0], y2: b[1], class: 'tick' }));
  }
  s.append(el('circle', { cx: '100', cy: '100', r: '72', class: 'track' }));
  s.append(el('path', { d: `M ${pt(center - left, 72)} A 72 72 0 ${left + right > 180 ? 1 : 0} 1 ${pt(center + right, 72)}`, class: 'sweep' }));
  const n = pt(center, 80).split(' ');
  const m = pt(center, 56).split(' ');
  s.append(el('line', { x1: m[0], y1: m[1], x2: n[0], y2: n[1], class: 'needle' }));
  s.append(el('text', { x: '100', y: '104', class: 'dial-value' }, v1 ? `≈${Math.round(left * 2)}°` : `${draft.left} | ${draft.right}`));
  s.append(el('text', { x: '100', y: '122', class: 'dial-label' }, draft.inversion ? 'reversed' : 'travel'));
  return s;
}

/** Update everything that depends on the draft without rebuilding the inputs. */
function paintDraft() {
  if (!servo) return;
  const diff = new Set(dirty().map((f) => f.key));
  for (const f of servo.fields) {
    const row = document.querySelector<HTMLElement>(`.field[data-key="${f.key}"]`);
    row?.classList.toggle('changed', diff.has(f.key));
    const was = row?.querySelector('.was');
    if (was) was.textContent = diff.has(f.key) ? `was ${format(f, f.read(servo.block))}` : '';
  }
  document.querySelector('.dial')?.replaceWith(dial() ?? '');
  const w = document.querySelector<HTMLButtonElement>('#write');
  if (w) {
    w.disabled = !diff.size || !!working || !programmer?.canWrite;
    w.textContent = diff.size ? `Write ${diff.size} change${diff.size > 1 ? 's' : ''}` : 'Write';
  }
  const u = document.querySelector<HTMLButtonElement>('#undo');
  if (u) u.disabled = !diff.size || !!working;
}
function paintProgress() {
  if (!flashing) return;
  const bar = document.querySelector('progress');
  if (bar) { bar.max = flashing.total; bar.value = flashing.done; }
  const text = document.querySelector('#percent');
  if (text) text.textContent = `${Math.floor((flashing.done / flashing.total) * 100)}%`;
}
function paintStatus() {
  const el = document.querySelector('#live');
  if (el && status) el.textContent = `${status.volts.toFixed(2)} V   ${status.amps.toFixed(2)} A   ${status.pulse} µs   signal: ${status.source}`;
}

function startView() {
  const supported = webHidAvailable();
  return h('section', { className: 'start' },
    h('h1', {}, 'Program your Axon servos from the browser'),
    h('p', { className: 'lead' }, 'Plug the Axon programmer into this computer, plug a servo into it, then connect.'),
    supported
      ? h('div', { className: 'actions' }, button('Connect programmer', connect, { cls: 'primary big' }))
      : h('p', { className: 'notice bad' }, 'This browser cannot reach USB devices. Open this page in Google Chrome, or in Dia or Edge with USB (HID) access allowed.'),
    h('div', { className: 'gens' },
      h('article', {}, h('h2', {}, 'V1 programmer'), h('p', {}, 'MAX+, MINI+ and MICRO+. Read and change settings, with automatic backups.')),
      h('article', {}, h('h2', {}, 'V2 programmer', h('span', { className: 'tag' }, 'experimental')), h('p', {}, 'MAX MK2 and MINI MK2. Reading only for now; changes unlock after more checks.'))),
    h('p', { className: 'quiet' }, 'No hardware here? ', button('Try the V1 demo', () => startDemo(1), { cls: 'link' }), ' or ', button('the V2 demo', () => startDemo(2), { cls: 'link' }), '.'));
}

function emptyView() {
  const p = programmer!;
  const note = flashNote();
  const broken = p.needsRecovery || note?.generation === p.generation;
  return h('section', { className: 'start' },
    h('h1', {}, broken ? 'A flash did not finish' : 'Plug in a servo'),
    h('p', { className: 'lead' }, broken
      ? `The last flash${note ? ` on ${modelLabel(note.model)}` : ''} was interrupted. Leave that servo plugged in and recover it.`
      : 'It is read automatically. The grey signal wire goes on the right.'),
    h('div', { className: 'actions' },
      broken && p.canFlash ? button('Recover servo', recover, { cls: 'primary big' }) : null,
      button('Read servo', reread, { cls: 'big', disabled: p.needsRecovery })),
    p.canFlash && !broken ? h('p', { className: 'quiet' }, 'Servo not responding after an interrupted flash? ', button('Recover it', recover, { cls: 'link' }), '.') : null);
}

function servoView() {
  const s = servo!;
  const p = programmer!;
  const groups = [...new Set(s.fields.map((f) => f.group))];
  const list = backups().filter((b) => b.generation === s.generation).slice(0, 8);
  return h('div', { className: 'layout' },
    h('main', {},
      h('header', { className: 'servo' },
        h('div', {}, h('h1', {}, modelLabel(s.model)),
          h('p', {}, h('strong', {}, s.mode === 'cr' ? 'Continuous rotation mode' : 'Servo mode'), ` · firmware ${s.firmware} · made ${s.made}`)),
        h('div', { className: 'actions' }, button('Read again', reread), button('Open file', openFile), button('Save file', saveFile))),
      !p.canWrite ? h('p', { className: 'notice info' }, 'Writing to real V2 servos is locked until the app has been tested on a real V2 programmer. You can read settings and save them to a file.') : null,
      ...groups.map((g) => h('fieldset', {}, h('legend', {}, g), ...s.fields.filter((f) => f.group === g).map(control)))),
    h('aside', {},
      dial() ? h('section', { className: 'card dial-card' }, dial()) : null,
      presetsView(s),
      p instanceof V2Programmer ? liveView(p) : null,
      h('section', { className: 'card' }, h('h2', {}, 'Mode'),
        h('p', {}, `This servo is in ${s.mode === 'cr' ? 'continuous rotation' : 'servo'} mode. Switching means flashing a file downloaded from Axon.`),
        p.canFlash
          ? h('div', { className: 'actions' }, button('Flash firmware', flash), button('Test bootloader', bootCheck, { title: 'Enters and leaves the bootloader without erasing' }))
          : h('p', { className: 'quiet' }, 'Flashing real servos is locked until it is checked against Axon\'s Windows software. Use that software to switch modes for now.')),
      h('section', { className: 'card' }, h('h2', {}, 'Backups'),
        demo() ? h('p', { className: 'quiet' }, 'Backups are off in the demo.')
          : list.length ? h('ul', { className: 'backups' }, ...list.map((b) => h('li', {},
            h('span', {}, `${modelLabel(b.model).replace('Axon ', '')} ${b.mode}`, h('small', {}, `${new Date(b.time).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}, ${b.reason}`)),
            button('Use', () => { try { adopt({ ...b, block: backupBlock(b) }, 'Backup'); } catch (e) { say('bad', message(e)); } render(); }, { cls: 'small' }),
            button('Save', () => download(`${b.model}-${b.mode}-${new Date(b.time).toISOString().slice(0, 10)}.${extension(b.generation)}`, toFile(b.generation, backupBlock(b))), { cls: 'small' }))))
            : h('p', { className: 'quiet' }, 'None yet.')),
      h('section', { className: 'card' }, h('h2', {}, 'Factory settings'),
        s.canDefault ? h('div', { className: 'actions' }, button('Reset servo', factory, { disabled: !p.canWrite }))
          : h('p', { className: 'quiet' }, 'Axon does not offer a factory reset for this servo in this mode.'))),
    h('footer', { className: 'writebar' },
      h('button', { type: 'button', id: 'undo', className: 'btn', onclick: () => { draft = readAll(s.fields, s.block); render(); } }, 'Undo changes'),
      h('button', { type: 'button', id: 'write', className: 'btn primary', onclick: write }, 'Write')));
}

function liveView(p: V2Programmer) {
  const quick = async (fn: () => Promise<unknown>) => {
    try { await fn(); } catch (e) { say('bad', message(e)); render(); }
  };
  let sending = false;
  let next: number | null = null;
  const out = h('output', {}, `${status?.pulse || 1500} µs`);
  const drive = async (us: number) => {
    out.textContent = `${us} µs`;
    next = us;
    if (sending) return;
    sending = true;
    while (next !== null) { const v: number = next; next = null; await quick(() => p.pulse(v)); }
    sending = false;
  };
  return h('section', { className: 'card' }, h('h2', {}, 'Live test'),
    h('p', { id: 'live', className: 'mono' }, 'Reading…'),
    h('label', { htmlFor: 'pulse' }, 'Pulse ', out),
    h('input', { id: 'pulse', type: 'range', min: '500', max: '2500', step: '10', value: String(status?.pulse || 1500), disabled: !p.canWrite || !!working, oninput: (e: Event) => void drive(Number((e.target as HTMLInputElement).value)) }),
    h('div', { className: 'actions' },
      button('Use joystick', () => void quick(() => p.useJoystick()), { cls: 'small' }),
      button('Signal off', () => void quick(() => p.pulseOff()), { cls: 'small' })));
}

function flashView() {
  return h('section', { className: 'start', role: 'status' },
    h('h1', {}, `${flashing!.label}… `, h('span', { id: 'percent' }, '0%')),
    h('progress', { max: flashing!.total, value: flashing!.done, 'aria-label': 'Flash progress' }),
    h('p', { className: 'lead' }, 'Do not unplug anything or close this tab.'));
}

function logView() {
  const d = h('details', { className: 'log', open: document.querySelector<HTMLDetailsElement>('.log')?.open ?? false },
    h('summary', {}, 'Activity log'),
    h('div', { className: 'actions' },
      h('label', { className: 'check' }, h('input', { type: 'checkbox', checked: logPackets, onchange: (e: Event) => { logPackets = (e.target as HTMLInputElement).checked; } }), 'Record USB packets'),
      h('button', { type: 'button', className: 'btn small', onclick: () => download('kaxon-log.txt', logLines.join('\n')) }, 'Save log')),
    h('pre', { id: 'log', tabIndex: 0 }, logLines.slice(-400).join('\n')));
  return d;
}

function render() {
  const p = programmer;
  const scroll = scrollY;
  app.replaceChildren(
    h('header', { className: 'top' },
      h('span', { className: 'brand' }, 'KAxon Programmer'),
      h('span', { className: `state ${p ? 'on' : ''}`, role: 'status' }, working ? `${working}…` : p ? `V${p.generation} programmer ${demo() ? '(demo)' : 'connected'}` : 'Not connected'),
      p && !flashing ? button('Disconnect', () => void disconnect(), { cls: 'small' }) : null),
    notice && !flashing ? h('p', { className: `notice ${notice.kind}`, role: notice.kind === 'bad' ? 'alert' : 'status' }, notice.text) : '',
    flashing ? flashView() : !p ? startView() : servo ? servoView() : emptyView(),
    logView(),
    h('p', { className: 'legal' }, 'Unofficial. Not made or endorsed by Axon Robotics. Keep Axon\'s Windows software as a fallback.'));
  paintDraft();
  paintStatus();
  scrollTo(0, scroll);
}

addEventListener('beforeunload', (e) => { if (dirty().length) e.preventDefault(); });
render();

if (webHidAvailable()) {
  navigator.hid.addEventListener('disconnect', () => { if (!flashing && !demo()) void poll(); });
  const auto = async () => {
    if (programmer || working) return;
    const d = await knownDevice();
    if (d) await act('Connecting', async () => attach(await new WebHidTransport(d).open()));
  };
  navigator.hid.addEventListener('connect', () => void auto());
  void auto();
}
if (import.meta.env.PROD && 'serviceWorker' in navigator) void navigator.serviceWorker.register('./sw.js').catch(() => {});
