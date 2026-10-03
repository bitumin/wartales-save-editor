# Wartales Save Editor

A browser-based editor for Wartales `.dat` saves: resources, Wanted status, path progress, party members (class, rank, personality, level/xp/aptitude, stat bonuses, equipment, professions, traits, unit flags, reset build, roster removal) and the team inventory. Saves are read, patched and re-signed entirely client-side; nothing is uploaded.

Live: https://wartales-save-editor.pages.dev

## Development

No build step: `web/` is a static site of plain ES modules.

```bash
npx -y http-server@14 web -p 8765 -c-1
```

Open http://localhost:8765 and drop a save on the page. (Module scripts don't load from `file://`, so a local server is needed.)

### Layout

```
web/
  index.html, styles.css
  js/main.js            feature check + entry
  js/codec.js           container, cipher, signature, varint/string primitives
  js/catalog.js         game enums and curated lists (classes, traits, items, flags)
  js/limits.js          value ranges shared by parsers and inputs
  js/save/resources.js  resources + team inventory
  js/save/unit.js       party unit parsing (progression, upgrades, equipment, traits)
  js/save/unit-edit.js  unit mutations
  js/save/world.js      Wanted + path progress
  js/save/apply.js      ordered edit application + round-trip verification
  js/ui/                web components
tests/
  smoke.mjs             parse, edit and verify every save in a folder
  check-imports.mjs     every relative import / href resolves
```

### How edits are made safely

- Fields stored as hxbit varints take 1 byte for 0–127 and 5 bytes otherwise. In-place edits must keep the width, so inputs are limited accordingly (and to the parser's sanity ranges). Fields that are re-encoded (class, flags, personality, stat bonuses, traits, item kinds) are spliced and the unit is re-located afterwards.
- Units are identified by name plus ordinal among same-named units.
- Every download is re-packed, re-parsed and checked field by field before it's offered; on any mismatch nothing is downloaded.

### Tests

```bash
node tests/smoke.mjs <folder with .dat saves>
```

## Deploy

```bash
./deploy.sh              # smoke test + deploy (production from master/main)
./deploy.sh --dry-run    # stage dist/ and print the wrangler command
./deploy.sh --help
```

Deploys go to the Cloudflare Pages project `wartales-save-editor` via `wrangler pages deploy`, tagged with the commit; production deploys are also tagged `deploy/<date>` in git. The smoke test uses saves from `$WARTALES_SAVES` (default: `*.dat` in the repo root, which are git-ignored). Run `npx wrangler login` once beforehand.
