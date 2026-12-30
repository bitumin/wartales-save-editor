// Game catalogs and enum tables. Enum layouts come from hlboot.dat (the
// game's bytecode); names and id lists from gamedata.js, which is generated
// from the game's data files by tools/extract-gamedata.mjs.

import {
  ALL_CLASSES, ALL_TRAITS, ANIMAL_CLASSES, ANIMAL_ARMOR_KIND, HORSE_TRAITS, MOUNT_CLASSES, ATTRIBUTE_DEFAULTS, CLASS_NAMES, CLASS_STATS, CLASS_WEAPONS, CLASS_TREES, ITEM_NAMES, ITEM_RARITY, ITEM_TYPES, ITEM_TYPE_PARENTS,
  SKILLS, TARGET_TRAITS, TRAIT_NAMES, UP_VALUE_LEVEL_REF, ITEM_GEAR, ITEM_BONUSES, TYPE_BASE_BONUS, TWO_HANDED_TYPES, ATTRIBUTE_INFO,
  GEAR_SKILLS, ITEM_EFFECTS, ITEM_SKILL_LEVEL, LOCKED_SKILL_GEAR, ITEM_CONSTS, TALENT_GROUPS, TALENT_REQUIRES, VALOUR,
} from './gamedata.js';
import { RED_QUALITY } from './limits.js';

// [internal item kind, label]. ActionPoint is shown in-game as Valour. The
// last group are DLC / late-game currencies, listed only when the save has them.
export const RESOURCES = [
  ['Gold', 'Gold'], ['Influence', 'Influence'], ['Happiness', 'Happiness'],
  ['ActionPoint', 'Valour'], ['Discovery', 'Discovery'], ['Knowledge', 'Knowledge'],
  ...['SeaLordsReputation', 'PitToken', 'E2Manpower', 'E2Materials', 'E2Supply']
    .map(id => [id, ITEM_NAMES[id] || id]),
];
export const RESOURCE_LABEL = Object.fromEntries(RESOURCES);

// Editable base stats: short key → attribute name in st.Unit.upgrades.
export const BASE_STATS = [
  ['str', 'Strength'], ['dex', 'Dexterity'], ['con', 'Constitution'],
  ['wil', 'Willpower'], ['mov', 'Movement'], ['crit', 'CritHitPercent'],
];
export const BASE_STAT_LABEL = Object.fromEntries(BASE_STATS);

// st.Unit.rank: enum<st.UnitRank> (index + 1 on disk) before 1.0.49836, the
// constructor's name as a string since.
// Knight came with Knights of Fardensa; saves that store the rank as an enum
// byte (before 1.0.49836) only know the first four.
export const UNIT_RANK_NAMES = ['null', 'None', 'Lieutenant', 'Captain', 'Knight'];
export const LEGACY_RANK_COUNT = 4;

// Attribute names accepted inside st.Unit.upgrades (parser sanity check).
export const KNOWN_ATTRS = new Set([
  'Strength','Dexterity','Constitution','Willpower','Movement',
  'CritHitPercent','CritHitDamageBonusPercent','MaxHealth','Armor',
  'Guard','VisionRange','Morale','Transport',
  'DamageBonusPercent','DamageReducePercent',
  'DamageBonusOppAttack','DamageBonusCrossbow',
  'DistanceBonus','PrecisionBonus',
]);

// hxbit.EnumFlags<st.UnitFlag>: bit index = enum constructor index.
export const UNIT_FLAG_BITS = {
  Dead: 0, Prisoner: 1, SkinSetArmor: 2, SkinSetColor: 3, FixedClass: 4,
  WasStocked: 5, LockName: 6, Accompany: 7, IsReserve: 8,
  ForsakenVillageTroop: 9, __Unused: 10, WasRenamed: 11, AllowInvertClass: 12,
  WasCaptured: 13, SportTeam: 14, UseSecondaryWeapon: 15, PlayerUnit: 16,
  HideHelmet: 17, HideBackpack: 18, Recruitable: 19, SpecialUnit: 20,
  AssignedToContextualTool: 21, CampReserve: 22, IsPatroller: 23,
  FromGuardCulprit: 24, HideArmor: 25,
};
export const UNIT_FLAG_NAMES = Object.keys(UNIT_FLAG_BITS)
  .sort((a, b) => UNIT_FLAG_BITS[a] - UNIT_FLAG_BITS[b]);
export const KNOWN_FLAGS_MASK = (1 << UNIT_FLAG_NAMES.length) - 1;   // every named bit
export const FLAG_PRISONER = 1 << UNIT_FLAG_BITS.Prisoner;

// st.Unit.personality values (the field was dropped in 1.0.49836).
export const PERSONALITY_VALUES = ['PersOptimist', 'PersPragmatic', 'PersCompassionate',
  'PersAggressive', 'PersDefault', 'PersAnimal', 'PersLycan'];

export const EQUIPMENT_SLOT_NAMES = [
  'weapon','secondaryWeapon','horseWeapon','left','armor','helmet',
  'trinket0','trinket1','trinket2','trinket3',
];

// ---------------------------------------------------------------------------
// Display names. The save stores internal ids, which often differ from what
// the game shows (Laborious is "Stocky", Collector is "Cautious", Cautious is
// "Reckless"), so the editor shows the in-game name and keeps the id visible.
// Ids without an in-game name are split into words: MoraleSkill → "Morale Skill".
export const humanize = id => id.replace(/_+/g, ' ')
  .replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
  .replace(/([a-z])(\d)/g, '$1 $2').trim();
const nameOr = (map, id) => map[id] || humanize(id);
export const traitName = id => nameOr(TRAIT_NAMES, id);
export const className = id => nameOr(CLASS_NAMES, id);
export const itemName = id => nameOr(ITEM_NAMES, id);
export const skillName = id => SKILLS[id]?.[0] || humanize(id);
export const isPassiveSkill = id => SKILLS[id]?.[1] === 1;
export const personalityName = id => TRAIT_NAMES[id] || humanize(id.replace(/^Pers/, ''));
const byName = nameFn => (a, b) => nameFn(a).localeCompare(nameFn(b));

// ---------------------------------------------------------------------------
// Traits offered in the add-trait picker: every trait in the game except
// Cold (it freezes all of the unit's relationships) and personalities (edited separately).
const TRAIT_EXCLUDED = new Set(['Cold']);
const PROFESSIONS = ['Alchemist', 'Bard', 'Blacksmith', 'Brewer', 'Cook', 'Fisherman', 'Miner',
  'Scholar', 'Thief', 'Tinkerer', 'Trapper', 'Woodcutter'];
const CREW_JOBS = ['CrewFisherman', 'Gunner', 'OarsmenChief', 'Pilot', 'Watchman'];
const STORY_TRAITS = ['ActivistSinger', 'AlazarLover', 'AnimalOwner', 'Apostat', 'BaneOfSeas', 'BardBorn',
  'Betrayed', 'BoarRaised', 'CareerChange', 'DeadDrunk', 'DeathDefying', 'DisciplinedTracker',
  'EdoranLover', 'EnemyBurned', 'EsmaDamnedSoul', 'EsmaSecond', 'FormerIncompetent', 'Freed',
  'FreeFromGunbald', 'FreeFromHeleth', 'GosenbergLover', 'GunbaldEnemy', 'GunbaldSoulmate',
  'HaragLover', 'HelethEnemy', 'HelethSoulmate', 'Horsy', 'Infected', 'LuckyBandit', 'LycanHater',
  'LycanLiker', 'MasterExterminator', 'Orthodoxe', 'PeopleHero', 'PeopleProtector', 'Pet',
  'PopularSinger', 'ReformedCharacter', 'Relationship', 'RogueApothecary', 'SisbertBereaved', 'SkelmarHate',
  'SonOfTrader', 'Trustworthy', 'WarBard', 'Werewolf', 'WolfKiller'];
const isTavernTrait = id => /^Tavern/.test(id) || id === 'Inkeeper';

// Levelled traits (the horses'): number of levels, 1 for a plain trait.
export const traitLevels = id => HORSE_TRAITS[id] || 1;
// A level as the game shows it (st.UnitTrait.getLevelName): ★ to ★★★ for
// levels 0–2, then the red star.
export const RED_TRAIT_LEVEL = 3;
export const traitLevelLabel = lv => (lv >= RED_TRAIT_LEVEL ? 'red ★' : '★'.repeat(Math.max(0, lv) + 1));
export const isHorseTrait = id => id in HORSE_TRAITS;

// Traits about another unit (couple, pet, owner, admirer…): the unit is the
// trait's `target`.
const TARGETED = new Set(TARGET_TRAITS);
export const traitHasTarget = id => TARGETED.has(id);
// The trait the target gets in return: the game always adds these in pairs.
export const TRAIT_COUNTERPART = { Relationship: 'Relationship', AnimalOwner: 'Pet', Pet: 'AnimalOwner', Twin: 'Twin' };
// Whether a unit of class `kind` makes sense as the target of a trait.
export function traitTargetFits(id, kind) {
  if (id === 'AnimalOwner') return isAnimalClass(kind);
  if (id === 'Pet' || id === 'Relationship') return !isAnimalClass(kind);
  if (id === 'Twin') return isMountClass(kind);
  return true;
}

export const PROFESSION_TRAITS = new Set(PROFESSIONS);
export const PROFESSION_LIST = [...PROFESSIONS].sort(byName(traitName));

export const TRAIT_OPTIONS = (() => {
  const all = ALL_TRAITS.filter(id => !TRAIT_EXCLUDED.has(id) && !id.startsWith('Pers'));
  const known = new Set(all);
  const pick = ids => ids.filter(id => known.has(id));
  const special = new Set([...PROFESSIONS, ...CREW_JOBS, ...STORY_TRAITS, ...Object.keys(HORSE_TRAITS)]);
  const groups = [
    ['Traits', all.filter(id => !special.has(id) && !isTavernTrait(id))],
    ['Professions', pick(PROFESSIONS)],
    ['Story & special', pick(STORY_TRAITS)],
    ['Ship crew', pick(CREW_JOBS)],
    ['Tavern staff (DLC)', all.filter(isTavernTrait)],
    ['Horse traits', pick(Object.keys(HORSE_TRAITS))],
  ];
  return groups.map(([g, ids]) => [g, ids.sort(byName(traitName))]).filter(([, ids]) => ids.length);
})();

// ---------------------------------------------------------------------------
// Item kinds offered when swapping an equipped item. Only items of the same
// family as the current one are offered, so the serialized item subclass
// (Weapon / Armor / Helmet / Item — each with its own field layout) never
// changes. Shields are Armor-subclass items in the left hand, so they and the
// Item-subclass accessories match on their exact type.
const typeChain = type => {
  const out = [];
  for (let t = type; t && !out.includes(t); t = ITEM_TYPE_PARENTS[t]) out.push(t);
  return out;
};
const FAMILY_ROOTS = ['Weapon', 'Helmet', 'Armor'];
function itemFamily(type) {
  const chain = typeChain(type);
  if (chain.includes('AnimalArmor')) return null;
  return FAMILY_ROOTS.find(r => chain.includes(r)) || null;
}
const EXACT_TYPE_SWAPS = new Set(['Shield', 'LeftHand', 'BeltAccessory', 'BackPackAccessory', 'AnimalAccessory', 'CollarAccessory', 'SaddleAccessory', 'Trinket']);
const NPC_ONLY = /Beast|Skill|Spe\d/;

const familyCache = new Map();
// Swap options for an equipped item. In weapon slots, `unit` limits the list
// to what that unit can wield (see weaponTypesFor).
export function itemOptionsFor(currentKind, slot = null, unit = null) {
  const type = ITEM_TYPES[currentKind];
  if (!type) return null;
  if (slot === 'armor' && unit && isAnimalClass(unit.kind)) return animalArmorGroups(unit.kind);
  const family = itemFamily(type);
  const key = family ? `f:${family}` : EXACT_TYPE_SWAPS.has(type) ? `t:${type}` : null;
  if (!key) return null;
  const allowed = family === 'Weapon' && unit ? weaponTypesFor(slot, unit) : null;
  if (allowed) return weaponGroups(allowed);
  if (!familyCache.has(key)) {
    const groups = new Map();
    for (const [id, t] of Object.entries(ITEM_TYPES)) {
      if (NPC_ONLY.test(id)) continue;
      if (family ? itemFamily(t) !== family : t !== type) continue;
      if (!groups.has(t)) groups.set(t, []);
      groups.get(t).push(id);
    }
    familyCache.set(key, [...groups].sort(([a], [b]) => a.localeCompare(b))
      .map(([t, ids]) => [t, ids.sort(byName(itemName))]));
  }
  return familyCache.get(key);
}


// Player-recruitable classes — every `kind` you can find on a companion you
// hire at the inn / recruit via events, grouped by weapon archetype. The
// FIRST entry of each group is the base (unspecialised) class, the rest its
// specialisations. Enemy-only catalog entries (Rioter, Legion, Inquisition,
// Bandit, Sailor, Viking, etc.) are intentionally excluded. Verified against
// in-game saves (companions observed at level 1, then through specialisation).
export const STARTER_CLASSES = [
  ['Sword (1H)',  ['Swordman', 'Fighter', 'Protector', 'Swordmaster', 'Duellist']],
  ['Bow',         ['Bowman', 'BeastMaster', 'Hunter', 'Skirmisher']],
  ['Dagger',      ['Rogue', 'Cutthroat', 'Strategist', 'Poisoner', 'Assassin']],
  ['Polearm',     ['Spearman', 'Harpooner', 'Herald', 'Pikeman', 'Halberdier']],
  ['Axe (2H)',    ['Axeman', 'Berserker', 'Executioner', 'Sentinel', 'Barbarian']],
  ['Mace',        ['Brute', 'Vanguard', 'Smasher', 'Destroyer', 'Brawler']],
  ['Fist',        ['Pugilist', 'Wrestler', 'Bruiser', 'Slayer', 'Bully']],
  ['Crossbow',    ['Arbalist', 'ArbalistSpe01', 'ArbalistSpe02', 'ArbalistSpe03', 'ArbalistSpe04']],
  ['Thaumaturge', ['Thaumaturge', 'ThaumaturgeSpe01', 'ThaumaturgeSpe02', 'ThaumaturgeSpe03', 'ThaumaturgeSpe04']],
  // Horses (1.0.49836+): the base horse and its three specialisations, each
  // with its own skills at levels 1 / 5 / 10 and its own barding weight.
  ['Horse',       ['WarHorse', 'WarHorseLight', 'WarHorseMedium', 'WarHorseHeavy']],
  ['Pony',        ['Pony']],
];

// Any class `kind` (spec or base) → the base `kind` of its weapon group (the
// first entry of its STARTER_CLASSES group). Reset-build uses this to mirror
// the in-game Brotherhood respec. Unknown kinds are absent.
export const BASE_CLASS = new Map(
  STARTER_CLASSES.flatMap(([, ids]) => ids.map(k => [k, ids[0]])));
export const RECRUITABLE_CLASSES = new Set(BASE_CLASS.keys());

// Class picker groups: recruitable classes by weapon, then every other class
// in the game (enemy / faction / story classes) sorted by name.
export const OTHER_CLASSES = ALL_CLASSES.filter(id => !RECRUITABLE_CLASSES.has(id)).sort(byName(className));
export const classTree = id => CLASS_TREES[id] || [];
export const ALL_TREE_SKILLS = Object.keys(SKILLS).sort(byName(skillName));

// A player unit's stat from its class alone, before level-up bonuses
// (st.Unit.upgrades), traits, skills and equipment — st.Unit.getBaseStat: the
// class value at level 1 grows geometrically to its upValue at
// UP_VALUE_LEVEL_REF, plus the class's apBonus. null for an unknown class.
export function classBaseStat(kind, attr, level) {
  const stats = CLASS_STATS[kind];
  if (!stats) return null;
  const [value = ATTRIBUTE_DEFAULTS[attr] ?? 0, up, apBonus = 0] = stats[attr] || [];
  let v = value;
  if (level > 1 && v > 0) v = Math.round(v * ((up ?? value) / v) ** ((level - 1) / (UP_VALUE_LEVEL_REF - 1)));
  return v + apBonus;
}

// ---------------------------------------------------------------------------
// Creating items. The serialized subclass follows the item type (observed
// across real saves): weapons → Weapon, body armour / shields / animal armour
// → Armor, helmets → Helmet, and the types below → plain Item. Tools,
// torches and other kinds whose layout carries extra state can't be created.
const PLAIN_ITEM_TYPES = new Set(['Alcohol', 'AnimalAccessory', 'CollarAccessory', 'SaddleAccessory', 'Antiquity', 'BackPackAccessory',
  'BeltAccessory', 'Codex', 'Component', 'Consumable', 'CookedFish', 'CookedMeal', 'CookedMeat',
  'Dessert', 'DriedMeat', 'Event', 'Fish', 'Flowers', 'Food', 'FreshwaterFish', 'Fruits', 'LeftHand',
  'Luxuries', 'Map', 'Meat', 'Miscellaneous', 'Oil', 'Plants', 'Recipe', 'Remedy', 'SmallAntiquity',
  'Specialty', 'TavernGround', 'TavernWall', 'TrackMap', 'TradeGoods', 'Trinket', 'Vegetables']);

export function itemSubclassFor(kind) {
  const type = ITEM_TYPES[kind];
  if (!type) return null;
  const chain = typeChain(type);
  if (chain.includes('Weapon')) return 'Weapon';
  if (chain.includes('Helmet')) return 'Helmet';
  if (chain.includes('Armor') || type === 'Shield') return 'Armor';
  return PLAIN_ITEM_TYPES.has(type) ? 'Item' : null;
}
export const isGear = kind => ['Weapon', 'Armor', 'Helmet'].includes(itemSubclassFor(kind));
export const itemRarity = kind => ITEM_RARITY[kind] || 0;
export const RARITY_NAMES = ['Common', 'Uncommon', 'Rare', 'Legendary'];
export const itemTypeName = kind => ITEM_TYPES[kind] || '';

// Whether the red star (quality 10) changes an item's stats: only some arena
// champions' armor has bonuses reserved for it. Everything else counts as
// having no stars, since the game applies no quality multiplier at 10.
export const gainsFromRedStar = kind => (ITEM_BONUSES[kind] || []).some(b => b[4] === RED_QUALITY);

// ---------------------------------------------------------------------------
// Gear stats as the game computes them (st.item.Quality: computeBonus,
// scaleValue, checkBonus, getRequiredLevel). A bonus grows geometrically from
// `value` at its start level to `upValue` at UP_VALUE_LEVEL_REF, then rarity
// and quality multiply it (each step adds at least +1, or +2 from Rare up).
// Attributes marked noScaling skip those multipliers; Guard instead gets
// +quality and +1 / +2 for Uncommon / Rare.
const C = ITEM_CONSTS;
function scaleItemValue(attr, v, rarity, quality, helmet) {
  let r = Math.floor(v);
  if (attr === 'Guard') {
    if (quality !== RED_QUALITY) r += quality;
    if (rarity === 1) r += 1; else if (rarity === 2) r += 2;
  }
  if (ATTRIBUTE_INFO[attr]?.[2]) return r;
  const rarityMul = [null, C.ItemRarityBonusU, C.ItemRarityBonusR, C.ItemRarityBonusL][rarity];
  const withRarity = rarityMul ? Math.max(Math.round(v * rarityMul), r + (rarity === 1 ? 1 : 2)) : r;
  const qualityMul = [null, C.ItemQualityBonus1, C.ItemQualityBonus2, C.ItemQualityBonus3][quality];
  if (!qualityMul) return withRarity;                  // no stars, or the red one
  const h = helmet ? C.ItemQualityBonusHelmet : 0;
  return Math.max(Math.round(withRarity * (qualityMul + h)), withRarity + quality);
}

// Stats of a gear item at a level and quality, or null if it isn't gear.
export function itemStats(kind, level = 1, quality = 0) {
  const gear = ITEM_GEAR[kind];
  if (!gear) return null;
  const [req, fixed, skill, passive, weight] = gear;
  const type = ITEM_TYPES[kind], chain = typeChain(type), rarity = itemRarity(kind);
  const helmet = chain.includes('Helmet');
  // The item's own bonuses win over its type's template; within each list
  // the last entry for an attribute wins.
  const seen = new Set(), bonuses = [];
  for (const list of [ITEM_BONUSES[kind] || [], TYPE_BASE_BONUS[type] || []]) {
    const part = [];
    for (let i = list.length - 1; i >= 0; i--) {
      const [attr, value, up, from, minQuality, pct] = list[i];
      if ((minQuality != null && quality < minQuality) || (from != null && level < from) || seen.has(attr)) continue;
      seen.add(attr);
      const start = from ?? 1;
      const v = up == null || !value ? value
        : Math.round(value * (up / value) ** ((level - start) / (UP_VALUE_LEVEL_REF - start)));
      const [name = attr, isPercent] = ATTRIBUTE_INFO[attr] || [];
      part.unshift({ attr, name, value: scaleItemValue(attr, v, rarity, quality, helmet), percent: !!(pct || isPercent) });
    }
    bonuses.push(...part);
  }
  return {
    level, madeAtLevel: fixed || null, rarity, bonuses, weight,
    requiredLevel: req || (level <= 2 ? 0 : Math.min(level - 1, C.MaxLevelLock)),
    skills: [skill, passive].flatMap(id => GEAR_SKILLS[id] || []), effects: ITEM_EFFECTS[kind] || [],
    skillFromLevel: LOCKED_SKILL_GEAR.includes(kind) ? ITEM_SKILL_LEVEL : 0,
    twoHanded: chain.some(t => TWO_HANDED_TYPES.includes(t)),
  };
}

// The level the game creates an item at (crafted tiers: 3, 6, 9, 12, 15), or 0.
export const itemFixedLevel = kind => ITEM_GEAR[kind]?.[1] || 0;

// "Skill: name" and what it does, for the skills a piece of gear grants.
const skillLines = (skills, from) => skills.flatMap(([name, text, passive]) => {
  const head = `${passive ? 'Passive' : 'Skill'}${from ? ` (from item level ${from})` : ''}: `;
  return name ? [head + name, ...text.split('\n').filter(Boolean).map(t => `  ${t}`)] : text ? [head + text] : [];
});

// Tooltip text for a gear item: one line per fact. null if it isn't gear.
export function itemTooltip(kind, level = 1, quality = 0) {
  const st = itemStats(kind, level, quality);
  if (!st) return null;
  const head = [ITEM_TYPES[kind].replace(/([a-z])([A-Z0-9])/g, '$1 $2'), RARITY_NAMES[st.rarity], st.twoHanded ? 'two-handed' : null];
  return [
    itemName(kind),
    head.filter(Boolean).join(' · '),
    `At level ${st.level}${quality === RED_QUALITY ? ', red star' : quality ? `, quality ${quality}` : ''}${st.madeAtLevel && st.madeAtLevel !== st.level ? ` (made at level ${st.madeAtLevel})` : ''}:`,
    ...st.bonuses.map(b => `  ${b.value >= 0 ? '+' : ''}${b.value}${b.percent ? '%' : ''} ${b.name}`),
    st.requiredLevel ? `Requires unit level ${st.requiredLevel}` : 'No level requirement',
    st.weight ? `Weight ${st.weight}` : null,
    ...skillLines(st.skills, st.skillFromLevel),
    ...st.effects.map(t => `Effect: ${t}`),
  ].filter(Boolean);
}

// ---------------------------------------------------------------------------
// Troop talents (Progress.learntMeta) and maximum Valour.
export { TALENT_GROUPS };
export const talentRequires = id => TALENT_REQUIRES[id] || [];
// st.player.GlobalInventory.getMaxActionPoints, from what the save holds:
// base + talents + Natural Born Leader units. Tents, meals and troop morale
// add more in-game.
export function maxValour(talents, leaders) {
  const fromTalents = talents.reduce((t, id) => t + (VALOUR.talents[id] || 0), 0);
  return { base: VALOUR.base, fromTalents, fromLeaders: leaders * VALOUR.leader, total: VALOUR.base + fromTalents + leaders * VALOUR.leader };
}

// Item types each equipment slot accepts, for equipping into an empty slot.
const SLOT_TYPES = {
  weapon: t => typeChain(t).includes('Weapon'),
  secondaryWeapon: t => typeChain(t).includes('Weapon'),
  horseWeapon: t => typeChain(t).includes('Weapon'),
  left: t => typeChain(t).includes('LeftHand'),
  armor: t => itemFamily(t) === 'Armor',
  helmet: t => itemFamily(t) === 'Helmet',
  trinket0: t => t === 'BackPackAccessory' || t === 'CollarAccessory',
  trinket1: t => t === 'BeltAccessory' || t === 'CollarAccessory',
  trinket2: t => t === 'CollarAccessory',
  trinket3: t => t === 'CollarAccessory',
};
const ACCESSORY_SLOTS = ['trinket0', 'trinket1', 'trinket2', 'trinket3'];
const ANIMALS = new Set(ANIMAL_CLASSES);
export const isAnimalClass = kind => ANIMALS.has(kind);
const MOUNTS = new Set(MOUNT_CLASSES);
// Horses a horseman can ride (the game's WarHorse category).
export const isMountClass = kind => MOUNTS.has(kind);
// Armor an animal's armor slot takes (unitClass.props.armorKind): barding of
// any weight for the base horse, of its own weight for a specialised one,
// pony armor for the pony. null = the animal wears none.
export const animalArmorKind = kind => ANIMAL_ARMOR_KIND[kind] || null;
const animalArmorCache = new Map();
function animalArmorGroups(kind) {
  const want = animalArmorKind(kind);
  if (!want) return null;
  if (!animalArmorCache.has(want)) animalArmorCache.set(want, groupedItems((id, t) => typeChain(t).includes(want)));
  return animalArmorCache.get(want);
}
// Accessory types a unit's slot takes, as st.unit.UnitClassData.getEquipSlots
// lays them out. Animals wear collars in trinket0, trinket2 and trinket3 (the
// last two open in-game with the Traveler / Ferocious Beast / Battle Beast
// skills) and have no belt; people carry a backpack and a belt (a lycanthrope's
// belt slot also takes collars) and have no other accessory slot.
export function accessoryTypesFor(slot, unit) {
  if (isAnimalClass(unit.kind)) return slot === 'trinket1' ? null : ['CollarAccessory'];
  if (slot === 'trinket0') return ['BackPackAccessory'];
  if (slot === 'trinket1') return unit.werewolf ? ['BeltAccessory', 'CollarAccessory'] : ['BeltAccessory'];
  return null;
}
export const slotAcceptsNewItems = slot => slot in SLOT_TYPES;

function groupedItems(filter) {
  const groups = new Map();
  for (const [id, t] of Object.entries(ITEM_TYPES)) {
    if (NPC_ONLY.test(id) || !filter(id, t) || !itemSubclassFor(id)) continue;
    if (!groups.has(t)) groups.set(t, []);
    groups.get(t).push(id);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([t, ids]) => [t, ids.sort(byName(itemName))]);
}
// Weapon types a unit can put in a weapon slot: its class's weapons for the
// main slot; for the second slot only the type of a learnt "Second Weapon"
// skill (WeaponSwapSword → swords); for the mounted slot the weapons of the
// unit's horseman class (lances). null = slot can't take a weapon.
const SWAP_TYPES = { Sword: 'Sword', Mace: 'Mace', Axe: 'Axe', Dagger: 'Dagger', Bow: 'Bow', Polearm: 'Polearm',
  Fist: 'FistWeapon', Crossbow: 'Crossbow', Censer: 'Censer' };
export function weaponTypesFor(slot, unit) {
  if (isAnimalClass(unit.kind)) return CLASS_WEAPONS[unit.kind] || null;      // animals hold nothing
  if (slot === 'weapon') return CLASS_WEAPONS[unit.kind] || ['Weapon'];
  if (slot === 'secondaryWeapon') {
    const t = (unit.learntSkills || []).map(s => /^WeaponSwap/.test(s) ? SWAP_TYPES[s.slice(10)] : null).filter(Boolean);
    return t.length ? t : null;
  }
  if (slot === 'horseWeapon') return (unit.horseman && CLASS_WEAPONS[unit.horseman.kind]) || null;
  return null;
}
// What the off-hand slot takes, as st.unit.UnitClassData.getEquipSlots and
// allowShield decide: nothing while a two-handed weapon is held in either
// weapon slot (it fills both hands); otherwise left-hand items, plus shields
// for classes that wield swords, maces or axes. `unit.weapons` (kinds in the
// two weapon slots) overrides what the unit has equipped — the editor passes
// the pending picks.
const SHIELD_CLASS_WEAPONS = ['Shield', 'Sword', 'Mace', 'Axe'];
export const isTwoHanded = kind => TWO_HANDED_TYPES.includes(ITEM_TYPES[kind]);
export function leftTypesFor(unit) {
  if (isAnimalClass(unit.kind)) return null;
  const held = unit.weapons
    || (unit.slots || []).filter(s => (s.slot === 'weapon' || s.slot === 'secondaryWeapon') && s.item_kind).map(s => s.item_kind);
  if (held.some(isTwoHanded)) return null;
  const shield = (CLASS_WEAPONS[unit.kind] || []).some(w => SHIELD_CLASS_WEAPONS.includes(w));
  return shield ? ['Shield', 'LeftHand'] : ['LeftHand'];
}
const weaponCache = new Map();
function weaponGroups(allowed) {
  const key = allowed.join('|');
  if (!weaponCache.has(key)) weaponCache.set(key, groupedItems((id, t) =>
    typeChain(t).includes('Weapon') && allowed.some(w => w === 'Any' || w === 'Weapon' || typeChain(t).includes(w))));
  return weaponCache.get(key);
}

const slotCache = new Map();
export function itemsForSlot(slot, unit = null) {
  if (!SLOT_TYPES[slot]) return null;
  if (unit && isAnimalClass(unit.kind) && (slot === 'armor' || slot === 'helmet')) return slot === 'armor' ? animalArmorGroups(unit.kind) : null;
  if ((slot === 'weapon' || slot === 'secondaryWeapon' || slot === 'horseWeapon') && unit) {
    const allowed = weaponTypesFor(slot, unit);
    return allowed ? weaponGroups(allowed) : null;
  }
  if (slot === 'left' && unit) {
    const allowed = leftTypesFor(unit);
    if (!allowed) return null;
    const key = `left:${allowed.join('|')}`;
    // a shield is a left-hand item too; without shields only plain left-hand items remain
    if (!slotCache.has(key)) slotCache.set(key, groupedItems((id, t) => SLOT_TYPES.left(t) && (allowed.includes('Shield') || t !== 'Shield')));
    return slotCache.get(key);
  }
  if (ACCESSORY_SLOTS.includes(slot) && unit) {
    const allowed = accessoryTypesFor(slot, unit);
    if (!allowed) return null;
    const key = `acc:${allowed.join('|')}`;
    if (!slotCache.has(key)) slotCache.set(key, groupedItems((id, t) => allowed.includes(t)));
    return slotCache.get(key);
  }
  if (!slotCache.has(slot)) slotCache.set(slot, groupedItems((id, t) => SLOT_TYPES[slot](t)));
  return slotCache.get(slot);
}
let addableCache = null;
export const addableItems = () => (addableCache ??= groupedItems(() => true));

// Inventory filter categories.
export const ITEM_CATEGORIES = ['Gear', 'Accessories', 'Materials', 'Food & drink', 'Other'];
export function itemCategory(kind) {
  const type = ITEM_TYPES[kind];
  if (!type) return 'Other';
  const chain = typeChain(type);
  if (['Weapon', 'Armor', 'Helmet', 'LeftHand'].some(t => chain.includes(t))) return 'Gear';
  if (chain.includes('Accessory') || type === 'Trinket') return 'Accessories';
  if (chain.includes('Food')) return 'Food & drink';
  if (['Component', 'Miscellaneous', 'Antiquity'].some(t => chain.includes(t))) return 'Materials';
  return 'Other';
}

// Personal titles ("the Pigs Bane"): the unit's title field holds the id of
// the counter that grants it.
export { TITLES, HORSEMAN_TREE, WEREWOLF_INJECTIONS, UPGRADABLE_SKILLS } from './gamedata.js';
import { TITLES as _TITLES } from './gamedata.js';
export const titleText = (id, woman = false) => {
  const t = _TITLES.find(x => x.id === id);
  return t ? (woman ? t.titleWoman : t.title) : id ? humanize(id) : '';
};

// Passive skills of enemy factions and creature packs, by faction, for the
// "learn a skill" picker: [[label, [skill ids]], …].
import { FACTION_PASSIVES as _FACTION_PASSIVES } from './gamedata.js';
export const FACTION_PASSIVE_GROUPS = _FACTION_PASSIVES.map(([faction, ids]) => [`Faction passives · ${humanize(faction)}`, ids]);
