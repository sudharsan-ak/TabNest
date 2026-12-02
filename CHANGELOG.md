# Changelog

## 0.1.0

- Initial TabNest implementation based on MIT-licensed TabFold components.
- Separate extension identity and settings.
- Workspace-local saved groups and session restoration.
- Unsaved changes blocked by default; explicit save prompt optional.
- Group context commands and collapsed-group ungroup fix.
- Automated build, security and regression checks.

### Interaction refinements (PR 1, commit 2)

- Coalesce header activation signals from tab and webview events; defer layout reconciliation while a toggle is pending.
- Restore real editor focus after grouping or collapse, and focus the first member after expansion.
- Verify editor activation before moving tabs and replace the full header information page with a minimal fallback action.
- Add header-aware group commands and focus regression assertions.

### Partial groups and startup recovery (PR 1, commit 3)

- Add Tabs in Group searchable file picker on the editor tab context menu.
- Persist individually visible members, report hidden counts, and expand only the remaining files in group order.
- Remember the last real editor and suppress inferred header toggles during startup recovery.
- Keep GitHub Actions available for manual dispatch only; local build and validation remain the default.
- Native header title color and continuous underline remain unavailable through the public API; retain existing indicators.

### Context-menu targeting (PR 1, commit 4)

- Resolve synthetic header context even when the provided resource URI is not a group member.
- Keep Tabs in Group available on inactive headers and show the sole group directly when the header cannot be identified; ask which group when multiple groups are ambiguous.
- Avoid applying group-changing commands to an unrelated active tab when the clicked target cannot be resolved.

### Header icon refinement (PR 1, commit 5)

- Replace the colored dot and separate title arrow with a single colored rounded-square chevron icon.
- Use distinct expanded and collapsed icons for each group color, with light/dark theme variants matching the default decoration palette.
- Retain hidden member counts and migrate existing restored header titles without changing group membership or visibility.
- Update integration assertions to reflect the new header labels.

### Restored header deduplication (PR 1, commit 6)

- Resolve background restored webview tabs before creating group headers, and defer creation when an existing restored header is awaiting deserialization.
- Dispose redundant or stale synthetic headers without suppressing the legitimate group header or closing member files.
- Keep startup and refresh focus restoration in place; do not interpret duplicate headers as user drag operations.

### Compact group controls (PR 1, commit 7)

- Default to Compact mode: remove synthetic header tabs and show an editor toolbar manager plus a colored status bar toggle for every group.
- Preserve Classic mode as a setting and provide a mode-switch command.
- Reuse the native group picker with file list, expand/collapse, edit, save, ungroup and close actions.
- Remember neighboring real tabs when collapsing a group so compact reopening restores its logical position; keep existing drag semantics for visible groups.
- Keep manual CI and local validation unchanged.

### Bulk grouping and status bar polish (PR 1, commit 9)

- Use plural labels for add/remove tab commands and the title TabNest - Manage Groups.
- Support multiple URI and sidebar selections in current tab order, with a native checkbox picker when VS Code exposes only the clicked tab.
- Add a bulk grouping entry to the manager and Command Palette.
- Give compact status bar groups a common priority to keep them adjacent and recreate their order only when needed.

### Saved group toggle (PR 1, commit 10)

- Show a bookmark for unsaved groups and a check for saved groups, with Save Group / Unsave Group actions in the manager, edit picker and sidebar.
- Keep saved group names, colors and membership synchronized while active, retaining the last nonempty snapshot when the active group is removed.
- Unsaving removes only the bookmark, not the active group or its files.
- Use a combined toggle in the static editor context menu.
