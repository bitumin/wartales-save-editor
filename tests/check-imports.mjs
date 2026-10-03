// Verify that every relative ES module import and every local href/src in a
// static site directory points at a file that exists.
//
//   node tests/check-imports.mjs [dir]      (default: web)

import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.argv[2] || 'web');
const missing = [];
const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e =>
  e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);

for (const file of walk(root)) {
  const src = fs.readFileSync(file, 'utf8');
  let refs = [];
  if (file.endsWith('.js')) {
    refs = [...src.matchAll(/(?:import|export)\s[^'"]*?from\s*['"](\.[^'"]+)['"]|import\(\s*['"](\.[^'"]+)['"]\s*\)/g)]
      .map(m => m[1] || m[2]);
  } else if (file.endsWith('.html')) {
    refs = [...src.matchAll(/(?:href|src)="([^"#:]+)"/g)].map(m => m[1]);
  }
  for (const ref of refs) {
    const target = path.resolve(path.dirname(file), ref);
    if (!fs.existsSync(target)) missing.push(`${path.relative(root, file)} → ${ref}`);
  }
}
if (missing.length) {
  console.error(`Broken references in ${root}:\n  ${missing.join('\n  ')}`);
  process.exit(1);
}
console.log(`All references in ${path.relative(process.cwd(), root) || '.'} resolve.`);
