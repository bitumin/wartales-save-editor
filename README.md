# Wartales Save Editor

A browser-based editor for Wartales `.dat` saves. It covers resources (including Reputation, Fame and other DLC currencies when present), Wanted status and path progress; party members (any class, rank, personality, level/XP/aptitude, stat bonuses, learnt skills, equipment including equipping empty slots, professions, traits, unit flags, reset build, roster removal); and the carried inventory, camp chest and tavern storage (change amounts and item levels, add any item, remove items). Traits, classes, skills and items show their in-game English names, and every field is limited to what the game and the save format accept. Saves are read, patched and re-signed entirely client-side; nothing is uploaded.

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
  js/catalog.js         game enums, pickers and display-name helpers
  js/gamedata.js        generated: in-game names, class trees, item types
  js/limits.js          value ranges shared by parsers and inputs
  js/save/resources.js  resources (Gold, Influence, …)
  js/save/inventory.js  inventories (slot grids) and new-item encoding
  js/save/unit.js       party unit parsing (progression, upgrades, equipment, traits)
  js/save/unit-edit.js  unit mutations
  js/save/world.js      Wanted + path progress
  js/save/apply.js      ordered edit application + round-trip verification
  js/ui/                web components
tests/
  smoke.mjs             parse, edit and verify every save in a folder
  check-imports.mjs     every relative import / href resolves
tools/
  extract-gamedata.mjs  regenerate web/js/gamedata.js from the game's res.pak
```

### How edits are made safely

- Integers are hxbit varints: 1 byte for 0–127, 5 bytes otherwise. A change that keeps the size is written in place; one that crosses 127/128 is re-encoded (spliced) and everything after it is re-located before the next edit. The exception is quantities stored without an XOR copy (Valour, some inventory slots), which keep their size. Class, flags, personality, stat bonuses, traits, skills and item kinds are always re-encoded.
- Units are identified by name plus ordinal among same-named units.
- Every download is re-packed, re-parsed and checked field by field before it's offered; on any mismatch nothing is downloaded.

### Game data

`web/js/gamedata.js` is generated from the installed game (`data.cdb` and `lang/export_en.xml` inside `res.pak`). Regenerate it after a game update:

```bash
node tools/extract-gamedata.mjs "<Wartales install dir>/res.pak"
```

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
