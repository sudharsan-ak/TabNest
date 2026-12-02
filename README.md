# TabNest

**Compact mode (default):** actual file tabs only. Click a colored group name in the bottom status bar to expand or collapse it; click the layers icon in the editor toolbar to manage all groups and open individual files. To restore Chrome-inspired header tabs, set `tabNest.displayMode` to `classic` or run **TabNest: Toggle Compact / Classic Mode**. Both modes share the same workspace groups and saved state. A fully collapsed compact group has no drag target: use Add Tab to Group instead. Reopening uses remembered neighboring tabs or a fallback position; if a pane no longer exists, a surviving editor pane is used.

Chrome-inspired tab groups for Visual Studio Code. Organize open files into named, colored, collapsible groups without modifying VS Code.

## Install

Build locally (Node 24):

```sh
npm ci
npm run package
code --install-extension tabnest-0.1.0.vsix
```

Disable TabFold before using TabNest, since both extensions manage tab order and focus.

## Usage

- Right-click an editor tab → **Add Tab to New Group** or **Add Tab to Group…**.
- Right-click the group header → **Tabs in Group…** to list and open individual files without expanding the entire group. The collapsed count shows only hidden members. Clicking the header opens the remaining files and keeps an already visible active member selected.
- The header has a colored rounded-square icon: a downward chevron when expanded, a rightward chevron when collapsed or partially expanded. Icons use the default group palette for light and dark themes.
- Click a group header to collapse or expand its files. Expansion selects the first member; collapse returns to a real editor. If only headers are left, their minimal fallback contains an explicit toggle link.
- Right-click a grouped file or use the optional TabNest sidebar to edit its group, save it, ungroup, or close it.
- Drag tabs into or out of a group's block. Group names, colors and membership are stored locally per workspace.
- Expanded groups reopen expanded; collapsed groups remain collapsed; partially expanded groups restore only their individually opened members. A restored dirty editor takes priority over a collapsed flag.

## Settings

| Setting | Default |
| --- | --- |
| tabNest.placement | top+side (choose top to hide sidebar) |
| tabNest.displayMode | compact |
| tabNest.headerTabs | true |
| tabNest.colorTabs | true |
| tabNest.badgeStyle | none |
| tabNest.joinByPosition | true |
| tabNest.unsavedChanges | block (prompt is optional) |
| tabNest.autoAddNewTabs | false |
| tabNest.autoExpandOnOpen | true |

## Development

TypeScript, esbuild and the public VS Code extension API. No runtime dependencies, telemetry or network calls.

```sh
npm ci
npm run compile
npm test
npm run check:security
npm run test:integration
```

The integration suite needs a VS Code desktop environment; optionally set VSCODE_PATH to an installed executable. Press F5 for an Extension Development Host.

## Limitations

VS Code does not expose native group chips or per-tab visibility. TabNest uses lightweight webview headers, editor decorations and close/reopen operations. Tab activation is inferred from tab and webview events; genuine mouse clicks cannot be distinguished perfectly from automatic activations. A header already active uses its fallback link, sidebar, or command palette. Colors can compete with Git decorations. Pinned tabs follow VS Code layout rules. Split support is URI-based (one group per resource); exact placement, scroll/cursor state, duplicate editors and non-file editors are not guaranteed. Missing files are skipped on session restoration. Desktop validation is required.

## Attribution

TabNest incorporates MIT-licensed code and tests from [TabFold](https://github.com/skpaul82/TabFold) by Sanjoy K Paul, upstream commit [db7d1b2](https://github.com/skpaul82/TabFold/commit/db7d1b24e4399c3bbf7c55189f670809d80b08b8). The original copyright and permission notice are retained in LICENSE. TabNest is independent from the upstream project.

### Bulk grouping

Use Ctrl+Click or Shift+Click to select file tabs, then right-click and choose **Add Tabs to New Group** or **Add Tabs to Group…**. If VS Code only supplies the clicked tab, TabNest opens a checkbox picker for you to confirm the other files. You can also use **Select tabs to group…** in the group manager or Command Palette without selecting tabs first. Selected files are processed in their current tab order.

Saved groups are bookmarks. The manager and live sidebar group switch between Save Group and Unsave Group. Saved membership, names and colors follow changes to the live group; closing or ungrouping it retains its last nonempty saved snapshot. Unsaving removes only that snapshot. The editor tab context menu uses a combined Save / Unsave Group action.
