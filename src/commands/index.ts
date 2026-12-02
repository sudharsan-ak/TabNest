import * as vscode from 'vscode';
import type { GroupStore } from '../model/GroupStore.ts';
import { COLOR_EMOJI, displayName, hiddenMembers, type Group } from '../model/types.ts';
import type { Controller } from '../controller.ts';
import { isNode, type Node, type SavedTree } from '../sidebar/GroupTree.ts';
import { editGroupPicker, type PickerAction } from '../ui/editGroupPicker.ts';
import { isHeaderTab, tabUri } from '../tabs/tabs.ts';

export function registerCommands(store: GroupStore, controller: Controller, saved: SavedTree): vscode.Disposable[] {
  /** Tabs a command applies to: tree selection, a right-clicked editor tab, or the active tab. */
  const targetUris = (arg?: unknown, selection?: unknown): string[] => {
    const nodes = Array.isArray(selection) && selection.length && selection.every(isNode) ? (selection as Node[]) : isNode(arg) ? [arg] : [];
    if (nodes.length) return nodes.flatMap((n) => (n.kind === 'member' || n.kind === 'ungrouped' ? [n.uri] : []));
    if (Array.isArray(selection) && selection.length && selection.every((u) => u instanceof vscode.Uri)) return selection.map((u) => u.toString());
    if (arg instanceof vscode.Uri) return [arg.toString()];
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    const uri = tab && tabUri(tab);
    return uri ? [uri.toString()] : [];
  };

  /** Resolve the clicked tab before considering the active editor. Never guess a target
   * for a group-changing command when VS Code does not expose enough context. */
  const targetGroup = async (args: unknown[], selectOnlyGroup = false): Promise<Group | undefined> => {
    const fallback = () => {
      const groups = store.all();
      return selectOnlyGroup && groups.length === 1
        ? Promise.resolve(groups[0])
        : pickGroup(store, 'Choose the tab group');
    };
    const node = args.find(isNode);
    if (node && (node.kind === 'group' || node.kind === 'member')) {
      return store.get(node.groupId) ?? fallback();
    }

    // editor/title/context normally sends a resource URI followed by an editor context.
    // A webview may have a synthetic URI or no URI at all. Handle the index even then,
    // including context delivered inside an array.
    const flattened = args.flatMap((value) => Array.isArray(value) ? value : [value]);
    const resource = flattened.find((value): value is vscode.Uri => value instanceof vscode.Uri);
    const resourceGroup = resource && store.groupOf(resource.toString());
    if (resourceGroup) return resourceGroup;
    const editor = flattened.find((value): value is { groupId?: number; editorIndex: number } =>
      !!value && typeof value === 'object' && 'editorIndex' in value &&
      typeof value.editorIndex === 'number' && Number.isInteger(value.editorIndex) && value.editorIndex >= 0);
    const groupForTab = (tab: vscode.Tab): Group | undefined => {
      const id = controller.headers.groupIdForTab(tab);
      if (id) return store.get(id);
      const uri = tabUri(tab);
      return uri ? store.groupOf(uri.toString()) : undefined;
    };

    if (editor) {
      // Workbench groupId is opaque and cannot be mapped to TabGroup.viewColumn
      // through the public API. Resolve only if all possible indexed tabs agree.
      const candidates = vscode.window.tabGroups.all
        .map((pane) => pane.tabs[editor.editorIndex])
        .filter((tab): tab is vscode.Tab => !!tab);
      const matches = candidates.map(groupForTab);
      const first = matches[0];
      if (first && matches.every((group) => group?.id === first.id)) return first;
      return fallback();
    }

    // An explicit but unresolved context must not accidentally target another
    // active group (especially for Ungroup / Close Group).
    if (resource || flattened.some((value) => value !== undefined && value !== null)) return fallback();
    return controller.activeGroup() ?? fallback();
  };

  const newGroup = async (uris: string[]) => {
    if (!uris.length) {
      void vscode.window.showInformationMessage('Open a file tab first, then group it.');
      return;
    }
    // Like Chrome: the group exists immediately; naming it is optional.
    const res = await editGroupPicker({ title: 'New tab group', name: '', color: store.nextColor() });
    if (res && !('action' in res)) controller.createGroup(uris, res);
  };

  const edit = async (g: Group, withActions = true) => {
    const actions: PickerAction[] = withActions
      ? [
          { id: 'toggle', label: g.collapsed ? '$(unfold) Expand group' : '$(fold) Collapse group' },
          { id: 'save', label: '$(save) Save group' },
          { id: 'ungroup', label: '$(ungroup-by-ref-type) Ungroup' },
          { id: 'close', label: '$(close-all) Close group' },
        ]
      : [];
    const res = await editGroupPicker({ title: withActions ? 'Edit tab group' : 'Name your new tab group', name: g.name, color: g.color, actions });
    if (!res) return;
    if ('action' in res) {
      if (res.action === 'toggle') await controller.toggle(g.id);
      if (res.action === 'save') save(g);
      if (res.action === 'ungroup') await controller.ungroup(g.id);
      if (res.action === 'close') await controller.closeGroup(g.id);
      return;
    }
    controller.headers.unsuppress(g.id);
    store.update(g.id, { name: res.name, color: res.color });
  };

  const save = (g: Group) => {
    store.saveSnapshot(g.id);
    void vscode.window.showInformationMessage(`Saved "${displayName(g)}" (${g.members.length} tabs). Restore it from Saved Groups.`);
  };

  const withGroup = (fn: (g: Group) => unknown, selectOnlyGroup = false) => async (...args: unknown[]) => {
    const g = await targetGroup(args, selectOnlyGroup);
    if (g) await fn(g);
  };

  const showFiles = async (g: Group) => {
      const items = g.members.map((uri) => {
        const resource = vscode.Uri.parse(uri);
        const label = resource.path.split('/').pop() || resource.path;
        const parent = vscode.workspace.asRelativePath(resource).split('/').slice(0,-1).join('/');
        return { label, description: [controller.isMemberVisible(g.id,uri) ? 'Open' : 'Hidden', parent].filter(Boolean).join(' · '), uri };
      });
      const choice = await vscode.window.showQuickPick(items, {
        title: `Tabs in ${displayName(g)} (${items.length})`,
        placeHolder: 'Choose a file to open without expanding the group',
        matchOnDescription: true,
      });
      if (choice) await controller.openMember(g.id, choice.uri);
  };

  const reg = vscode.commands.registerCommand;
  return [
    reg('tabNest.addTabToNewGroup', (arg?: unknown, sel?: unknown) => newGroup(targetUris(arg, sel))),

    reg('tabNest.addTabToGroup', async (arg?: unknown, sel?: unknown) => {
      const uris = targetUris(arg, sel);
      if (!uris.length) return;
      const choice = await pickGroup(store, 'Add tab to group', true);
      if (choice === 'new') await newGroup(uris);
      else if (choice) await controller.addToGroup(choice.id, uris);
    }),

    reg('tabNest.removeTabFromGroup', async (arg?: unknown, sel?: unknown) => {
      const uris = targetUris(arg, sel).filter((u) => store.groupOf(u));
      if (!uris.length) {
        void vscode.window.showInformationMessage('This tab is not in a group.');
        return;
      }
      await controller.removeFromGroup(uris);
    }),

    reg('tabNest.tabsInGroup', withGroup(showFiles, true)),
    reg('tabNest.editGroup', withGroup((g) => edit(g))),
    reg('tabNest.toggleCollapse', withGroup((g) => controller.toggle(g.id))),
    reg('tabNest.toggleHeader', async (id: unknown) => { if (typeof id === 'string' && store.get(id)) await controller.toggle(id); }),
    reg('tabNest.collapseOthers', withGroup(async (g) => {
      await controller.expand(g.id, false);
      await controller.collapseAll(g.id);
    })),
    reg('tabNest.collapseAll', () => controller.collapseAll()),
    reg('tabNest.expandAll', () => controller.expandAll()),
    reg('tabNest.ungroup', withGroup((g) => controller.ungroup(g.id))),
    reg('tabNest.closeGroup', withGroup((g) => controller.closeGroup(g.id))),
    reg('tabNest.saveGroup', withGroup(save)),

    // Keyboard tab cycling skips header tabs: they aren't editors, and landing on one must not toggle it.
    reg('tabNest.nextEditorSkipHeader', () => skipHeaders(controller, 'workbench.action.nextEditor')),
    reg('tabNest.previousEditorSkipHeader', () => skipHeaders(controller, 'workbench.action.previousEditor')),

    reg('tabNest.switchGroup', () => switchGroup(store, controller, newGroup, edit, targetUris, showFiles, save)),
    reg('tabNest.manageGroups', () => switchGroup(store, controller, newGroup, edit, targetUris, showFiles, save)),
    reg('tabNest.toggleDisplayMode', async () => {
      const settings = vscode.workspace.getConfiguration('tabNest');
      const current = settings.get<string>('displayMode','compact');
      // Honor workspace overrides when present, otherwise switch the user setting.
      const inspected = settings.inspect<string>('displayMode');
      const target = inspected?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
      await settings.update('displayMode',current === 'compact' ? 'classic' : 'compact',target);
    }),

    reg('tabNest.openTab', async (n: Node) => {
      if (n.kind === 'member' && store.get(n.groupId)?.collapsed) await controller.expand(n.groupId, false);
      if ('uri' in n) await vscode.commands.executeCommand('vscode.open', vscode.Uri.parse(n.uri), { preview: false });
    }),

    reg('tabNest.restoreSaved', async (n?: Node) => {
      const snap = n?.kind === 'saved' ? saved.saved(n.savedId) : undefined;
      if (snap) await controller.restoreSaved(snap);
    }),

    reg('tabNest.deleteSaved', async (n?: Node) => {
      const snap = n?.kind === 'saved' ? saved.saved(n.savedId) : undefined;
      if (!snap) return;
      const ok = await vscode.window.showWarningMessage(`Delete saved group "${displayName(snap)}"?`, { modal: true }, 'Delete');
      if (ok) store.deleteSaved(snap.id);
    }),

    reg('tabNest.resetAll', async () => {
      if (!store.all().length) return;
      const ok = await vscode.window.showWarningMessage(
        'Ungroup all tabs? Hidden tabs of collapsed groups are reopened. Saved groups are kept.',
        { modal: true },
        'Ungroup All',
      );
      if (ok) await controller.ungroupAll();
    }),
  ];
}

function skipHeaders(controller: Controller, command: string): Promise<void> {
  return controller.quietly(async () => {
    const total = vscode.window.tabGroups.all.reduce((n, g) => n + g.tabs.length, 0);
    for (let i = 0; i < total; i++) {
      await vscode.commands.executeCommand(command);
      const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
      if (!tab || !isHeaderTab(tab)) return;
    }
  });
}

async function pickGroup(store: GroupStore, title: string): Promise<Group | undefined>;
async function pickGroup(store: GroupStore, title: string, allowNew: true): Promise<Group | 'new' | undefined>;
async function pickGroup(store: GroupStore, title: string, allowNew = false): Promise<Group | 'new' | undefined> {
  type Item = vscode.QuickPickItem & { group?: Group; isNew?: boolean };
  const items: Item[] = store.all().map((g) => ({ label: `${COLOR_EMOJI[g.color]}  ${displayName(g)}`, description: describe(g), group: g }));
  if (allowNew) items.unshift({ label: '$(add)  New group…', isNew: true });
  if (!items.length) {
    void vscode.window.showInformationMessage('No tab groups yet.');
    return undefined;
  }
  const pick = await vscode.window.showQuickPick(items, { title, placeHolder: 'Choose a group' });
  return pick?.isNew ? 'new' : pick?.group;
}

async function switchGroup(
  store: GroupStore,
  controller: Controller,
  newGroup: (uris: string[]) => Promise<void>,
  edit: (g: Group) => Promise<void>,
  targetUris: () => string[],
  showFiles: (g: Group) => Promise<void>,
  save: (g: Group) => void,
): Promise<void> {
  type Item = vscode.QuickPickItem & { group?: Group; isNew?: boolean };
  const btn = {
    files: { iconPath: new vscode.ThemeIcon('list-unordered'), tooltip: 'Tabs in group' },
    edit: { iconPath: new vscode.ThemeIcon('edit'), tooltip: 'Edit name & color; more actions' },
    fold: { iconPath: new vscode.ThemeIcon('fold'), tooltip: 'Collapse group' },
    unfold: { iconPath: new vscode.ThemeIcon('unfold'), tooltip: 'Expand group' },
    save: { iconPath: new vscode.ThemeIcon('save'), tooltip: 'Save group' },
    ungroup: { iconPath: new vscode.ThemeIcon('ungroup-by-ref-type'), tooltip: 'Ungroup' },
    close: { iconPath: new vscode.ThemeIcon('close-all'), tooltip: 'Close group' },
  };
  const active = controller.activeGroup();
  const build = (): Item[] => [
    ...store.all().map((g) => ({
      label: `${COLOR_EMOJI[g.color]}  ${displayName(g)}`,
      description: describe(g) + (g.id === active?.id ? ' · current' : ''),
      group: g,
      buttons: [btn.files, g.collapsed ? btn.unfold : btn.fold, btn.edit, btn.save, btn.ungroup, btn.close],
    })),
    { label: '', kind: vscode.QuickPickItemKind.Separator },
    { label: '$(add)  Add current tab to a new group', isNew: true },
  ];

  const qp = vscode.window.createQuickPick<Item>();
  qp.title = 'TabNest — Manage Groups';
  qp.placeholder = 'Jump to a group (Enter) · use buttons for files and actions';
  qp.items = build();
  let hidden = false;
  qp.onDidTriggerItemButton(async (e) => {
    const g = e.item.group && store.get(e.item.group.id);
    if (!g || qp.busy) return;
    if (e.button === btn.files) { qp.hide(); await showFiles(g); return; }
    if (e.button === btn.edit) {
      qp.hide();
      await edit(g);
      return;
    }
    qp.busy = true;
    try {
      if (e.button === btn.fold || e.button === btn.unfold) await controller.toggle(g.id);
      if (e.button === btn.save) save(g);
      if (e.button === btn.ungroup) await controller.ungroup(g.id);
      if (e.button === btn.close) await controller.closeGroup(g.id);
      if (!hidden) qp.items = build();
    } finally { if (!hidden) qp.busy = false; }
  });
  qp.onDidAccept(async () => {
    const item = qp.selectedItems[0];
    qp.hide();
    if (item?.isNew) await newGroup(targetUris());
    else if (item?.group) await controller.focusGroup(item.group.id);
  });
  qp.onDidHide(() => { hidden = true; qp.dispose(); });
  qp.show();
}

function describe(g: Group): string {
  const hidden = hiddenMembers(g).length;
  return `${g.members.length} tab${g.members.length === 1 ? '' : 's'} · ${g.collapsed ? `${hidden} hidden` : 'expanded'}`;
}
