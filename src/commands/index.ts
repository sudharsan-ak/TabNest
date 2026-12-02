import * as vscode from 'vscode';
import type { GroupStore } from '../model/GroupStore.ts';
import { COLOR_EMOJI, displayName, hiddenMembers, type Group } from '../model/types.ts';
import type { Controller } from '../controller.ts';
import { isNode, type Node, type SavedTree } from '../sidebar/GroupTree.ts';
import { editGroupPicker, type PickerAction } from '../ui/editGroupPicker.ts';
import { allTabs, isHeaderTab, tabUri } from '../tabs/tabs.ts';

export function registerCommands(store: GroupStore, controller: Controller, saved: SavedTree): vscode.Disposable[] {
  /** Retain the actual editor order, not the sequence in which tabs were selected. */
  const orderedUris = (uris: readonly string[]): string[] => {
    const wanted = new Set(uris);
    const ordered = allTabs().flatMap(t => {
      const uri = tabUri(t)?.toString();
      return uri && wanted.delete(uri) ? [uri] : [];
    });
    return [...ordered, ...wanted];
  };

  /** The editor title menu can supply only one URI and an opaque editor context.
   * Also accept URI arrays (including explicit programmatic calls) and tree selections. */
  const targetUris = (...args: unknown[]): string[] => {
    const arrays = args.filter(Array.isArray);
    const nodes = arrays.find(a => a.length && a.every(isNode)) as Node[] | undefined;
    if (nodes) return orderedUris(nodes.flatMap(n => n.kind === 'member' || n.kind === 'ungrouped' ? [n.uri] : []));
    const selection = arrays.find(a => a.length && a.every(u => u instanceof vscode.Uri)) as vscode.Uri[] | undefined;
    if (selection) return orderedUris(selection.map(u => u.toString()));
    const node = args.find(isNode);
    if (node) return node.kind === 'member' || node.kind === 'ungrouped' ? [node.uri] : [];
    const resources = args.filter((a): a is vscode.Uri => a instanceof vscode.Uri);
    if (resources.length) return orderedUris(resources.map(u => u.toString()));
    // Never treat a synthetic webview or an unresolved explicit context as the active file.
    if (args.some(a => a !== undefined && a !== null)) return [];
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    const uri = tab && tabUri(tab);
    return uri ? [uri.toString()] : [];
  };

  /** A native checkbox picker is the safe fallback when the selected tab URIs
   * aren't provided by the workbench. Only explicitly checked files are changed. */
  const pickTabs = async (initial: readonly string[] = [], groupedOnly = false): Promise<string[] | undefined> => {
    type Item = vscode.QuickPickItem & { uri: string };
    const items: Item[] = [];
    const seen = new Set<string>();
    for (const tab of allTabs()) {
      const resource = tabUri(tab);
      if (!resource) continue;
      const uri = resource.toString();
      const group = store.groupOf(uri);
      if (seen.has(uri) || (groupedOnly && !group)) continue;
      seen.add(uri);
      items.push({
        label: tab.label,
        description: [group ? displayName(group) : 'Ungrouped', vscode.workspace.asRelativePath(resource)].join(' · '),
        uri,
        picked: initial.includes(uri),
      });
    }
    if (!items.length) {
      void vscode.window.showInformationMessage(groupedOnly ? 'No grouped file tabs are open.' : 'No file tabs are open.');
      return undefined;
    }
    const choice = await vscode.window.showQuickPick(items, {
      title: groupedOnly ? 'Select tabs to remove from groups' : 'Select tabs to group',
      placeHolder: 'Check the files to include, then press Enter',
      canPickMany: true,
      matchOnDescription: true,
    });
    return choice ? orderedUris(choice.map(item => item.uri)) : undefined;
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
    if (res && !('action' in res)) {
      const stillOpen = new Set(allTabs().map(t => tabUri(t)?.toString()));
      const available = orderedUris(uris.filter(u => stillOpen.has(u)));
      if (available.length) controller.createGroup(available, res);
      else void vscode.window.showInformationMessage('The selected files are no longer open.');
    }
  };

  const edit = async (g: Group, withActions = true) => {
    const actions: PickerAction[] = withActions
      ? [
          { id: 'toggle', label: g.collapsed ? '$(unfold) Expand group' : '$(fold) Collapse group' },
          store.isSaved(g.id) ? { id: 'unsave', label: '$(check) Unsave Group' } : { id: 'save', label: '$(bookmark) Save Group' },
          { id: 'ungroup', label: '$(ungroup-by-ref-type) Ungroup' },
          { id: 'close', label: '$(close-all) Close group' },
        ]
      : [];
    const res = await editGroupPicker({ title: withActions ? 'Edit tab group' : 'Name your new tab group', name: g.name, color: g.color, actions });
    if (!res) return;
    if ('action' in res) {
      if (res.action === 'toggle') await controller.toggle(g.id);
      if (res.action === 'save') save(g);
      if (res.action === 'unsave') unsave(g);
      if (res.action === 'ungroup') await controller.ungroup(g.id);
      if (res.action === 'close') await controller.closeGroup(g.id);
      return;
    }
    controller.headers.unsuppress(g.id);
    store.update(g.id, { name: res.name, color: res.color });
  };

  const save = (g: Group) => {
    if (!store.get(g.id) || store.isSaved(g.id)) return;
    store.saveSnapshot(g.id);
  };

  const unsave = (g: Group) => {
    if (store.isSaved(g.id)) store.deleteSaved(g.id);
  };

  const toggleSaved = (g: Group) => {
    if (store.isSaved(g.id)) unsave(g);
    else save(g);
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

  const addToGroup = async (uris: string[]) => {
    if (!uris.length) return;
    const choice = await pickGroup(store, 'Add tabs to group', true);
    if (choice === 'new') await newGroup(uris);
    else if (choice) {
      const stillOpen = new Set(allTabs().map(t => tabUri(t)?.toString()));
      const available = orderedUris(uris.filter(u => stillOpen.has(u)));
      if (available.length) await controller.addToGroup(choice.id, available);
      else void vscode.window.showInformationMessage('The selected files are no longer open.');
    }
  };

  const removeFromGroup = async (uris: string[]) => {
    const members = uris.filter(u => store.groupOf(u));
    if (!members.length) {
      void vscode.window.showInformationMessage('The selected tabs are not in a group.');
      return;
    }
    await controller.removeFromGroup(members);
  };

  const bulk = async (args: unknown[], action: (uris: string[]) => Promise<void>, groupedOnly = false) => {
    const supplied = targetUris(...args);
    const selected = supplied.length > 1 ? supplied : await pickTabs(supplied, groupedOnly);
    if (selected?.length) await action(selected);
  };

  const selectTabsToGroup = async () => {
    const selected = await pickTabs(targetUris());
    if (selected?.length) await addToGroup(selected);
  };

  const reg = vscode.commands.registerCommand;
  return [
    reg('tabNest.addTabToNewGroup', (...args: unknown[]) => newGroup(targetUris(...args))),
    reg('tabNest.addTabToGroup', (...args: unknown[]) => addToGroup(targetUris(...args))),
    reg('tabNest.removeTabFromGroup', (...args: unknown[]) => removeFromGroup(targetUris(...args))),
    reg('tabNest.addSelectedTabsToNewGroup', (...args: unknown[]) => bulk(args, newGroup)),
    reg('tabNest.addSelectedTabsToGroup', (...args: unknown[]) => bulk(args, addToGroup)),
    reg('tabNest.removeSelectedTabsFromGroup', (...args: unknown[]) => bulk(args, removeFromGroup, true)),
    reg('tabNest.selectTabsToGroup', selectTabsToGroup),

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
    reg('tabNest.unsaveGroup', withGroup(unsave)),
    reg('tabNest.toggleSavedGroup', withGroup(toggleSaved)),

    // Keyboard tab cycling skips header tabs: they aren't editors, and landing on one must not toggle it.
    reg('tabNest.nextEditorSkipHeader', () => skipHeaders(controller, 'workbench.action.nextEditor')),
    reg('tabNest.previousEditorSkipHeader', () => skipHeaders(controller, 'workbench.action.previousEditor')),

    reg('tabNest.switchGroup', () => switchGroup(store, controller, newGroup, edit, targetUris, showFiles, toggleSaved, selectTabsToGroup)),
    reg('tabNest.manageGroups', () => switchGroup(store, controller, newGroup, edit, targetUris, showFiles, toggleSaved, selectTabsToGroup)),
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
  toggleSaved: (g: Group) => void,
  selectTabsToGroup: () => Promise<void>,
): Promise<void> {
  type Item = vscode.QuickPickItem & { group?: Group; isNew?: boolean; isBulk?: boolean };
  const btn = {
    files: { iconPath: new vscode.ThemeIcon('list-unordered'), tooltip: 'Tabs in group' },
    edit: { iconPath: new vscode.ThemeIcon('edit'), tooltip: 'Edit name & color; more actions' },
    fold: { iconPath: new vscode.ThemeIcon('fold'), tooltip: 'Collapse group' },
    unfold: { iconPath: new vscode.ThemeIcon('unfold'), tooltip: 'Expand group' },
    save: { iconPath: new vscode.ThemeIcon('bookmark'), tooltip: 'Save Group' },
    unsave: { iconPath: new vscode.ThemeIcon('check'), tooltip: 'Unsave Group' },
    ungroup: { iconPath: new vscode.ThemeIcon('ungroup-by-ref-type'), tooltip: 'Ungroup' },
    close: { iconPath: new vscode.ThemeIcon('close-all'), tooltip: 'Close group' },
  };
  const active = controller.activeGroup();
  const build = (): Item[] => [
    ...store.all().map((g) => ({
      label: `${COLOR_EMOJI[g.color]}  ${displayName(g)}`,
      description: describe(g) + (g.id === active?.id ? ' · current' : ''),
      group: g,
      buttons: [btn.files, g.collapsed ? btn.unfold : btn.fold, btn.edit, store.isSaved(g.id) ? btn.unsave : btn.save, btn.ungroup, btn.close],
    })),
    { label: '', kind: vscode.QuickPickItemKind.Separator },
    { label: '$(add)  Add current tab to a new group', isNew: true },
    { label: '$(checklist)  Select tabs to group…', isBulk: true },
  ];

  const qp = vscode.window.createQuickPick<Item>();
  qp.title = 'TabNest - Manage Groups';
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
      if (e.button === btn.save && !store.isSaved(g.id)) toggleSaved(g);
      if (e.button === btn.unsave && store.isSaved(g.id)) toggleSaved(g);
      if (e.button === btn.ungroup) await controller.ungroup(g.id);
      if (e.button === btn.close) await controller.closeGroup(g.id);
      if (!hidden) qp.items = build();
    } finally { if (!hidden) qp.busy = false; }
  });
  qp.onDidAccept(async () => {
    const item = qp.selectedItems[0];
    qp.hide();
    if (item?.isBulk) await selectTabsToGroup();
    else if (item?.isNew) await newGroup(targetUris());
    else if (item?.group) await controller.focusGroup(item.group.id);
  });
  qp.onDidHide(() => { hidden = true; qp.dispose(); });
  qp.show();
}

function describe(g: Group): string {
  const hidden = hiddenMembers(g).length;
  return `${g.members.length} tab${g.members.length === 1 ? '' : 's'} · ${g.collapsed ? `${hidden} hidden` : 'expanded'}`;
}
