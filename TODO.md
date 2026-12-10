# TODO

Feature requests that weren't implemented yet because they can't be verified with the saves at hand, or need format work that might corrupt saves if guessed. Each entry has what's known so far.

## Fief currency
- With the exact save reader, a save with a fief would show directly where `Fief_Currency_Money` lives (likely `st.player.Progress.counters`, which is a `Map<String,{current,total,…}>`).
- In the game data, fief costs use **counters**, not items: `Fief_Currency_Money` and `Fief_Currency_Power` (see `fiefPlace.cost[].costList[].counter` in `data.cdb`). Related constants: `Fief_StartMoney`, `Fief_Tax_Currency`.
- None of the local saves contain any `Fief_` string, so the storage layout can't be checked yet.
- Next step: get a save with a fief; the exact reader will show the field, and editing it works like any other integer.

## Tavern currency
- The save is now read exactly, so `st.player.Tavern` can be inspected field by field: level, employees, recruits, prices, history, events, inventory. None of them is an obvious money field.
- `hlboot.dat` references `TavernSilver`, `TavernWithdrawMoney`, `TavernSalesMoney`. Next step: look for those names in `st.player.Progress.counters` and in the tavern's `history` / `eventsData` of a save with tavern income, and compare with the amount shown in-game.

## Respawn merchant stock
- Merchant stock and restock timers haven't been located in the save. Next step: diff saves taken before and after a merchant restock, looking for float timers near merchant/place ids.

## Change a prisoner's class tree
- Each class's skill tree is `unitClass.baseSkills` in `data.cdb` (now in `gamedata.js` as `CLASS_TREES`), so the tree should follow the unit's `kind`. Yet changing a prisoner's class reportedly keeps the old tree.
- Candidates: `overrideUnitClass` (saves before 1.0.49836 only — the field was removed; it's `null` on every prisoner seen so far and `''` on recruits, which may matter), or a flag such as `FixedClass` (bit 4) / `AllowInvertClass` (bit 12).
- Next step, with in-game testing: on a prisoner, (1) clear `FixedClass`, (2) set `overrideUnitClass` from `null` to `''` like recruits, and see which one makes the new tree appear. Both are cheap to expose once confirmed.

## Subclasses (Knights of Fardensa)
- The editor toggles the Horseman class and the lycanthrope form (`UnitClassesData.horseman` / `.werewolf`), writing what `st.Unit.ensureHorseman` / `ensureWerewolfClass` create. Neither has been loaded back into the game yet — confirm in-game.
- Horseman: party members stay `Horseman`; the tier-1 classes (Hussard, Dragoon, Cuirassier, DarkKnight, InsaneNoble) are the tree's paths (columns; goal ids are `HorsemanSkilltree<row><column>`), not classes a unit switches to. DarkKnight and InsaneNoble need the `Gosenberg3` game feature, i.e. the Knights of Fardensa DLC (confirmed by the user on 2026-12-10); Hussard, Dragoon and Cuirassier ship with the free update. The editor sets `unlockedSkills` / `activeSkills` and the upgrade level (`Unit.skillLevels[skill] = 2`), as `ClassProgressGoals.onGoalComplete` does. A running goal (`selectedSkill` / `currentGoal`) is left untouched, and `mount` / `lastMount` are not editable. Upgrades and a mounted unit are still unconfirmed against a real save.
- Lycanthropy: curing in-game also drops werewolf skills, injections and the `WerewolfEasyTransform` trait; the editor only removes the class data, the gene status, `WerewolfTransformed` and the `Werewolf` trait.
- A horseman's running goal (progress.currentGoal + selectedSkill) is also listed in `st.player.GoalManager.goals`; the editor cancels it by clearing both fields and dropping the list entry, and does so automatically when Horseman is removed. Not yet checked in-game.
- Lycanthropes have no tree: a form's skills are fixed by its class, and it shares the base class's XP progress. The one editable extra is the injection (a status of type WerewolfInjection: PackInstinct, CorrosiveBite, Infecting, Metabolic); the editor sets it from the Lycanthrope panel.
- Plagued: `UnitClassesData.plagued` is a `UnitClassDataPlagued` {unit, kind:"Plagueridden"} (`st.Unit.ensurePlaguedClass`); it is the active class only while the unit has the `Plagued_Madness` status (`UnitClassesData.getActiveClass`). No sample save holds one, so the editor registers the class in the save's class table itself (same schema and checksum as the lycanthrope class data, table id one above `UnitClassDataBase`). **Untested in-game — this is the first edit that touches the class table.** Going mad in-game also moves hand-held items to the inventory; the editor leaves equipment alone.
- Horses are not listed as party units.

## Smaller follow-ups
- Extra equipment slots `trinket2` / `trinket3` are never filled in the sample saves, so which items they accept is unknown and the editor doesn't offer equipping them.
- Roster removal is refused in every sample save: every unit is referenced elsewhere (relationships, counters, history). Supporting it would mean also cleaning up or redirecting those references.
- Tools (`Tool` subclass, e.g. camp tools) and torches (`Consumable` subclass) can't be created yet; their layouts carry extra state.
- Merchant and world container stock (`ent.p.ElementInventory`, `ent.CityComptoir`) can now be read exactly; editing it would need a way to show which place each belongs to.
