// Picker option builders and display helpers shared by the editor views.

import {
  OTHER_CLASSES, RARITY_NAMES, STARTER_CLASSES, className, itemFixedLevel, itemName, itemQualityMax, itemRarity, itemTooltip,
  itemTypeName,
} from '../catalog.js';

const typeLabel = t => t.replace(/([a-z])([A-Z0-9])/g, '$1 $2');

// `at` = { level, quality } the gear tooltip is computed for (default 1 / 0),
// adjusted the way the editor adjusts them when this item is picked: an item
// with a creation level takes it, and legendaries have no quality stars.
export const itemOption = (id, at = {}) => ({
  id,
  text: itemName(id),
  hint: [typeLabel(itemTypeName(id)), itemRarity(id) ? RARITY_NAMES[itemRarity(id)] : ''].filter(Boolean).join(' · '),
  cls: `rarity-${itemRarity(id)}`,
  detail: () => itemTooltip(id, itemFixedLevel(id) || at.level || 1, Math.min(at.quality || 0, itemQualityMax(id))),
});

export const itemGroups = (groups, at) => groups.map(([type, ids]) => [typeLabel(type), ids.map(id => itemOption(id, at))]);

export function classGroups(current) {
  const opt = id => ({ id, text: className(id), hint: className(id) === id ? '' : id });
  const groups = [
    ...STARTER_CLASSES.map(([g, ids]) => [g, ids.map(opt)]),
    ['Other classes (enemy, faction, story)', OTHER_CLASSES.map(opt)],
  ];
  const known = groups.some(([, items]) => items.some(i => i.id === current));
  return known || !current ? groups : [['Current', [{ id: current, text: current }]], ...groups];
}

export const SLOT_LABELS = {
  weapon: 'Weapon', secondaryWeapon: 'Second weapon', horseWeapon: 'Mounted weapon', left: 'Off-hand', armor: 'Armor', helmet: 'Helmet',
  trinket0: 'Backpack', trinket1: 'Belt', trinket2: 'Collar 2', trinket3: 'Collar 3',
};

export const INVENTORY_LABELS = {
  carried: ['Carried inventory', "The troop's inventory you carry around"],
  chest: ['Camp chest', 'Storage in the Camp Chest'],
  tavern: ['Tavern storage', 'Storage belonging to your tavern'],
};
