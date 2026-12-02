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
