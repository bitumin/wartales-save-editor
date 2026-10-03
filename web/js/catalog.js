// Game catalogs and enum tables. Names come from hlboot.dat (the game's
// bytecode) and from values observed in real saves.

// [internal item kind, label]. ActionPoint is shown in-game as Valour.
export const RESOURCES = [
  ['Gold', 'Gold'], ['Influence', 'Influence'], ['Happiness', 'Happiness'],
  ['ActionPoint', 'Valour'], ['Discovery', 'Discovery'], ['Knowledge', 'Knowledge'],
];
export const RESOURCE_LABEL = Object.fromEntries(RESOURCES);

// Editable base stats: short key → attribute name in st.Unit.upgrades.
export const BASE_STATS = [
  ['str', 'Strength'], ['dex', 'Dexterity'], ['con', 'Constitution'],
  ['wil', 'Willpower'], ['mov', 'Movement'], ['crit', 'CritHitPercent'],
];
export const BASE_STAT_LABEL = Object.fromEntries(BASE_STATS);

// enum<st.UnitRank>
export const UNIT_RANK_NAMES = ['null', 'None', 'Lieutenant', 'Captain'];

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
};
export const UNIT_FLAG_NAMES = Object.keys(UNIT_FLAG_BITS)
  .sort((a, b) => UNIT_FLAG_BITS[a] - UNIT_FLAG_BITS[b]);
export const KNOWN_FLAGS_MASK = (1 << UNIT_FLAG_NAMES.length) - 1;   // 0xFFFFFF
export const FLAG_PRISONER = 1 << UNIT_FLAG_BITS.Prisoner;

// st.Unit.personality values.
export const PERSONALITY_VALUES = ['PersOptimist', 'PersPragmatic', 'PersCompassionate',
  'PersAggressive', 'PersDefault', 'PersAnimal', 'PersLycan'];

export const EQUIPMENT_SLOT_NAMES = [
  'weapon','secondaryWeapon','left','armor','helmet',
  'trinket0','trinket1','trinket2','trinket3',
];

// Curated trait list for the add-trait dropdown. Names sourced from
// hlboot.dat's TraitKind enum + observed trait_kind strings in saves.
// Tavern-NPC traits, opaque relationship traits, and class kinds are
// intentionally excluded.
export const TRAIT_OPTIONS = [
  ['Personality (positive)', [
    'Brave','Smart','Confident','Stoic','Cautious','Lucky','Robust','HardSkin',
    'Colossus','Vivid','EagleEyed','GreatVitality','Glorious','Resilient',
    'Sociable','Worker','Volunteer','Glouton','Methodic','Attentive','Sniper',
    'Instinctive','Lone','Merciful','Protector','ShieldLover','Opportunist',
    'Savior','Gourmand',
  ]],
  ['Personality (negative)', [
    'Sickly','Unlucky','Slacker','Depressive','Bloodthirsty','Tyrannical',
    'Masochist','Squinting','Superstitious','Maniac','Megalomaniac','Allergic',
    'Addict','Heartless','Misanthropic','HotTempered','Bitter','Desperate',
    'Agoraphobic','Nyctophobic','Grumpy','Bootleg','RiskPremium','Delicate',
    'Pretending','Snorer','Stupid','BadLoser','Disrespectful','Mistrustful',
  ]],
  ['Specialist', [
    'TwoHandedSpecialist','OneHandedSpecialist',
  ]],
  ['Profession (leveled)', [
    'Tinkerer','Alchemist','Blacksmith','Cook','Miner','Woodcutter','Thief',
    'Hunter','Fisherman','Trapper','Bard','Scholar',
  ]],
  ['Lore / Special', [
    'BoarRaised','BardBorn','DisciplinedTracker','DeadDrunk','OarsmenChief',
    'Horsy','AnimalOwner','Collector','EnemyBurned','LycanLiker','LycanHater',
    'RogueApothecary','GosenbergLover','AlazarLover','EdoranLover','HaragLover',
    'DeathDefying','FormerIncompetent','Orthodoxe','BaneOfSeas',
  ]],
];

// Curated item-kind lists per equipment subclass. Filtered to drop
// NPC-only (Beast/Spe/Skill), starting/base placeholders, and oil/status
// status-effect names that share the prefix. Sourced from hlboot.dat.
export const EQUIPMENT_OPTIONS = {
  Weapon: [
    // 2H Axes
    'Axe2HUncoCraftT1','Axe2HUncoCraftT2','Axe2HUncoCraftT3','Axe2HUncoCraftT4',
    'Axe2HRareCraftT5','Axe2HRareSkelmar','Axe2HRarePit1',
    'Axe2HUncoInquisition','Axe2HUncoOutlaws','Axe2HUncoRoyalKnights',
    'Axe2HCommonCompanions','Axe2HCommonTrackers',
    'Axe2HLegendaryChampion19','Axe2HLegendaryCraftIR2','Axe2HLegendaryInquisition',
    'Axe2HLegendaryLegion','Axe2HLegendaryRuin8',
    // 1H Axes
    'AxeUncoCraftT1','AxeUncoCraftT2','AxeUncoCraftT3','AxeUncoCraftT4',
    'AxeRareCraftT5','AxeRareCompanion',
    // Swords
    'SwordUncoCraftT1','SwordUncoCraftT2','SwordUncoCraftT3','SwordUncoCraftT4',
    'SwordRareCraftT5','SwordRareGuard','SwordRareInquisition','SwordRarePirates',
    'SwordUncoCompanion','SwordRareFugitive02','SwordRareFugitive19',
    'SwordRareSkelmar','SwordRarePit1',
    // Daggers
    'DaggerUncoCraftT1','DaggerUncoCraftT2','DaggerUncoCraftT3','DaggerUncoCraftT4',
    'DaggerRareCraftT5',
    // Maces 1H/2H
    'MaceUncoCraftT1','MaceUncoCraftT2','MaceUncoCraftT3','MaceUncoCraftT4',
    'MaceRareCraftT5',
    'Mace2HUncoCraftT1','Mace2HUncoCraftT2','Mace2HUncoCraftT3','Mace2HUncoCraftT4',
    'Mace2HRareCraftT5',
    // Polearms
    'PolearmUncoCraftT1','PolearmUncoCraftT2','PolearmUncoCraftT3','PolearmUncoCraftT4',
    'PolearmRareCraftT5',
    'Polearm2HUncoCraftT1','Polearm2HUncoCraftT2','Polearm2HUncoCraftT3','Polearm2HUncoCraftT4',
    'Polearm2HRareCraftT5',
    // Bows
    'BowUncoCraftT1','BowUncoCraftT2','BowUncoCraftT3','BowUncoCraftT4',
    'BowRareCraftT5','BowUncoCompanions','BowUncoDeserters',
    // Crossbows
    'CrossbowUncoCraftT1','CrossbowUncoCraftT2','CrossbowUncoCraftT3','CrossbowUncoCraftT4',
    'CrossbowRareCraftT5',
    // Fists
    'FistUncoCraftT1','FistUncoCraftT2','FistUncoCraftT3','FistUncoCraftT4',
    'FistRareCraftT5',
    // Censers
    'CenserUncoCraftT1','CenserUncoCraftT2','CenserUncoCraftT3',
    'CenserRareCraftT4','CenserRareCraftT5','CenserUncoCompanions',
    'CenserUncoInquisition','CenserUncoRoyalKnights','CenserCommonAlazar',
    'CenserCommonOutlaws','CenserRareTrackers',
    'CenserLegendaryArenaA2','CenserLegendaryRuinsA2',
  ],
  Armor: [
    'LightArmorUncoCraftT1','LightArmorUncoCraftT2','LightArmorUncoCraftT3','LightArmorUncoCraftT4',
    'LightArmorRareCraftT5','LightArmorUncoCompanions','LightArmorRareCompanions',
    'LightArmorUncoInquisition','LightArmorUncoOutlaws','LightArmorUncoTrackers',
    'MediumArmorUncoCraftT1','MediumArmorUncoCraftT2','MediumArmorUncoCraftT3','MediumArmorUncoCraftT4',
    'MediumArmorRareCraftT5','MediumArmorUncoCompanions','MediumArmorRareCompanions',
    'MediumArmorUncoInquisition','MediumArmorUncoOutlaws','MediumArmorUncoRoyalKnights',
    'HeavyArmorUncoCraftT1','HeavyArmorUncoCraftT2','HeavyArmorUncoCraftT3','HeavyArmorUncoCraftT4',
    'HeavyArmorRareCraftT5','HeavyArmorUncoCompanions','HeavyArmorRareCompanion',
    'HeavyArmorUncoInquisition','HeavyArmorUncoLegion','HeavyArmorUncoRoyalKnights',
  ],
  Helmet: [
    'LightHelmetUncoCraftT1','LightHelmetUncoCraftT2','LightHelmetUncoCraftT3','LightHelmetUncoCraftT4',
    'LightHelmetRareCraftT5','LightHelmetUncoCompanions','LightHelmetRareCompanions',
    'LightHelmetUncoInquisition','LightHelmetUncoOutlaws','LightHelmetUncoTrackers',
    'MediumHelmetUncoCraftT1','MediumHelmetUncoCraftT2','MediumHelmetUncoCraftT3','MediumHelmetUncoCraftT4',
    'MediumHelmetRareCraftT5','MediumHelmetUncoCompanions','MediumHelmetRareCompanions',
    'HeavyHelmetUncoCraftT1','HeavyHelmetUncoCraftT2','HeavyHelmetUncoCraftT3','HeavyHelmetUncoCraftT4',
    'HeavyHelmetRareCraftT5','HeavyHelmetUncoInquisition','HeavyHelmetUncoLegion',
    'HeavyHelmetUncoRoyalKnights',
  ],
  // "Item" subclass with prefix-keyed buckets — the right list for a slot
  // depends on what's already there (BackAcc vs BeltAcc vs throwing item).
  Item_BackAcc: [
    'BackAccAlchemyResources','BackAccBehediteCompass','BackAccBlacksmithQuality',
    'BackAccBlacksmithResources','BackAccBushHammer','BackAccCookingPot',
    'BackAccCookResources','BackAccErkeshetTool','BackAccGreyMass',
    'BackAccHookAndLine','BackAccLogger','BackAccMiner','BackAccPickaxe',
    'BackAccPillow','BackAccProsperity','BackAccScholarMap',
    'BackAccScholarResources','BackAccSecondProfession','BackAccThiefStealNoPrison',
    'BackAccThiefTools','BackAccTinkererResources','BackAccTrapperResources',
    'BackAccTrapperTools','BackAccUrashuNecklace','BackAccWeavingTool',
    'BackAccWoodLogger','BackAccWoodResources',
  ],
  Item_BeltAcc: [
    'BackAccGoldsmithPliers','BeltAccAllyAdjacent','BeltAccAntiBoarding',
    'BeltAccBaseActionOnly','BeltAccBallista','BeltAccBarbs','BeltAccBlessing',
    'BeltAccBoarding','BeltAccCriticalChance','BeltAccCritBonus','BeltAccCritDmg',
    'BeltAccGoldTeeth','BeltAccGoldsmithPliers','BeltAccGuardian','BeltAccHumanTorch',
    'BeltAccMudGuard','BeltAccProtection1','BeltAccProtection2',
    'BeltAccPushDistance','BeltAccSupport','BeltAccSwordmanGloves',
    'BeltAccTrapperBook','BeltAccLegendaryArenaTrophy',
  ],
  Item_Throw: [
    'ThrowingKnifeT2','ThrowingKnifeT3','ThrowingKnifeT4','ThrowingKnifeT5',
    'AxeThrowT2','AxeThrowT3','AxeThrowT4','AxeThrowT5',
  ],
};

// Curated list to offer for an equipped item, by its subclass. Within the
// Item subclass the prefix of the current kind selects the bucket.
export function itemOptionsForSlot(currentSubclass, currentKind) {
  if (currentSubclass === 'Weapon') return EQUIPMENT_OPTIONS.Weapon;
  if (currentSubclass === 'Armor')  return EQUIPMENT_OPTIONS.Armor;
  if (currentSubclass === 'Helmet') return EQUIPMENT_OPTIONS.Helmet;
  if (currentSubclass === 'Item') {
    if (currentKind?.startsWith('BackAcc')) return EQUIPMENT_OPTIONS.Item_BackAcc;
    if (currentKind?.startsWith('BeltAcc')) return EQUIPMENT_OPTIONS.Item_BeltAcc;
    if (currentKind?.startsWith('Throwing') || currentKind?.startsWith('AxeThrow'))
      return EQUIPMENT_OPTIONS.Item_Throw;
  }
  return null;     // subclass we don't curate (Tool, BrewBarrel, Consumable)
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
];

// Any class `kind` (spec or base) → the base `kind` of its weapon group (the
// first entry of its STARTER_CLASSES group). Reset-build uses this to mirror
// the in-game Brotherhood respec. Unknown kinds are absent.
export const BASE_CLASS = new Map(
  STARTER_CLASSES.flatMap(([, ids]) => ids.map(k => [k, ids[0]])));
export const RECRUITABLE_CLASSES = new Set(BASE_CLASS.keys());
