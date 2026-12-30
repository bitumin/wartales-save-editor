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

// Class stat curves (unitClass.stats): class id → { attribute: [level-1 value,
// value at UpValueLevelRef, apBonus] }, trailing defaults dropped. Attributes a
// class doesn't list use attribute.defaultValue (ATTRIBUTE_DEFAULTS).
const classStats = Object.fromEntries(sheet('unitClass').filter(c => c.stats?.length).map(c => [c.id,
  Object.fromEntries(c.stats.map(st => {
    const v = [st.value ?? 0, st.upValue ?? null, st.apBonus ?? 0];
    if (!v[2]) v.pop();
    if (v.length === 2 && v[1] == null) v.pop();
    return [st.attribute, v];
  }))]));
const attributeDefaults = Object.fromEntries(sheet('attribute').map(a => [a.id, a.defaultValue ?? 0]));
const constValue = id => sheet('constant').find(l => l.id === id)?.value;
const upValueLevelRef = constValue('UpValueLevelRef');
if (typeof upValueLevelRef !== 'number') throw new Error('constant UpValueLevelRef not found');

// Gear stats, for the item tooltips. An item's stat bonuses are its own
// baseBonus plus its type's template (itemType.props.baseBonusDefault); see
// itemStats in catalog.js for how the game scales them.
const typeChainOf = t => { const c = []; for (let x = t; x && !c.includes(x); x = typeParents[x]) c.push(x); return c; };
const isGearType = t => typeChainOf(t).includes('Gear') || t === 'Shield';
const packBonus = b => [b.attribute, b.value ?? 0, b.upValue ?? null, b.level ?? null, b.quality ?? null, b.isPercentage ? 1 : 0];
const itemLines = new Map(sheet('item').map(l => [l.id, l]));
const gearItems = sheet('item').filter(l => l.type && itemNames[l.id] && isGearType(l.type));
// item id → [required level, fixed level, skill id, passive skill id, weight]
const itemGear = Object.fromEntries(gearItems.map(l =>
  [l.id, [l.props?.requireLevel ?? 0, l.props?.fixedLevel ?? 0, l.props?.skill ?? '', l.props?.passiveSkill ?? '', l.weight ?? 0]]));
const itemBonuses = Object.fromEntries(gearItems.filter(l => l.baseBonus?.length).map(l => [l.id, l.baseBonus.map(packBonus)]));
const typeBaseBonus = Object.fromEntries(sheet('itemType').filter(t => t.props?.baseBonusDefault)
  .map(t => [t.id, (itemLines.get(t.props.baseBonusDefault)?.baseBonus || []).map(packBonus)]));
const twoHandedTypes = sheet('itemType').filter(t => (t.props?.flags ?? 0) & 2).map(t => t.id);   // flags: Unique, TwoHands, Bundle
const attrNames = namesOf('attribute');
const attributeInfo = Object.fromEntries(sheet('attribute').map(a => [a.id, [attrNames[a.id] || a.id, a.isPercent ? 1 : 0, a.noScaling ? 1 : 0]]));
const gearSkills = new Set(Object.values(itemGear).flatMap(([, , sk, ps]) => [sk, ps]).filter(Boolean));

// What gear skills do, in the game's own words, with the placeholders filled
// in as ui.comp.SkillTip.formatSkillDesc does when no unit is at hand: damage
// is a share of an attribute (minDmg–maxDmg × 10 %).
const blockText = (sheetName, id, tag) => {
  const block = (sheetBlocks[sheetName] ??= new Map([...(xml.match(new RegExp(`<sheet name="${sheetName}">([\\s\\S]*?)\\n    </sheet>`))?.[1] || '')
    .matchAll(/\n {8}<([A-Za-z0-9_]+)>([\s\S]*?)\n {8}<\/\1>/g)].map(m => [m[1], m[2]]))).get(id);
  return block?.match(new RegExp(`\\n {12}<${tag}>([\\s\\S]*?)</${tag}>`))?.[1].trim() || '';
};
const sheetBlocks = {};
const termName = id => attrNames[id] || blockText('icon', id, 'text') || blockText('status', id, 'name') || skillNames[id] || itemNames[id]
  || id.replace(/([a-z])([A-Z])/g, '$1 $2');
const DMG_ATTRIBUTES = [attrNames.Strength, attrNames.Dexterity, `${attrNames.Strength} or ${attrNames.Dexterity}`,
  `${attrNames.Strength} and ${attrNames.Constitution}`, `${attrNames.Strength}, ${attrNames.Dexterity} and ${attrNames.Constitution}`];
const unresolved = new Set();
function plainText(text, id) {
  return decode(text.replace(/<br\/>/g, '\n')).replace(/<br\/>/g, '\n')
    .replace(/<\/?(good|bad)>/g, '')
    .replace(/<apt?>(\d+)<\/apt?>/g, (_, n) => `${n} Valour`)
    .replace(/<happy>(\d+)<\/happy>(?! Happiness)/g, (_, n) => `${n} Happiness`)
    .replace(/<(skill|item|trait)>([^<]+)<\/\1>/g, (_, s, ref) => ({ skill: skillNames, item: itemNames, trait: traitNames }[s][ref] || ref))
    .replace(/<\/?[a-z]+>/g, '')
    .replace(/\[([A-Za-z0-9_]+)\]/g, (_, t) => termName(t))
    .replace(/::([^:\s]+)::/g, (_, v) => { unresolved.add(`${id}: ${v}`); return '?'; })
    .replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{2,}/g, '\n').trim();
}
function skillText(id) {
  const l = skillLines.get(id), p = l?.props || {};
  const own = s => blockText('skill', s, 'props.playerDesc') || blockText('skill', s, 'desc');
  let text = own(id) || own(p.copyDesc);
  const put = (token, v) => { if (v != null) text = text.replaceAll(token, v); };
  for (const [k, v] of Object.entries(p.vars || {})) { put(`::${k}::`, v); put(`::percent_${k}::`, `${v}%`); }
  for (const b of p.bonuses || []) { put(`::${b.bonus}::`, b.value); put(`::us_${b.bonus}::`, Math.abs(b.value)); put(`::percent_${b.bonus}::`, `${b.value}%`); }
  const scaled = p.scaledValue != null ? `${p.scaledValue * 10}% ${DMG_ATTRIBUTES[p.scaledValueAttribute ?? p.dmgAttribute ?? 0]}` : p.value;
  put('::value::', scaled);
  put('::percent_value::', p.value == null ? null : `${p.value}%`);
  put('[DIST]', l?.range?.baseDistance);
  put('[RADIUS]', l?.range?.radius);
  (p.attributes || []).forEach((a, i) => { put(`[ATTR_${i}]`, a.value); if (!i) put('[ATTR]', a.value); });
  const [min, max] = [l?.minDmg, l?.maxDmg ?? l?.minDmg].map(d => Math.round(d * 10));
  put('[DMG]', min > 0 ? `${min === max ? min : `${min}–${max}`}% ${DMG_ATTRIBUTES[p.dmgAttribute ?? 0]} damage` : 'damage');
  return plainText(text, id);
}
// A switch skill stands for others: the first is the player's, or, without a
// player check in its script, the unit's condition picks one.
const switchedSkills = id => {
  const l = skillLines.get(id), list = (l?.props?.switchData?.switchSkills || []).map(s => s.skill);
  return list.length ? (/isPlayer/.test(l.script || '') ? list.slice(0, 1) : list) : [id];
};
// skill id → [[name, what it does, passive], …]
const gearSkillInfo = Object.fromEntries([...gearSkills].sort().map(id =>
  [id, switchedSkills(id).map(s => [plainText(skillNames[s] || '', s), skillText(s), PASSIVE_MODES.has(skillLines.get(s)?.mode) ? 1 : 0])]));
const itemSkillLevel = constValue('ItemSkillRequireLevel');
if (typeof itemSkillLevel !== 'number') throw new Error('constant ItemSkillRequireLevel not found');
const bonusProps = new Map(sheet('bonus').map(l => [l.id, l.props]));
// Effects written on the item itself (item.props.bonuses): item id → [text, …].
const itemEffects = Object.fromEntries(gearItems.filter(l => l.props?.bonuses?.length).map(l => [l.id, l.props.bonuses.map(b => {
  const p = bonusProps.get(b.bonus) || {}, v = b.value ?? p.fixedValue;
  let text = blockText('bonus', b.bonus, 'desc');
  if (v != null) text = text.replaceAll('::value::', v).replaceAll('::us_value::', Math.abs(v)).replaceAll('::percent_value::', `${v}%`);
  (p.items || []).forEach((x, i) => { text = text.replaceAll(`[COUNT(${i})]`, x.count).replaceAll(`[ITEM(${i})]`, itemNames[x.item] || x.item); });
  return plainText(text, `${l.id}/${b.bonus}`);
}).filter(Boolean)]).filter(([, t]) => t.length));
if (unresolved.size) console.warn('placeholders without a value:', [...unresolved].join(', '));
const itemConsts = Object.fromEntries(['ItemRarityBonusU', 'ItemRarityBonusR', 'ItemRarityBonusL', 'ItemQualityBonus1',
  'ItemQualityBonus2', 'ItemQualityBonus3', 'ItemQualityBonusHelmet', 'MaxLevelLock'].map(id => {
  const v = constValue(id);
  if (typeof v !== 'number') throw new Error(`constant ${id} not found`);
  return [id, v];
}));

// Troop talents (st.player.Progress.learntMeta): the Command items learnt in
// the Compendium (with Knowledge) or in a path's tree (with that path's
// points). Grouped like the game's craft rows: [[label, [id, …]], …].
const TALENT_GROUPS = { KnowledgeBase: 'Compendium · basic', KnowledgeAdvanced: 'Compendium · advanced',
  KnowledgeExpert: 'Compendium · expert', KnowledgeRegion: 'Compendium · regional', BoatCommands: 'Boat commands' };
const talentCrafts = sheet('craft').filter(r => itemLines.get(r.item)?.type === 'Command' && itemNames[r.item]);
const talentGroups = new Map();
const talentRequires = {};
for (const r of talentCrafts) {
  const pathName = r.props?.path && (itemNames[`${r.props.path}Knowledge`] || r.props.path).replace(/^Knowledge: */, '').trim();
  const label = pathName ? `Path · ${pathName}` : TALENT_GROUPS[r.group] || 'Other talents';
  if (!talentGroups.has(label)) talentGroups.set(label, []);
  if (!talentGroups.get(label).includes(r.item)) talentGroups.get(label).push(r.item);
  const req = (r.props?.require || []).map(x => x.item).filter(Boolean);
  if (req.length) talentRequires[r.item] = req;
}
const talentGroupList = [...talentGroups];
// Talents that raise the troop's maximum Valour (bonus ActionPoint): id → amount.
const talentValour = Object.fromEntries(talentCrafts.map(r => [r.item,
  (itemLines.get(r.item).props?.bonuses || []).filter(b => b.bonus === 'ActionPoint' && b.quality == null).reduce((t, b) => t + (b.value ?? 0), 0)])
  .filter(([, v]) => v));
const leaderValour = sheet('trait').find(t => t.id === 'LeaderSoul')?.props?.value;
const actionPointBaseMax = constValue('ActionPointBaseMax');
if (typeof leaderValour !== 'number' || typeof actionPointBaseMax !== 'number') throw new Error('Valour constants not found');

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
// Traits that name another unit in their description (st.UnitTrait.target).
export const TARGET_TRAITS = ${JSON.stringify(sheet('trait').filter(l => /::target::/.test(l.desc || '')).map(l => l.id))};
// Every unit class id in the game, in data order.
export const ALL_CLASSES = ${JSON.stringify(sheet('unitClass').map(l => l.id))};
// Skills that appear in any class tree: id → [name, passive (1) / active (0)].
export const SKILLS = ${JSON.stringify(skills)};
// Skills with a second level (skill.levels): the ones a unit can upgrade.
export const UPGRADABLE_SKILLS = ${JSON.stringify(sheet('skill').filter(l => l.levels?.length).map(l => l.id))};
// class id → [[skill id, unlock level], …]
export const CLASS_TREES = ${JSON.stringify(classTrees)};
// class id → weapon types it can wield.
export const CLASS_WEAPONS = ${JSON.stringify(classWeapons)};
// The horseman skill tree: every class skill unlocked through a HorsemanSkilltree
// goal, by row (minLevel). [row, [[skill, upgradable, path], …]]; a skill is
// upgradable when it has a second-level goal. The path is the specialisation
// class of its tree column (HorsemanSkilltree<row><column>: the class whose
// own skill opens that column), null for the final skill.
export const HORSEMAN_TREE = ${JSON.stringify((() => {
  const rows = new Map(), found = [], pathOfColumn = {};
  for (const c of sheet('unitClass')) for (const s of c.baseSkills || []) {
    const goal = (s.goals || []).map(g => /^HorsemanSkilltree(\d)(\d)?$/.exec(g.goal)).find(Boolean);
    if (!goal) continue;
    if (goal[1] === '1') pathOfColumn[goal[2]] = c.id;
    found.push({ s, column: goal[2] });
  }
  for (const { s, column } of found.sort((a, b) => (a.column || '9').localeCompare(b.column || '9'))) {
    if (!rows.has(s.minLevel)) rows.set(s.minLevel, []);
    rows.get(s.minLevel).push([s.skill, s.goals.some(g => g.lvl === 2), pathOfColumn[column] || null]);
  }
  return [...rows].sort(([a], [b]) => a - b);
})())};
// Lycanthrope injections: statuses of type WerewolfInjection (3), one at a
// time per unit, each granting the skill it is named after. [status, name]
export const WEREWOLF_INJECTIONS = ${JSON.stringify(sheet('status').filter(l => l.type === 3)
  .map(l => [l.id, namesOf('status')[l.id] || skillNames[l.props?.skills?.[0]?.skill] || l.id]))};
// Classes the game treats as animals (unitClass.props.isAnimal): they use the collar slots.
export const ANIMAL_CLASSES = ${JSON.stringify(sheet('unitClass').filter(l => l.props?.isAnimal).map(l => l.id))};
// Classes a horseman can ride (st.unit.UnitClassDataHorseman.setMount: the WarHorse category).
export const MOUNT_CLASSES = ${JSON.stringify(sheet('unitClass').filter(l => l.id === 'WarHorse' || l.props?.parentCategory === 'WarHorse').map(l => l.id))};
// class id → the armor type its armor slot takes (unitClass.props.armorKind), for animals.
export const ANIMAL_ARMOR_KIND = ${JSON.stringify(Object.fromEntries(sheet('unitClass').filter(l => l.props?.isAnimal && l.props.armorKind).map(l => [l.id, l.props.armorKind])))};
// Traits only horses get (trait.gen HorseOnly); foals inherit them. id → number of levels (1 = no levels).
export const HORSE_TRAITS = ${JSON.stringify(Object.fromEntries(sheet('trait').filter(l => l.gen & 128).map(l => [l.id, l.props?.levels?.length || 1])))};
// class id → { attribute: [value at level 1, value at UP_VALUE_LEVEL_REF?, apBonus?] }.
export const CLASS_STATS = ${JSON.stringify(classStats)};
// attribute id → default value, for attributes a class doesn't list.
export const ATTRIBUTE_DEFAULTS = ${JSON.stringify(attributeDefaults)};
// Level at which a class stat reaches its upValue (constant UpValueLevelRef).
export const UP_VALUE_LEVEL_REF = ${upValueLevelRef};
// Passive skills of enemy factions and creatures: [[pattern, [skill ids]], …].
export const FACTION_PASSIVES = ${JSON.stringify(factionPassiveList)};
// item id → item type, for named items only; item type → parent type.
export const ITEM_TYPES = ${JSON.stringify(itemTypes)};
export const ITEM_TYPE_PARENTS = ${JSON.stringify(typeParents)};
export const ITEM_RARITY = ${JSON.stringify(itemRarity)};
// Gear: item id → [required level (0 = from item level), fixed level, skill, passive skill, weight].
export const ITEM_GEAR = ${JSON.stringify(itemGear)};
// Stat bonuses: [[attribute, value, upValue, from level, from quality, percentage], …],
// per item and per item type (the type's default template).
export const ITEM_BONUSES = ${JSON.stringify(itemBonuses)};
export const TYPE_BASE_BONUS = ${JSON.stringify(typeBaseBonus)};
export const TWO_HANDED_TYPES = ${JSON.stringify(twoHandedTypes)};
// attribute id → [name, shown as %, not scaled by rarity / quality].
export const ATTRIBUTE_INFO = ${JSON.stringify(attributeInfo)};
// Skills gear grants: id → [[name ('' = unnamed), what it does, passive (1) / active (0)], …]; several when
// the unit's condition decides which one is used.
export const GEAR_SKILLS = ${JSON.stringify(gearSkillInfo)};
// Gear whose skill only unlocks from an item level (st.Item.isSkillUnlocked).
export const LOCKED_SKILL_GEAR = ${JSON.stringify(gearItems.filter(l => l.props?.skillRequireLevel && (l.props.skill || l.props.passiveSkill)).map(l => l.id))};
export const ITEM_SKILL_LEVEL = ${JSON.stringify(itemSkillLevel)};
// Other effects of gear: item id → [text, …].
export const ITEM_EFFECTS = ${JSON.stringify(itemEffects)};
// Rarity / quality multipliers and the item level cap used for required levels.
export const ITEM_CONSTS = ${JSON.stringify(itemConsts)};
// Troop talents by group: [[label, [id, …]], …]; id → prerequisite talents.
export const TALENT_GROUPS = ${JSON.stringify(talentGroupList)};
export const TALENT_REQUIRES = ${JSON.stringify(talentRequires)};
// Maximum Valour: base, + per talent, + per unit with Natural Born Leader.
export const VALOUR = ${JSON.stringify({ base: actionPointBaseMax, talents: talentValour, leader: leaderValour })};
// Personal unit titles: [{ id (counter), title, titleWoman, earnedBy, required }].
export const TITLES = ${JSON.stringify(titles)};
`;
const outFile = path.resolve(import.meta.dirname, '../web/js/gamedata.js');
fs.writeFileSync(outFile, js);
console.log(`wrote ${path.relative(process.cwd(), outFile)} (${(js.length / 1024).toFixed(0)} KB)`, meta);
