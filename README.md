# TabNest

Chrome-inspired tab groups for Visual Studio Code.

TabNest aims to make working with multiple open editor tabs easier by bringing Chrome-style tab organization to VS Code, using only official extension APIs.

## Planned features

- Named, color-coded tab groups with collapsible headers in the editor tab bar.
- Context menus, tab reordering and drag-and-drop grouping where supported.
- Workspace-specific persistence: expanded groups reopen expanded, and collapsed groups remain collapsed.
- Safe collapse and close operations that never silently save or discard unsaved changes.
- Optional sidebar, saved groups, keyboard shortcuts and configurable behavior.
- Local operation without telemetry or network dependencies.

## Development

TabNest will be built with TypeScript and the VS Code Extension API. Stable, applicable functionality from [TabFold](https://github.com/skpaul82/TabFold) may be reused under its MIT license, with the original copyright and license notices retained alongside reused code.

Chrome is the UX reference. Because VS Code does not expose native tab-group headers or per-tab visibility through its public API, some behavior and visual details will require workarounds.

The initial goal is a functional extension installable through a `.vsix` package, followed by refinements based on everyday use.

## Status

Project initialized. Extension implementation and packaging are pending.
