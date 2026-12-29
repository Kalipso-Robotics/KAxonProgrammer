type Child = Node | string | null | undefined | false;
type Props = Record<string, unknown>;

/** Tiny element builder. `on*` props become listeners; text is never parsed as HTML. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v as EventListener);
    else if (k in el && !k.includes('-') && k !== 'list') (el as unknown as Props)[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  el.append(...children.filter((c): c is Node | string => c !== null && c !== undefined && c !== false));
  return el;
}

export function download(name: string, data: Uint8Array | string) {
  const url = URL.createObjectURL(new Blob([data as BlobPart]));
  h('a', { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function pickFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept });
    input.addEventListener('change', () => resolve(input.files?.[0] ?? null));
    input.addEventListener('cancel', () => resolve(null));
    input.click();
  });
}

/** Modal question. Resolves true only when confirmed. With `form`, the body has inputs and Enter confirms. */
export function ask(o: { title: string; body: Child[]; confirm: string; danger?: boolean; check?: string; form?: boolean }): Promise<boolean> {
  return new Promise((resolve) => {
    const ok = h('button', { type: 'submit', value: 'ok', className: o.danger ? 'btn danger' : 'btn primary', disabled: !!o.check }, o.confirm);
    const box = o.check && h('label', { className: 'check' },
      h('input', { type: 'checkbox', onchange: (e: Event) => { ok.disabled = !(e.target as HTMLInputElement).checked; } }), h('span', {}, o.check));
    const d = h('dialog', { 'aria-label': o.title },
      h('form', { method: 'dialog' },
        h('h2', {}, o.title), h('div', { className: 'dialog-body' }, ...o.body), box || null,
        h('div', { className: 'actions' }, h('button', { type: o.form ? 'button' : 'submit', value: 'cancel', className: 'btn', autofocus: !o.form, onclick: () => { if (o.form) d.close('cancel'); } }, 'Cancel'), ok)));
    d.addEventListener('close', () => { d.remove(); resolve(d.returnValue === 'ok'); });
    document.body.append(d);
    d.showModal();
  });
}
