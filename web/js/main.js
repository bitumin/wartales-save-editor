import { el } from './dom.js';

const missing = [
  typeof DecompressionStream === 'undefined' && 'DecompressionStream',
  typeof CompressionStream === 'undefined' && 'CompressionStream',
  !globalThis.crypto?.subtle?.digest && 'SubtleCrypto (needs https or localhost)',
].filter(Boolean);

if (missing.length) {
  document.body.replaceChildren(el('main', { class: 'container' },
    el('h1', { text: 'Wartales Save Editor' }),
    el('div', { class: 'alert', role: 'alert',
      text: `This browser is missing ${missing.join(', ')}. Use a recent Chrome, Firefox, Edge or Safari.` })));
} else {
  await import('./ui/editor.js');
}
