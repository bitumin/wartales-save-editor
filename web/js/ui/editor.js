// Root component: file loading, section rendering, change tracking and the
// patch → verify → download flow.

import { el } from '../dom.js';
import { unpack } from '../codec.js';
import { RESOURCES, RESOURCE_LABEL, itemName } from '../catalog.js';
import { inPlaceIntRange, LIMITS } from '../limits.js';
import { findTeamInventory, scanResources } from '../save/resources.js';
import { enumerateCompanions, rosterRemovalBlocker } from '../save/unit.js';
import { WANTED_FIELDS, findProgress, findWanted } from '../save/world.js';
import { applyEdits, countEdits, packAndVerify } from '../save/apply.js';
import { changedValue, checkbox, field, floatInput, intInput, isInvalid, resetControl } from './fields.js';
import './unit-card.js';

const BUILD = document.querySelector('meta[name="build"]')?.content || 'dev';

class WartalesEditor extends HTMLElement {
  connectedCallback() {
    this.state = null;
    this.addEventListener('input', () => this.refreshStatus());
    this.addEventListener('change', () => this.refreshStatus());
    // Drop a save anywhere on the page.
    document.addEventListener('dragover', e => { e.preventDefault(); document.body.classList.add('dragging'); });
    document.addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
    document.addEventListener('drop', e => {
      e.preventDefault();
      document.body.classList.remove('dragging');
      const f = e.dataTransfer?.files?.[0];
      if (f) this.openFile(f);
    });
    window.addEventListener('beforeunload', e => { if (this.dirtyCount()) e.preventDefault(); });
    this.renderEmpty();
  }

  // ---------------------------------------------------------------- loading
  renderEmpty(errMsg) {
    this.state = null;
    const input = el('input', { type: 'file', accept: '.dat', class: 'visually-hidden',
      onchange: e => { const f = e.target.files?.[0]; if (f) this.openFile(f); } });
    this.replaceChildren(el('main', { class: 'container' },
      el('header', { class: 'top' }, el('h1', { text: 'Wartales Save Editor' })),
      errMsg ? el('div', { class: 'alert', role: 'alert', text: errMsg }) : null,
      el('label', { class: 'dropzone' },
        el('strong', null, 'Drop a Wartales ', el('code', { text: '.dat' }), ' save here, or click to choose one'),
        el('span', { class: 'hint', text: 'The file is read and patched entirely in your browser — nothing is uploaded.' }),
        input),
      el('section', { class: 'help' },
        el('h2', { text: 'Where are my saves?' }),
        el('ul', null,
          el('li', null, el('b', { text: 'Steam: ' }), 'right-click Wartales in your library → Manage → Browse local files, then open the ',
            el('code', { text: 'save' }), ' folder (usually ', el('code', { text: '…\\steamapps\\common\\Wartales\\save' }), ').'),
          el('li', null, el('b', { text: 'GOG: ' }), 'the ', el('code', { text: 'save' }), ' folder inside the install folder (e.g. ',
            el('code', { text: 'C:\\GOG Games\\Wartales\\save' }), ').'),
          el('li', null, el('b', { text: 'Game Pass: ' }), 'saves live under ',
            el('code', { text: '%LOCALAPPDATA%\\Packages\\7286ShiroGamesSAS.Wartales_…\\SystemAppData\\xgs' }),
            ' and use a different container; they may not open here.')),
        el('p', null, 'Files are named ', el('code', { text: 'save000.dat' }), ', ', el('code', { text: 'quicksave.dat' }),
          ', ', el('code', { text: 'autosave.dat' }), '.'),
        el('p', null, 'Back up the original first. The patched file downloads as ',
          el('code', { text: '<name>_patched.dat' }),
          ' — rename it to the original name and put it back in the save folder.')),
      this.footer()));
  }

  footer() {
    return el('footer', { class: 'footer' }, `Runs entirely in your browser · build ${BUILD}`);
  }

  async openFile(file) {
    if (this.state && this.dirtyCount() && !confirm('Discard your pending edits and open another file?')) return;
    try {
      const raw = new Uint8Array(await file.arrayBuffer());
      const st = await unpack(raw);
      const body = st.body;
      const companions = enumerateCompanions(body);
      this.state = {
        ...st, fileName: file.name,
        resources: scanResources(body, RESOURCES.map(([n]) => n)),
        companions,
        inventory: findTeamInventory(body),
        wanted: findWanted(body),
        progress: findProgress(body),
        removalBlockers: new Map(companions.map(c => [c.key, rosterRemovalBlocker(body, companions, c)])),
      };
      this.renderEditor();
    } catch (e) {
      console.error(e);
      this.renderEmpty(`Couldn't read ${file.name}: ${e.message}`);
    }
  }

  // ---------------------------------------------------------------- editor
  renderEditor() {
    const s = this.state;
    this.status = el('span', { class: 'badge', role: 'status', text: 'no edits' });
    this.downloadBtn = el('button', { class: 'primary', text: 'Download patched save', disabled: true,
      onclick: () => this.download() });
    this.result = el('div', { class: 'result' });
    const fileInput = el('input', { type: 'file', accept: '.dat', class: 'visually-hidden',
      onchange: e => { const f = e.target.files?.[0]; if (f) this.openFile(f); e.target.value = ''; } });

    const sections = [
      this.resourcesSection(), this.wantedSection(), this.pathsSection(),
      this.unitsSection(), this.inventorySection(),
    ].filter(Boolean);

    this.replaceChildren(el('main', { class: 'container' },
      el('header', { class: 'top' },
        el('h1', { text: 'Wartales Save Editor' }),
        el('span', { class: 'file', text: s.fileName })),
      el('div', { class: 'toolbar' },
        this.downloadBtn,
        el('button', { class: 'ghost', text: 'Undo all edits', onclick: () => this.resetEdits() }),
        el('label', { class: 'button ghost' }, 'Open another file', fileInput),
        this.status),
      el('p', { class: 'muted small summary' },
        `${s.companions.length} units · ${s.inventory.length} inventory items · `
        + `${s.resources.length}/${RESOURCES.length} resources · `
        + `${s.encrypted ? 'encrypted' : 'plain'}, ${s.compressed ? 'compressed' : 'uncompressed'}, `
        + `${(s.body.length / 1024 / 1024).toFixed(1)} MB body`),
      sections,
      this.result,
      this.footer()));
    this.refreshStatus();
  }

  section(title, id, ...body) {
    return el('details', { class: 'panel', open: true, id },
      el('summary', null, el('h2', { text: title }), el('span', { class: 'badge edits', hidden: true })),
      el('div', { class: 'panel-body' }, body));
  }

  resourcesSection() {
    const { resources } = this.state;
    if (!resources.length) return null;
    return this.section('Resources', 'resources', el('div', { class: 'grid' }, resources.map(r =>
      field(RESOURCE_LABEL[r.name], intInput(r.value, inPlaceIntRange(r.value, LIMITS.quantity),
        { data: { role: 'resource', name: r.name } })))),
      el('p', { class: 'muted small', text: 'Values below 128 are stored in one byte and can only be set to 0–127; '
        + 'values of 128 and above can be set up to 138 million. Hover a field to see its range.' }));
  }

  wantedSection() {
    const w = this.state.wanted;
    if (!w) return null;
    const f32 = { min: LIMITS.f32[0], max: LIMITS.f32[1] };
    return this.section('Wanted', 'wanted', el('div', { class: 'grid' }, WANTED_FIELDS.map(spec =>
      field(spec.label, spec.kind === 'bool'
        ? checkbox(w[spec.key], { data: { role: 'wanted', field: spec.key } })
        : floatInput(w[spec.key], f32, { data: { role: 'wanted', field: spec.key } })))));
  }

  pathsSection() {
    const paths = this.state.progress?.pathInfo.filter(p => p.path) || [];
    if (!paths.length) return null;
    return this.section('Paths', 'paths', el('table', { class: 'paths' },
      el('thead', null, el('tr', null, el('th', { text: 'path' }), el('th', { text: 'level' }), el('th', { text: 'xp' }), el('th'))),
      el('tbody', null, paths.map(p => el('tr', null,
        el('th', { text: p.path }),
        el('td', null, intInput(p.level, inPlaceIntRange(p.level, LIMITS.pathLevel),
          { data: { role: 'path', path: p.path, field: 'level' }, 'aria-label': `${p.path} level` })),
        el('td', null, intInput(p.xp, inPlaceIntRange(p.xp, LIMITS.pathXp),
          { data: { role: 'path', path: p.path, field: 'xp' }, 'aria-label': `${p.path} xp` })),
        el('td', { class: 'muted', text: p.completed ? 'completed' : '' }))))));
  }

  unitsSection() {
    const { companions, removalBlockers } = this.state;
    if (!companions.length) return null;
    const open = companions.length <= 2;
    const cards = companions.map(c => {
      const card = document.createElement('unit-card');
      card.bind(c, { removalBlocker: removalBlockers.get(c.key), open });
      return card;
    });
    const toggle = state => () => this.querySelectorAll('unit-card > details').forEach(d => { d.open = state; });
    return this.section(`Party (${companions.length})`, 'party',
      el('div', { class: 'row-actions' },
        el('button', { class: 'small ghost', text: 'Expand all', onclick: toggle(true) }),
        el('button', { class: 'small ghost', text: 'Collapse all', onclick: toggle(false) })),
      cards);
  }

  inventorySection() {
    const inv = this.state.inventory;
    if (!inv.length) return null;
    const count = el('span', { class: 'muted small' });
    const filter = el('input', { type: 'search', placeholder: 'Filter by name…', 'aria-label': 'filter inventory' });
    const onlyChanged = el('input', { type: 'checkbox' });
    const tbody = el('tbody', null, inv.map(e => el('tr', { data: { name: `${itemName(e.name)} ${e.name}`.toLowerCase() } },
      el('td', { class: 'name' }, itemName(e.name), itemName(e.name) === e.name ? null : el('span', { class: 'muted small', text: ` ${e.name}` })),
      el('td', null, intInput(e.qty, inPlaceIntRange(e.qty, LIMITS.quantity),
        { data: { role: 'inv', id: String(e.id), name: e.name }, 'aria-label': `${e.name} quantity` })),
      el('td', { class: 'muted mono', text: `0x${e.id.toString(16)}` }))));
    const apply = () => {
      const q = filter.value.trim().toLowerCase();
      let shown = 0;
      for (const tr of tbody.rows) {
        const vis = (!q || tr.dataset.name.includes(q))
          && (!onlyChanged.checked || tr.querySelector('input.changed'));
        tr.hidden = !vis;
        if (vis) shown++;
      }
      count.textContent = `${shown} of ${inv.length}`;
    };
    filter.addEventListener('input', apply);
    onlyChanged.addEventListener('change', apply);
    apply();
    return this.section(`Inventory (${inv.length})`, 'inventory',
      el('div', { class: 'inv-controls' }, filter, el('label', { class: 'small' }, onlyChanged, ' changed only'), count),
      el('table', { class: 'inv' },
        el('thead', null, el('tr', null, el('th', { text: 'item' }), el('th', { text: 'quantity' }), el('th', { text: 'uid' }))),
        tbody));
  }

  // ---------------------------------------------------------------- state
  controls() { return this.querySelectorAll('[data-orig]'); }

  dirtyCount() {
    if (!this.state) return 0;
    let n = 0;
    for (const c of this.controls()) if (changedValue(c) !== undefined) n++;
    return n + this.querySelectorAll('.trait-chip[data-mode="add"], .trait-chip[data-mode="remove"]').length;
  }

  refreshStatus() {
    if (!this.status) return;
    let dirty = 0, invalid = 0;
    const perScope = new Map();
    const bump = node => {
      for (const scope of [node.closest('unit-card'), node.closest('details.panel')]) {
        if (scope) perScope.set(scope, (perScope.get(scope) || 0) + 1);
      }
    };
    for (const c of this.controls()) {
      const changed = changedValue(c) !== undefined;
      const bad = isInvalid(c);
      c.classList.toggle('changed', changed);
      c.classList.toggle('invalid', bad);
      if (bad) invalid++;
      if (changed) { dirty++; bump(c); }
    }
    for (const chip of this.querySelectorAll('.trait-chip[data-mode="add"], .trait-chip[data-mode="remove"]')) {
      dirty++; bump(chip);
    }
    for (const scope of this.querySelectorAll('unit-card, details.panel')) {
      const badge = scope.querySelector(':scope > summary .badge.edits, :scope > details > summary .badge.edits');
      if (!badge) continue;
      const n = perScope.get(scope) || 0;
      badge.hidden = !n;
      badge.textContent = `${n} edit${n === 1 ? '' : 's'}`;
    }
    const plural = n => `${n} edit${n === 1 ? '' : 's'}`;
    this.status.className = `badge${invalid ? ' error' : dirty ? ' changed' : ''}`;
    this.status.textContent = invalid ? `${plural(dirty)} · ${invalid} invalid` : dirty ? `${plural(dirty)} pending` : 'no edits';
    this.downloadBtn.disabled = !dirty || invalid > 0;
    this.downloadBtn.title = invalid ? 'Fix the fields marked in red first' : dirty ? '' : 'Nothing to patch yet';
  }

  resetEdits() {
    for (const c of this.controls()) resetControl(c);
    for (const chip of this.querySelectorAll('.trait-chip[data-mode="add"]')) chip.querySelector('button')?.click();
    for (const chip of this.querySelectorAll('.trait-chip[data-mode="remove"]')) chip.querySelector('button')?.click();
    for (const card of this.querySelectorAll('unit-card')) card.classList.remove('resetting', 'removing');
    this.result.replaceChildren();
    this.refreshStatus();
  }

  collectEdits() {
    const e = { resources: {}, wanted: {}, paths: [], companions: [], inventory: [] };
    const each = (role, fn) => {
      for (const c of this.querySelectorAll(`[data-role="${role}"]`)) {
        const v = changedValue(c);
        if (v !== undefined) fn(c, v);
      }
    };
    each('resource', (c, v) => { e.resources[c.dataset.name] = v; });
    each('wanted', (c, v) => { e.wanted[c.dataset.field] = v; });
    each('path', (c, v) => e.paths.push({ path: c.dataset.path, field: c.dataset.field, val: v }));
    each('inv', (c, v) => e.inventory.push({ id: Number(c.dataset.id), name: c.dataset.name, qty: v }));
    for (const card of this.querySelectorAll('unit-card')) {
      const u = card.collect();
      if (u) e.companions.push(u);
    }
    return e;
  }

  // ---------------------------------------------------------------- patch
  async download() {
    const edits = this.collectEdits();
    if (!countEdits(edits)) return;
    this.downloadBtn.disabled = true;
    this.downloadBtn.textContent = 'Patching…';
    try {
      const { body, log, errors } = applyEdits(this.state.body, edits);
      const verify = await packAndVerify(this.state, body, edits);
      if (errors.length || !verify.allOk) {
        this.showResult({ ok: false, log, lines: verify.lines });
        return;
      }
      const name = /\.dat$/i.test(this.state.fileName)
        ? this.state.fileName.replace(/\.dat$/i, '_patched.dat')
        : `${this.state.fileName}_patched.dat`;
      saveFile(verify.packed, name);
      this.showResult({ ok: true, log, lines: verify.lines, name, size: verify.packed.length });
    } catch (e) {
      console.error(e);
      this.showResult({ ok: false, log: [{ ok: false, msg: e.message }], lines: [] });
    } finally {
      this.downloadBtn.textContent = 'Download patched save';
      this.refreshStatus();
    }
  }

  showResult({ ok, log, lines, name, size }) {
    const logBox = (title, rows) => rows.length ? [el('h3', { text: title }),
      el('div', { class: 'log' }, rows.map(l => el('div', { class: l.ok ? 'ok' : 'err', text: `${l.ok ? '✓' : '✗'} ${l.msg}` })))] : null;
    this.result.replaceChildren(el('section', { class: 'panel result-panel' },
      el('h2', { text: ok ? 'Patched save downloaded' : 'Patch failed — nothing was downloaded' }),
      ok
        ? el('div', { class: 'alert ok' }, 'Saved ', el('b', { text: name }), ` (${size.toLocaleString()} bytes). `
            + 'Every edit was re-read from the packed file and matched. Rename it to the original file name before loading it in-game.')
        : el('div', { class: 'alert', text: 'Some edits could not be applied or verified. See the log below; no file was produced.' }),
      logBox('What changed', log),
      logBox('Verification', lines)));
    this.result.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}
customElements.define('wartales-editor', WartalesEditor);

function saveFile(bytes, filename) {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  const a = el('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 0);
}
