// Regenerate web/js/gamedata.js from an installed copy of the game: reads
// data.cdb (CastleDB) and lang/export_<lang>.xml out of res.pak and writes
// the in-game display names for traits, classes, skills and items, plus each
// class's skill tree. Run after a game update:
//
//   node tools/extract-gamedata.mjs "<Wartales install dir>/res.pak" [en]

import fs from 'node:fs';
import path from 'node:path';

const [pakPath, lang = 'en'] = process.argv.slice(2);
if (!pakPath) { console.error('usage: node tools/extract-gamedata.mjs <res.pak> [lang]'); process.exit(2); }

// Heaps PAK: "PAK" + version, int32 header size, int32 data size, then the
// file tree. File data offsets are relative to the end of the header.
function readPak(file, wanted) {
  const fd = fs.openSync(file, 'r');
  const head = Buffer.alloc(12);
  fs.readSync(fd, head, 0, 12, 0);
  if (head.toString('latin1', 0, 3) !== 'PAK') throw new Error(`${file} is not a PAK archive`);
  const headerSize = head.readInt32LE(4);
  const hdr = Buffer.alloc(headerSize);
  fs.readSync(fd, hdr, 0, headerSize, 0);
  let p = 12;
  const out = {};
  const entry = prefix => {
    const n = hdr[p++];
    const name = hdr.toString('utf8', p, p + n); p += n;
    const full = prefix ? `${prefix}/${name}` : name;
    if (hdr[p++] & 1) {
      const count = hdr.readInt32LE(p); p += 4;
      for (let i = 0; i < count; i++) entry(full);
    } else {
      const pos = hdr.readInt32LE(p), size = hdr.readInt32LE(p + 4); p += 12;
      if (wanted.includes(full)) {
        const b = Buffer.alloc(size);
        fs.readSync(fd, b, 0, size, headerSize + pos);
        out[full] = b.toString('utf8');
      }
    }
  };
  entry('');
  fs.closeSync(fd);
  for (const w of wanted) if (!(w in out)) throw new Error(`${w} not found in ${file}`);
  return out;
}

const langFile = `lang/export_${lang}.xml`;
const files = readPak(pakPath, ['data.cdb', langFile]);
const cdb = JSON.parse(files['data.cdb']);
const xml = files[langFile];
const sheet = name => cdb.sheets.find(s => s.name === name)?.lines || [];

// <sheet name="trait"> <Brave> <name>Brave</name> … </Brave> …
function localizedNames(sheetName) {
  const m = xml.match(new RegExp(`<sheet name="${sheetName}">([\\s\\S]*?)\\n    </sheet>`));
  const names = {};
  if (!m) return names;
  const re = /\n {8}<([A-Za-z0-9_]+)>\s*\n {12}<name>([^<]*)<\/name>/g;
  let r;
  while ((r = re.exec(m[1]))) names[r[1]] = r[2].trim();
  return names;
}
const decode = s => s.replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const namesOf = sheetName => {
  const loc = localizedNames(sheetName);
  return Object.fromEntries(sheet(sheetName).filter(l => loc[l.id]).map(l => [l.id, decode(loc[l.id])]));
};

const traitNames = namesOf('trait');
const classNames = namesOf('unitClass');
const skillNames = namesOf('skill');
const itemNames = namesOf('item');
// Some names embed other items: "<item>OilProcPoison1</item> Concentrate".
for (const [id, n] of Object.entries(itemNames))
  itemNames[id] = n.replace(/<item>([^<]+)<\/item>/g, (_, ref) => itemNames[ref] ?? ref).replace(/<[^>]+>/g, '').trim();
// Recipes have no name of their own; the game shows the crafted item's.
for (const l of sheet('item'))
  if (l.type === 'Recipe' && !itemNames[l.id] && itemNames[l.props?.refItem]) itemNames[l.id] = `Recipe: ${itemNames[l.props.refItem]}`;

const skillLines = new Map(sheet('skill').map(l => [l.id, l]));
const PASSIVE_MODES = new Set([2, 6]);   // Passive, WorldPassive
const classTrees = {};
const treeSkills = new Set();
for (const c of sheet('unitClass')) {
  const tree = (c.baseSkills || []).filter(s => s.skill && skillLines.has(s.skill)).map(s => [s.skill, s.minLevel ?? 0]);
  if (tree.length) classTrees[c.id] = tree;
  tree.forEach(([s]) => treeSkills.add(s));
}
// Faction passives: the passive skills enemy factions / creature packs get
// (unitPattern.passiveSkills). Hunt / variant patterns share their base
// faction's list.
const factionPassives = new Map();
for (const p of sheet('unitPattern')) {
  const ids = (p.passiveSkills || []).map(x => x.skill).filter(id => skillLines.has(id));
  if (!ids.length) continue;
  const base = p.id.replace(/(Hunt|Light|Belerion|RoyalKnights)$/, '') || p.id;
  if (!factionPassives.has(base)) factionPassives.set(base, new Set());
  ids.forEach(id => { factionPassives.get(base).add(id); treeSkills.add(id); });
}
const factionPassiveList = [...factionPassives].map(([k, ids]) => [k, [...ids]]).sort(([a], [b]) => a.localeCompare(b));

const skills = Object.fromEntries([...treeSkills].sort().map(id =>
  [id, [skillNames[id] || '', PASSIVE_MODES.has(skillLines.get(id).mode) ? 1 : 0]]));

const itemTypes = Object.fromEntries(sheet('item').filter(l => l.type && itemNames[l.id]).map(l => [l.id, l.type]));
// item id → rarity (1 Uncommon, 2 Rare, 3 Legendary); Common items are omitted.
const itemRarity = Object.fromEntries(sheet('item').filter(l => l.rarity > 0 && itemNames[l.id]).map(l => [l.id, l.rarity]));
const typeParents = Object.fromEntries(sheet('itemType').filter(l => l.parentType).map(l => [l.id, l.parentType]));

// Personal titles: counters on the unit path that grant a title. A unit's
// st.Unit.title holds the counter id.
const counterLoc = (() => {
  const m = xml.match(/<sheet name="counter">([\s\S]*?)\n    <\/sheet>/);
  const out = {};
  if (!m) return out;
  for (const r of m[1].matchAll(/\n {8}<([A-Za-z0-9_]+)>([\s\S]*?)\n {8}<\/\1>/g)) {
    const g = tag => (r[2].match(new RegExp(`<${tag.replace(".", "\\.")}>([^<]*)</`)) || [])[1];
    out[r[1]] = { name: g("name"), title: g("props.title"), titleWoman: g("props.titleWoman") };
  }
  return out;
})();
const titles = sheet("counter").filter(l => l.path === "UnitPath" && l.props?.title).map(l => ({
  id: l.id, title: decode(counterLoc[l.id]?.title || l.props.title), titleWoman: decode(counterLoc[l.id]?.titleWoman || counterLoc[l.id]?.title || l.props.title),
  earnedBy: decode(counterLoc[l.id]?.name || l.name || ""), required: l.props.titleRequired,
}));

// Weapon types each class can wield (item type names; Any / Weapon = any weapon).
const classWeapons = Object.fromEntries(sheet('unitClass').filter(c => c.weaponTypes?.length).map(c => [c.id, c.weaponTypes.map(w => w.wp)]));

const meta = { lang, source: path.basename(pakPath), traits: sheet('trait').length, classes: sheet('unitClass').length,
               skills: Object.keys(skills).length, items: Object.keys(itemNames).length };
const js = `// Generated by tools/extract-gamedata.mjs from the game's res.pak — do not edit.
// ${JSON.stringify(meta)}

// id → in-game name
export const TRAIT_NAMES = ${JSON.stringify(traitNames)};
export const CLASS_NAMES = ${JSON.stringify(classNames)};
export const ITEM_NAMES = ${JSON.stringify(itemNames)};
// Every trait id in the game, in data order.
export const ALL_TRAITS = ${JSON.stringify(sheet('trait').map(l => l.id))};
// Every unit class id in the game, in data order.
export const ALL_CLASSES = ${JSON.stringify(sheet('unitClass').map(l => l.id))};
// Skills that appear in any class tree: id → [name, passive (1) / active (0)].
export const SKILLS = ${JSON.stringify(skills)};
// class id → [[skill id, unlock level], …]
export const CLASS_TREES = ${JSON.stringify(classTrees)};
// class id → weapon types it can wield.
export const CLASS_WEAPONS = ${JSON.stringify(classWeapons)};
// Passive skills of enemy factions and creatures: [[pattern, [skill ids]], …].
export const FACTION_PASSIVES = ${JSON.stringify(factionPassiveList)};
// item id → item type, for named items only; item type → parent type.
export const ITEM_TYPES = ${JSON.stringify(itemTypes)};
export const ITEM_TYPE_PARENTS = ${JSON.stringify(typeParents)};
export const ITEM_RARITY = ${JSON.stringify(itemRarity)};
// Personal unit titles: [{ id (counter), title, titleWoman, earnedBy, required }].
export const TITLES = ${JSON.stringify(titles)};
`;
const outFile = path.resolve(import.meta.dirname, '../web/js/gamedata.js');
fs.writeFileSync(outFile, js);
console.log(`wrote ${path.relative(process.cwd(), outFile)} (${(js.length / 1024).toFixed(0)} KB)`, meta);
