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
- Horseman: party members stay `Horseman`; the tier-1 classes (Hussard, Dragoon, Cuirassier, DarkKnight, InsaneNoble) are the tree's paths (columns; goal ids are `HorsemanSkilltree<row><column>`), not classes a unit switches to. DarkKnight and InsaneNoble need the `Gosenberg3` game feature, i.e. the Knights of Fardensa DLC (confirmed by the user on 2026-12-10); Hussard, Dragoon and Cuirassier ship with the free update. The editor sets `unlockedSkills` / `activeSkills` and the upgrade level (`Unit.skillLevels[skill] = 2`), as `ClassProgressGoals.onGoalComplete` does. Upgrades are still unconfirmed against a real save.
- Lycanthropy: curing in-game also drops werewolf skills, injections and the `WerewolfEasyTransform` trait; the editor only removes the class data, the gene status, `WerewolfTransformed` and the `Werewolf` trait.
- A horseman's running goal (progress.currentGoal + selectedSkill) is also listed in `st.player.GoalManager.goals`; the editor cancels it by clearing both fields and dropping the list entry, and does so automatically when Horseman is removed. Not yet checked in-game.
- Lycanthropes have no tree: a form's skills are fixed by its class, and it shares the base class's XP progress. The editable extra is the injections (statuses of type WerewolfInjection: PackInstinct, CorrosiveBite, Infecting, Metabolic). In-game `st.Unit.inject` removes the current injection before adding the new one, so the game never holds two; the editor lets several be ticked (each status grants its own skill). **Several at once is untested in-game**; `getWerewolfInjection` returns only the first.
- Plagued: `UnitClassesData.plagued` is a `UnitClassDataPlagued` {unit, kind:"Plagueridden"} (`st.Unit.ensurePlaguedClass`); it is the active class only while the unit has the `Plagued_Madness` status (`UnitClassesData.getActiveClass`). No sample save holds one, so the editor registers the class in the save's class table itself (same schema and checksum as the lycanthrope class data, table id one above `UnitClassDataBase`). **Untested in-game — this is the first edit that touches the class table.** Going mad in-game also moves hand-held items to the inventory; the editor leaves equipment alone.
- Mounts (confirmed against a save with a mounted horseman, 2026-12-11): a party horse is an ordinary roster unit (class `WarHorse`, in `Player.allUnits`, the camp entries and `GameState.persistStates`) whether ridden or not. Riding is only `UnitClassDataHorseman.mount` / `lastMount` pointing at it; `UnitClassManager`'s rider map is rebuilt at load. The editor sets both as `setMount` does (the previous rider of that horse dismounts; `lastMount` is kept on dismount) and moves the horse's definition when the field held it. **Not yet loaded back into the game.**
- Horse specialisations are classes: `WarHorse` (tier 0) → `WarHorseLight` / `WarHorseMedium` / `WarHorseHeavy` (tier 1, each with skills at levels 1 / 5 / 10 and barding of its own weight via `unitClass.props.armorKind`). The editor offers them in the class picker and limits the armor slot to the class's barding. No save with a specialised party horse yet, so whether the game stores the specialisation as the base `kind` (as it does for people) is unconfirmed. `GwennaHorse` / `WhayneHorse` are unique rideable steeds, listed under the other classes.
- Horse traits (`trait.gen` HorseOnly: Legendary, Majestic, Robust, …) have four levels (`UnitTrait.level` 0–3); foals inherit them (`HorseManager.createFoal`). The editor adds them and sets the level, shown as ☆ / ★ / ★★ / ★★★.
- Adding horses / ponies is not implemented (dropped on 2026-12-11 to stick to editing). What a new party unit needs, from `ent.BasePlayer.recruitUnit`: the unit in `Player.allUnits`, in `uiPrefs.orderedUnits` and in `GameState.persistStates`, plus either a camp entry (`st.Unit.addToCamp` → `GridData._add` + `findSpot`) or the `CampReserve` flag with no entry (what `Camp.sendToReserve` leaves). A copy of an existing animal with fresh uids for everything inside it read back exactly in a trial, but was never loaded in-game.
- Horse looks live in `skinData` (a Dynamic: `coatColor`, optional `coatPattern`, `faceMark`, `legMark`, set by `ent.HorseView.genHorseSkin`). The valid ranges come from the horse prefab (`coatsCount`, the shader's mark count), not from `data.cdb`, so they are not editable yet.

## Smaller follow-ups
- Gear level: the editor sets no upper limit. The game clamps only what it generates (`getGenItemLevel` → `MaxLevelLock` 15; forge recipes and fixed levels top out at 15; `MaxLevelGroups` 16/17 is the enemy group cap, not an item cap). `Quality.setLevel` and `computeBonus` have no clamp and the required unit level is capped at 15, so higher levels should work as over-levelled gear. **Not loaded in-game yet**; very high levels may overflow the stat numbers.
- Gear pieces in an inventory: the editor adds each piece as its own slot. `st.Item.canStack` compares only kind and flags when both items are gear, so the game may be able to stack identical gear in one slot (`qty` > 1); every gear slot in the sample saves has `qty` 1, so stacks aren't written.
- Extra equipment slots `trinket2` / `trinket3` are never filled in the sample saves, so which items they accept is unknown and the editor doesn't offer equipping them.
- Roster removal is refused in every sample save: every unit is referenced elsewhere (relationships, counters, history). Supporting it would mean also cleaning up or redirecting those references.
- Tools (`Tool` subclass, e.g. camp tools) and torches (`Consumable` subclass) can't be created yet; their layouts carry extra state.
- Merchant and world container stock (`ent.p.ElementInventory`, `ent.CityComptoir`) can now be read exactly; editing it would need a way to show which place each belongs to.
