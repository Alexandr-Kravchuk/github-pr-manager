🔗 **Jira:** [ENG-108430](https://creatio.atlassian.net/browse/ENG-108430)

> ⚠️ **Merge after [#4620](https://creatio.ghe.com/engineering/creatio-ui/pull/4620) ([ENG-108431](https://creatio.atlassian.net/browse/ENG-108431)).** Without it, the page select's parameter form keeps showing a value after Undo; the next edit of another parameter sends that stale value back, and this PR would write the undone binding again.

## Cause
The Schema container (`crt.SchemaOutlet`) properties panel gave its page select only `{ schemaName }` and wrote only `schemaName` back. A page parameter set in PAGE PARAMETERS (for example AccessRightsType → "Value from another field" → UR_R6.Name) came back in `parameters` and was dropped: no undo step, an empty field after reselect, nothing saved.

The runtime does not read `itemConfig.parameters` for an outlet: `SchemaOutletPreprocessor` takes the parameters of the outlet's page from the element's own keys named as that page's parameters (`AccessRightsType: "$Attr"`, as `AISkills_FormPage` stores them in PackageStore).

## Changes
- `CrtSchemaOutletPropertiesPanelComponent` gives the page select a copy of the element's keys, so a reselect shows the stored value.
- An edited parameter is written as `itemConfig.<Parameter>` (Override), one undo step through `editAction$`: inside the binding frame of "Value from another field" (`crt.AttributeMapping.edit$`) it joins that step, so the binding and the parameter undo together.
- Only the keys that differ from the copy the page select got are written: the page select sends back every key it holds, also one another field changed since.
- An edited value is compared with the shown one after `''` and `null` count as no value, so a second pick made before the designer applied the first is still written.
- A cleared parameter is removed (`undefined`, not `null`). `SchemaOutletPreprocessor` now reads only string keys as parameter bindings, since the in-memory schema keeps an `undefined` key until the save.
- A constant is not stored, since the runtime reads a parameter only as a `$` binding.
- A parameter named as one of the element's own keys (`name`, `type`, `schemaName`, `features`…) is never written.
- Docs: `docs/interface-designer-undo-redo.md` (Schema outlet bullet), lib README.

## Not in this PR
- After Undo/Redo the open panel can still show the previous page or parameter value until reselect: the page select restores its selection only once, when its page list arrives. That is [ENG-108431](https://creatio.atlassian.net/browse/ENG-108431), a separate PR.
- Picking another page leaves the keys of the previous page's parameters on the element. The runtime passes only the keys named as parameters of the page it opens, but a same-named parameter of the new page shows the old binding.
- Constants for outlet page parameters are not supported by the runtime preprocessor; the panel does not store them (as before), and gives no message about it.
- While the parameters of a newly picked page load, the previous page's rows stay editable (existing page select behavior, also in the event panel).

## Tests
- `schema-outlet-properties-panel.undo-contract.spec.ts`: new specs RED on `origin/master` or on the first commit, GREEN here (stored parameters shown, one change per edit, inside the binding step, cleared → removed, constant not stored, stale echo not written back, a second pick before the first is applied, the element's own keys, restored params passed after undo). The specs run in the designer's `EditActionQueue`.
- `schema-outlet.preprocessor.spec.ts`: a cleared (`undefined`) key is skipped.
- `npx jest` schema-outlet + page-select + preprocessor specs: 138 + 53 passed. `tsc --noEmit` (lib + spec): no errors in changed files.

## How to check (stand)
1. Page with a Schema container, "Which page to open?" = Access Rights detail.
2. AccessRightsType → ⚡ → "Value from another field" → a field → Select: Undo becomes enabled; one Undo removes the binding, Redo brings it back.
3. Reselect the element: the field shows the binding.
4. Save, reload the designer: the element stores `AccessRightsType: "$…"`; the runtime page opens with the parameter delivered.
5. Clear the parameter, Save: the key is gone.

🤖 Generated with [Claude Code](https://claude.com/claude-code)


[ENG-108430]: https://creatio.atlassian.net/browse/ENG-108430?atlOrigin=eyJpIjoiNWRkNTljNzYxNjVmNDY3MDlhMDU5Y2ZhYzA5YTRkZjUiLCJwIjoiZ2l0aHViLWNvbS1KU1cifQ
[ENG-108431]: https://creatio.atlassian.net/browse/ENG-108431?atlOrigin=eyJpIjoiNWRkNTljNzYxNjVmNDY3MDlhMDU5Y2ZhYzA5YTRkZjUiLCJwIjoiZ2l0aHViLWNvbS1KU1cifQ
[ENG-108431]: https://creatio.atlassian.net/browse/ENG-108431?atlOrigin=eyJpIjoiNWRkNTljNzYxNjVmNDY3MDlhMDU5Y2ZhYzA5YTRkZjUiLCJwIjoiZ2l0aHViLWNvbS1KU1cifQ
