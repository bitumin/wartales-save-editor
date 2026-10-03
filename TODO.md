# TODO

Feature requests that weren't implemented yet because they can't be verified with the saves at hand, or need format work that might corrupt saves if guessed. Each entry has what's known so far.

## Fief currency
- In the game data, fief costs use **counters**, not items: `Fief_Currency_Money` and `Fief_Currency_Power` (see `fiefPlace.cost[].costList[].counter` in `data.cdb`). Related constants: `Fief_StartMoney`, `Fief_Tax_Currency`.
- None of the local saves contain any `Fief_` string, so the storage layout can't be checked yet.
- Next step: get a save with a fief, find `Fief_Currency_Money` in the body, and work out the counter entry layout. The per-unit counter tables look like `<len><key> 02 02 <value> <len><key> 00`, and the global one is probably similar. Then add it as an in-place varint edit like resources.

## Tavern currency
- `hlboot.dat` references `TavernSilver`, `TavernWithdrawMoney`, `TavernSalesMoney`, `Tavern_InitialMoney` and `TavernGoldRate`. No item called `TavernSilver` exists in `data.cdb`, so it's probably a field on the tavern object, not an item.
- `save028.dat` has the tavern DLC. Next step: locate the tavern object's CLID and parse its fields to find the money value.

## Add any item to the inventory by ID
- Inventory entries look like `[enc 5B][qty 1|5B][uid 5B] 0c 5c 01 <kind> 00 02`, grouped into runs, and player inventories start with a `06 01 [N] 02` header. Adding an item means inserting a new st.Item with a fresh uid and updating the array count. Gear items (Weapon/Armor/Helmet subclasses) also need their full body (quality, level, damages, slots, colors…).
- Not done: what the `06 01 [N] 02` header means (is N the count?) and what the trailing `00 02` is aren't confirmed, and a wrong count corrupts every object after it.
- Next step: diff two saves taken before and after picking up one new item type in-game.
- Item IDs and names are already in `web/js/gamedata.js` (`ITEM_NAMES`, `ITEM_TYPES`) for a picker.

## Respawn merchant stock
- Merchant stock and restock timers haven't been located in the save. Next step: diff saves taken before and after a merchant restock, looking for float timers near merchant/place ids.

## Add/remove special titles (e.g. "the Pigs Bane")
- Titles are defined on **counters** in `data.cdb` (`counter.props.title` / `titleWoman`). "the Pigs Bane" belongs to the counter `BoarsKilled`, and 82 counters grant titles.
- Each unit has a counter table right after `crewJob` (the "counter block": float timer, 9 zero bytes, count, entries). Entries look like `<len><key> 02 02 <value> <len><key> 00`.
- Unknown: whether the shown title is stored (st.Unit has a `title` field after the counter table) or computed from counter values and thresholds. Next step: find a unit that has a title in-game, look for its counter id after the counter block, and check whether the `title` field holds it.

## Change a prisoner's class tree
- Each class's skill tree is `unitClass.baseSkills` in `data.cdb` (now in `gamedata.js` as `CLASS_TREES`), so the tree should follow the unit's `kind`. Yet changing a prisoner's class reportedly keeps the old tree.
- Candidates: `overrideUnitClass` (the string just before `upgrades`; it's `null` on every prisoner seen so far and `''` on recruits, which may matter), or a flag such as `FixedClass` (bit 4) / `AllowInvertClass` (bit 12).
- Next step, with in-game testing: on a prisoner, (1) clear `FixedClass`, (2) set `overrideUnitClass` from `null` to `''` like recruits, and see which one makes the new tree appear. Both are cheap to expose once confirmed.

## Smaller follow-ups
- Unit fields are patched in place, so a field holding 0–127 can't go above 127 (and vice versa). Fields inside a unit could be re-encoded instead, like flags and class already are, which would lift that limit for XP, level, etc. That needs an in-game check before it's switched on.
- Some skills (e.g. `MoraleSkill`) have no English name in the game files and show their raw id.
