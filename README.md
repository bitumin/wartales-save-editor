# Wartales Save Editor

A browser-based editor for Wartales `.dat` saves. It covers resources (Gold, Influence, Valour, Reputation and other currencies), Wanted status and path progress; party members on the roster, in the camp and working in the tavern (any class, rank, personality, title such as "the Pigs Bane", level/XP/aptitude, stats (the class base at the unit's level plus the editable level-up bonus), learnt skills, equipment including equipping empty slots, professions (levels, adding and removing them), traits (with the unit a Couple, Owner, Pet, Admirer… trait is about), unit flags, reset build; horsemen and their mounts, horse specialisations, barding and levelled horse traits); and the carried inventory, camp chest and tavern storage (change amounts, item levels and quality stars, add any item, remove items). Traits, classes, skills, items and titles show their in-game English names, and every field is limited to what the game accepts. Saves are read, patched and re-signed entirely client-side; nothing is uploaded.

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
  js/gamedata.js        generated: in-game names, class trees and stats, item types
  js/limits.js          value ranges shared by parsers and inputs
  js/save/hxbit.js      reads the embedded hxbit schemas and walks the whole save
  js/save/model.js      objects, field offsets and references from that walk
  js/save/inventory.js  inventories, resources and new-item encoding
  js/save/unit.js       party units (roster, camp, tavern) read from the model
  js/save/unit-edit.js  unit mutations
  js/save/world.js      Wanted + path progress
  js/save/apply.js      ordered edit application + round-trip verification
  js/ui/                web components
tests/
  smoke.mjs             parse, edit and verify every save in a folder
  check-imports.mjs     every relative import / href resolves
tools/
  extract-gamedata.mjs  regenerate web/js/gamedata.js from the game's res.pak
  hlboot.mjs            HashLink bytecode reader, HLB v4–v7 (types, functions, opcodes)
  hxbit-schema.mjs      extract serialization schemas from the bytecode
  hl-dis.mjs            disassemble one bytecode function
```

### How the save is read

The decompressed save body is a standard [hxbit](https://github.com/HeapsIO/hxbit) save: an `HXS` header with a table of every class used, then the schemas of those classes (field names, types, and whether each class is final), then the object graph rooted at `st.GameState`. `save/hxbit.js` reads those embedded schemas and walks the whole graph, so every object's byte range and field offsets are known exactly. All sample saves are read to their last byte. `tools/hxbit-schema.mjs` extracts the same schemas from the game bytecode, for reference.

Because the schemas travel with the save, saves from different game versions are read by the same code. Where the layout itself changed, the editor follows whichever one the save uses: since 1.0.49836 (Knights of Fardensa) a unit's class, level, XP and used upgrades live in `st.unit.UnitClassesData` → `base` → `_progress` instead of on `st.Unit`, `rank` is a string, `personality` and `overrideUnitClass` are gone, units have a `horseWeapon` slot, and gear carries `colorIndex` / `pattern`. New items are encoded field by field from the save's own schema for the item class.

### How edits are made safely

- Each edit splices the bytes of one field or list element at its exact offset, then the save is re-walked before the next edit.
- Removing something (a trait, item, equipment slot, roster entry) is allowed only when no other part of the save refers to what would be deleted. hxbit writes an object in full only the first time and uses its id afterwards, so deleting a referenced object would leave dangling ids.
- Every download is re-packed, re-read in full (it must parse to the last byte) and checked field by field before it's offered; on any mismatch nothing is downloaded.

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

Every push to `master` is deployed by GitHub Actions ([deploy.yml](.github/workflows/deploy.yml)). It needs the repository secrets `CLOUDFLARE_API_TOKEN` (permission: Cloudflare Pages, Edit) and `CLOUDFLARE_ACCOUNT_ID`. Saves aren't in the repo, so it only checks imports and game data: run `node tests/smoke.mjs <save folder>` before pushing changes to the save code.

To deploy by hand:

```bash
./deploy.sh              # smoke test + deploy (production from master/main)
./deploy.sh --dry-run    # stage dist/ and print the wrangler command
./deploy.sh --help
```

Deploys go to the Cloudflare Pages project `wartales-save-editor` via `wrangler pages deploy`, tagged with the commit; production deploys are also tagged `deploy/<date>` in git. The smoke test uses saves from `$WARTALES_SAVES` (default: `*.dat` in the repo root, which are git-ignored). Run `npx wrangler login` once beforehand.
