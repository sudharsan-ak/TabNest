# TabNest

Chrome-inspired tab groups for Visual Studio Code. Organize open files into named, colored groups without modifying VS Code.

<img width="522" height="139" alt="image" src="https://github.com/user-attachments/assets/530ce01d-6568-4d0a-8412-5653bed73b14" />

## Features

- Collapse and expand groups with one click.
- Open individual files from a collapsed group.
- Group multiple tabs at once, or drag tabs between visible groups.
- Save and restore collections of files.
- Automatically restore groups and their state across workspace restarts.
- Protect unsaved changes when collapsing or closing groups.

<img width="293" height="561" alt="image" src="https://github.com/user-attachments/assets/0c473562-d409-4c35-91da-0d51a1552c38" />

## Display modes

| Compact (default) | Classic |
| --- | --- |
| Colored group controls in the status bar and a group manager in the editor toolbar. | Clickable group headers directly in the editor tab bar. |

Switch anytime using **TabNest: Toggle Compact / Classic Mode** in the Command Palette. Both modes share the same groups and saved state.

## Install

Requires VS Code 1.90+ and Node.js 24 for building locally.

```sh
npm ci
npm run package
code --install-extension tabnest-0.1.0.vsix --force
```

Reload VS Code. Disable TabFold if it is installed.

## Quick start

1. Right-click one or more file tabs and select **Add Tabs to New Group** or **Add Tabs to Group…**.
2. Click a group name in the status bar (Compact) or its header (Classic) to toggle it.
3. Open **TabNest - Manage Groups** from the editor toolbar or Command Palette to manage groups and access individual files.
4. Use **Save Group** to bookmark a collection for later. Unsaving does not close any files.

The TabNest sidebar also provides access to active and saved groups.

## Notes

TabNest uses the public VS Code extension API only. There is no telemetry, workbench injection or runtime network access. Native tab-group styling is limited by VS Code; fully collapsed groups in Compact mode have no drag target. Settings are available under `tabNest.*`.

## License

MIT. Built on the MIT-licensed [TabFold](https://github.com/skpaul82/TabFold) by Sanjoy K Paul ([upstream commit](https://github.com/skpaul82/TabFold/commit/db7d1b24e4399c3bbf7c55189f670809d80b08b8)). Original attribution is retained in [LICENSE](LICENSE).
