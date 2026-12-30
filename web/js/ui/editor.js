// Root component: file loading, section rendering, change tracking and the
// patch → verify → download flow.

import { el, option } from '../dom.js';
import { unpack } from '../codec.js';
import { RESOURCE_LABEL, TALENT_GROUPS, itemName, maxValour, talentRequires } from '../catalog.js';
import { anyWidthRange, capped, GAME, LIMITS } from '../limits.js';
import { buildModel } from '../save/model.js';
import { findInventories, findResources } from '../save/inventory.js';
import { partyUnits, rosterRemovalBlocker } from '../save/unit.js';
import { WANTED_FIELDS, findGameOptions, findProgress, findWanted } from '../save/world.js';
import { applyEdits, countEdits, packAndVerify } from '../save/apply.js';
import { changedValue, checkbox, field, heading, help, floatInput, intInput, isInvalid, resetControl, trackedSelect } from './fields.js';
import { chipEditor, pendingChips, resetChips } from './chips.js';
import { INVENTORY_LABELS } from './options.js';
import './unit-card.js';
import './inventory-view.js';

const BUILD = document.querySelector('meta[name="build"]')?.content || 'dev';
const PENDING = '[data-pending], .chip[data-mode="add"], .chip[data-mode="remove"], .chip[data-star-dirty][data-mode="existing"], .chip[data-level-dirty][data-mode="existing"], .chip[data-target-dirty][data-mode="existing"]';

class WartalesEditor extends HTMLElement {
  connectedCallback() {
    this.state = null;
    this.addEventListener('input', () => this.refreshStatus());
    this.addEventListener('change', () => this.refreshStatus());
    this.addEventListener('undo-scope', e => this.resetEdits(e.target));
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
  fileInput() {
    return el('input', { type: 'file', accept: '.dat', class: 'visually-hidden',
      onchange: e => { const f = e.target.files?.[0]; if (f) this.openFile(f); e.target.value = ''; } });
  }

  renderEmpty(errMsg) {
    this.state = null;
    this.status = null;
    this.replaceChildren(el('main', { class: 'container narrow' },
      el('header', { class: 'top' }, el('h1', { text: 'Wartales Save Editor' })),
      errMsg ? el('div', { class: 'alert', role: 'alert', text: errMsg }) : null,
      el('label', { class: 'dropzone' },
        el('strong', null, 'Drop a Wartales ', el('code', { text: '.dat' }), ' save here, or click to choose one'),
        el('span', { class: 'hint', text: 'The file is read and patched entirely in your browser — nothing is uploaded.' }),
        this.fileInput()),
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
      const model = buildModel(st.body);                    // reads the whole save exactly
      const companions = partyUnits(model);
      this.state = {
        ...st, fileName: file.name, model,
        resources: findResources(model),
        companions,
        inventories: findInventories(model),
        wanted: findWanted(model),
        progress: findProgress(model),
        options: findGameOptions(model),
        removalBlockers: new Map(companions.map(c => [c.key, rosterRemovalBlocker(c)])),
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

    const sections = [
      this.overviewSection(), this.unitsSection(), this.inventorySection(),
    ].filter(Boolean);
    this.nav = el('nav', { class: 'section-nav', 'aria-label': 'Sections' }, sections.map(sec =>
      el('a', { href: `#${sec.id}`, data: { target: sec.id },
        onclick: e => { e.preventDefault(); sec.open = true; sec.scrollIntoView({ behavior: 'smooth', block: 'start' }); } },
        sec.dataset.title, el('span', { class: 'nav-count', hidden: true }))));

    const items = s.inventories.reduce((n, i) => n + i.slots.filter(x => !x.empty).length, 0);
    this.replaceChildren(el('main', { class: 'container' },
      el('header', { class: 'top' },
        el('h1', { text: 'Wartales Save Editor' }),
        el('span', { class: 'file', text: s.fileName }),
        el('span', { class: 'muted small summary', text:
          `${s.companions.length} units · ${items} items in ${s.inventories.length} inventor${s.inventories.length === 1 ? 'y' : 'ies'}` })),
      el('div', { class: 'toolbar' },
        el('div', { class: 'toolbar-main' },
          this.downloadBtn,
          el('button', { class: 'ghost', text: 'Undo all', onclick: () => this.resetEdits(this) }),
          el('label', { class: 'button ghost' }, 'Open another file', this.fileInput()),
          this.status),
        this.nav),
      sections,
      this.result,
      this.footer()));
    this.refreshStatus();
  }

  section(title, id, ...body) {
    const sec = el('details', { class: 'panel', open: true, id, data: { title } },
      el('summary', null, el('h2', { text: title }), el('span', { class: 'badge edits', hidden: true })),
      el('div', { class: 'panel-body' }, body));
    return sec;
  }

  // Resources, Wanted, game mode and Paths share one compact panel; troop
  // talents span its full width underneath.
  overviewSection() {
    const { resources, wanted: w, progress } = this.state;
    const parts = [];
    this.valourMax = el('span', { class: 'field-max' });
    if (resources.length) parts.push(el('div', { class: 'ov-block' }, el('h3', { text: 'Resources' }),
      el('div', { class: 'grid g4' }, resources.map(r => {
        const f = field(RESOURCE_LABEL[r.name] || itemName(r.name), intInput(r.value, anyWidthRange(LIMITS.quantity),
          { data: { role: 'resource', name: r.name } }));
        if (r.name === 'ActionPoint') f.querySelector('.field-label').append(' ', this.valourMax);
        return f;
      }))));
    if (w) {
      const f32 = { min: LIMITS.f32[0], max: LIMITS.f32[1] };
      parts.push(el('div', { class: 'ov-block' }, el('h3', { text: 'Wanted' }),
        el('div', { class: 'grid g3' }, WANTED_FIELDS.map(spec =>
          field(spec.label, spec.kind === 'bool'
            ? checkbox(w[spec.key], { data: { role: 'wanted', field: spec.key } })
            : floatInput(w[spec.key], f32, { data: { role: 'wanted', field: spec.key } }))))));
    }
    const paths = progress?.pathInfo.filter(p => p.path) || [];
    const opts = this.state.options;
    if (opts) {
      const mode = trackedSelect([
        option('locked', 'Region-locked'),
        option('adaptive', 'Adaptive'),
      ], opts.noScaling ? 'locked' : 'adaptive', { data: { role: 'game-mode' } });
      mode.title = 'Region-locked: each region has fixed enemy levels. Adaptive: enemies scale with your troop.';
      parts.push(el('div', { class: 'ov-block' }, heading('h3', 'Game mode', 'Region-locked: each region has fixed enemy levels. Adaptive: enemies scale with your troop. Chosen when the campaign starts; changing it here rewrites the save and its load-menu entry. Check in-game how already-spawned enemies react.'),
        el('div', { class: 'grid g2' }, field('Enemy levels', mode))));
    }
    if (paths.length) parts.push(el('div', { class: 'ov-block' }, el('h3', { text: 'Paths' }),
      el('table', { class: 'paths' },
        el('thead', null, el('tr', null, el('th'), el('th', { text: 'Level' }), el('th', { text: 'XP' }))),
        el('tbody', null, paths.map(p => el('tr', null,
          el('th', null, p.path.replace(/^Path/, ''), p.completed ? el('span', { class: 'tag', text: 'done' }) : null),
          el('td', null, intInput(p.level, anyWidthRange(capped(p.level, GAME.pathLevel, LIMITS.pathLevel)),
            { data: { role: 'path', path: p.path, field: 'level' }, 'aria-label': `${p.path} level` })),
          el('td', null, intInput(p.xp, anyWidthRange(LIMITS.pathXp),
            { data: { role: 'path', path: p.path, field: 'xp' }, 'aria-label': `${p.path} xp` }))))))));
    if (progress?.meta_off != null) {
      const listed = new Set(TALENT_GROUPS.flatMap(([, ids]) => ids));
      const other = progress.learntMeta.filter(id => !listed.has(id));
      const hint = id => {
        const req = talentRequires(id);
        return req.length ? `needs ${req.map(itemName).join(', ')}` : '';
      };
      parts.push(el('div', { class: 'ov-block talents' }, heading('h3', 'Troop talents', 'Compendium and path talents. Adding one here skips its cost (Knowledge or path points) and its prerequisites; check them in-game.'),
        chipEditor({ items: progress.learntMeta.map(id => ({ id })), role: 'talent', max: LIMITS.talentEntries,
          groups: other.length ? [...TALENT_GROUPS, ['Other (learnt in this save)', other]] : TALENT_GROUPS,
          label: itemName, hint, placeholder: 'Learn a talent…', onChange: () => this.refreshStatus() })));
    }
    if (!parts.length) return null;
    const sec = this.section('Troop', 'troop', el('div', { class: 'overview' }, parts));
    sec.querySelector('summary h2').append(help('Hover a field to see its allowed range.'));
    return sec;
  }

  unitsSection() {
    const { companions, removalBlockers, model } = this.state;
    if (!companions.length) return null;
    const open = companions.length <= 2;
    const cards = companions.map(c => {
      const card = document.createElement('unit-card');
      const sameName = companions.filter(x => x.name === c.name).length > 1;
      card.bind(c, { removalBlocker: removalBlockers.get(c.key), open, model, sameName, party: companions });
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
    const { inventories, model } = this.state;
    if (!inventories.length) return null;
    const tabs = el('div', { class: 'tabs', role: 'tablist' });
    const panes = el('div');
    inventories.forEach((inv, i) => {
      const [label, desc] = INVENTORY_LABELS[inv.kind];
      const used = inv.slots.filter(s => !s.empty).length;
      const view = document.createElement('inventory-view');
      view.bind(inv, model);
      view.hidden = i > 0;
      const tab = el('button', { type: 'button', class: `tab${i ? '' : ' active'}`, role: 'tab', title: desc,
        'aria-selected': String(!i), onclick: () => {
          tabs.querySelectorAll('.tab').forEach(t => { t.classList.remove('active'); t.setAttribute('aria-selected', 'false'); });
          tab.classList.add('active'); tab.setAttribute('aria-selected', 'true');
          panes.querySelectorAll('inventory-view').forEach(v => { v.hidden = v !== view; });
        } }, label, el('span', { class: 'tab-sub', text: `${used}/${inv.slots.length}` }), el('span', { class: 'badge edits', hidden: true }));
      tab.view = view;
      view.tab = tab;
      tabs.append(tab);
      panes.append(view);
    });
    return this.section('Inventories', 'inventories', tabs, panes);
  }

  // ---------------------------------------------------------------- state
  controls(root = this) { return root.querySelectorAll('[data-orig]'); }

  dirtyCount() {
    if (!this.state) return 0;
    let n = 0;
    for (const c of this.controls()) if (!c.closest('[data-pending]') && changedValue(c) !== undefined) n++;
    return n + this.querySelectorAll(PENDING).length;
  }

  // Max Valour from the pending talents and the roster's Natural Born
  // Leaders, including pending trait and roster changes.
  updateValourNote() {
    const note = this.valourMax, prog = this.state?.progress;
    if (!note) return;
    const drop = new Set(pendingChips(this, 'talent', 'remove'));
    const talents = [...(prog?.learntMeta || []).filter(t => !drop.has(t)), ...pendingChips(this, 'talent', 'add')];
    let leaders = 0;
    for (const card of this.querySelectorAll('unit-card')) {
      const c = card.comp;
      if (c.where !== 'roster' || card.querySelector('[data-role="remove"]')?.checked) continue;
      const gone = new Set(pendingChips(card, 'trait', 'remove'));
      const traits = [...(c.post?.traits || []).map(t => t.trait_kind).filter(t => !gone.has(t)), ...pendingChips(card, 'trait', 'add')];
      if (traits.includes('LeaderSoul')) leaders++;
    }
    const v = maxValour(talents, leaders);
    note.textContent = `max ${v.total}`;
    note.title = `Max Valour ${v.total} = ${v.base} base + ${v.fromTalents} from talents + ${v.fromLeaders} from `
      + `${leaders} Natural Born Leader${leaders === 1 ? '' : 's'}. A tent, meals and high morale add more in-game. `
      + 'Valour above the maximum is lowered to it when the save loads.';
  }

  refreshStatus() {
    this.updateValourNote();
    if (!this.status) return;
    let dirty = 0, invalid = 0;
    const perScope = new Map();
    const bump = node => {
      for (const scope of [node.closest('unit-card'), node.closest('inventory-view')?.tab, node.closest('details.panel')]) {
        if (scope) perScope.set(scope, (perScope.get(scope) || 0) + 1);
      }
    };
    for (const c of this.controls()) {
      const changed = changedValue(c) !== undefined;
      const bad = isInvalid(c);
      c.classList.toggle('changed', changed);
      c.classList.toggle('invalid', bad);
      if (bad) invalid++;
      if (changed && !c.closest('[data-pending]')) { dirty++; bump(c); }
    }
    for (const p of this.querySelectorAll(PENDING)) { dirty++; bump(p); }
    const plural = n => `${n} edit${n === 1 ? '' : 's'}`;
    for (const badge of this.querySelectorAll('.badge.edits')) {
      const scope = badge.closest('unit-card') || badge.closest('.tab') || badge.closest('details.panel');
      const n = perScope.get(scope) || 0;
      badge.hidden = !n;
      badge.textContent = plural(n);
    }
    for (const a of this.nav.querySelectorAll('a')) {
      const n = perScope.get(this.querySelector(`#${a.dataset.target}`)) || 0;
      const count = a.querySelector('.nav-count');
      count.hidden = !n;
      count.textContent = n;
    }
    this.status.className = `badge${invalid ? ' error' : dirty ? ' changed' : ''}`;
    this.status.textContent = invalid ? `${plural(dirty)} · ${invalid} invalid` : dirty ? `${plural(dirty)} pending` : 'no edits';
    this.downloadBtn.disabled = !dirty || invalid > 0;
    this.downloadBtn.title = invalid ? 'Fix the fields marked in red first' : dirty ? '' : 'Nothing to patch yet';
  }

  // Undo every pending edit under `root` (the whole editor or one unit card).
  resetEdits(root) {
    for (const p of [...root.querySelectorAll('[data-pending]')]) p._undo?.();
    resetChips(root);
    for (const c of this.controls(root)) { resetControl(c); c.dispatchEvent(new Event('change')); }
    for (const card of root.matches?.('unit-card') ? [root] : root.querySelectorAll('unit-card')) card.classList.remove('resetting', 'removing');
    root.querySelectorAll('tr.removing').forEach(r => r.classList.remove('removing'));
    if (root === this) this.result.replaceChildren();
    this.refreshStatus();
  }

  collectEdits() {
    const e = { resources: {}, wanted: {}, paths: [], companions: [], inventory: [], inventoryAdd: [], options: {} };
    const each = (role, fn) => {
      for (const c of this.querySelectorAll(`[data-role="${role}"]`)) {
        const v = changedValue(c);
        if (v !== undefined) fn(c, v);
      }
    };
    each('resource', (c, v) => { e.resources[c.dataset.name] = v; });
    each('wanted', (c, v) => { e.wanted[c.dataset.field] = v; });
    each('path', (c, v) => e.paths.push({ path: c.dataset.path, field: c.dataset.field, val: v }));
    each('game-mode', (c, v) => { e.options.noScaling = v === 'locked'; });
    const tAdd = pendingChips(this, 'talent', 'add'), tRemove = pendingChips(this, 'talent', 'remove');
    if (tAdd.length || tRemove.length) e.talents = { add: tAdd, remove: tRemove };
    for (const card of this.querySelectorAll('unit-card')) {
      const u = card.collect();
      if (u) e.companions.push(u);
    }
    for (const view of this.querySelectorAll('inventory-view')) {
      const { inventory, inventoryAdd } = view.collect();
      e.inventory.push(...inventory);
      e.inventoryAdd.push(...inventoryAdd);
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
      const { body, header, log, errors, placements } = applyEdits(this.state.body, edits, this.state.header);
      const verify = await packAndVerify(this.state, body, edits, placements, header);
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
    const logBox = (title, rows) => rows.length ? el('details', { class: 'sub', open: !ok },
      el('summary', null, `${title} (${rows.length})`),
      el('div', { class: 'log' }, rows.map(l => el('div', { class: l.ok ? 'ok' : 'err', text: `${l.ok ? '✓' : '✗'} ${l.msg}` })))) : null;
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
