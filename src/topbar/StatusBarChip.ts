import * as vscode from 'vscode';
import type { GroupStore } from '../model/GroupStore.ts';
import { displayName, hiddenMembers, type Group } from '../model/types.ts';
import { config } from '../config.ts';

/** Classic: active group picker. Compact: one direct toggle per group. */
export class StatusBarChip implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem('tabNest.current', vscode.StatusBarAlignment.Left, 100);
  private readonly groupItems = new Map<string, vscode.StatusBarItem>();
  private groupOrder: string[] = [];
  // Equal priorities prevent other extensions' integer priorities from splitting the block.
  private static readonly GROUP_PRIORITY = 100.125;

  private readonly store: GroupStore;
  private readonly activeGroup: () => Group | undefined;

  constructor(store: GroupStore, activeGroup: () => Group | undefined) {
    this.store = store;
    this.activeGroup = activeGroup;
    this.item.name = 'Tab Groups';
    this.item.command = 'tabNest.switchGroup';
    this.update();
  }

  update(): void {
    const groups = this.store.all();
    if (config().compact && groups.length) {
      // VS Code hides editor-title actions when no editor is open. Keep the manager
      // reachable from the status bar in that case, even if every group is collapsed.
      if (vscode.window.tabGroups.all.some(pane => pane.tabs.length > 0)) {
        this.item.hide();
      } else {
        this.item.text = '$(layers)';
        this.item.color = undefined;
        this.item.tooltip = 'TabNest: Manage Groups';
        this.item.show();
      }
      const order = groups.map(g => g.id);
      const surviving = this.groupOrder.filter(id => order.includes(id));
      const expected = [...surviving, ...order.filter(id => !surviving.includes(id))];
      // Same-priority items from one extension keep their insertion order. Rebuild
      // only when the relative order actually changes, not on ordinary focus events.
      if (expected.some((id,i) => id !== order[i])) {
        for (const item of this.groupItems.values()) item.dispose();
        this.groupItems.clear();
      }
      for (const [id, item] of this.groupItems) {
        if (!order.includes(id)) { item.dispose(); this.groupItems.delete(id); }
      }
      this.groupOrder = order;
      groups.forEach(g => {
        let item = this.groupItems.get(g.id);
        if (!item) {
          item = vscode.window.createStatusBarItem(`tabNest.group.${g.id}`, vscode.StatusBarAlignment.Left, StatusBarChip.GROUP_PRIORITY);
          this.groupItems.set(g.id, item);
        }
        const hidden = hiddenMembers(g).length;
        const name = displayName(g);
        item.name = `TabNest: ${name}`;
        item.text = `$(${g.collapsed ? 'chevron-right' : 'chevron-down'}) ${name}${g.collapsed ? ` (${hidden})` : ''}`;
        item.color = new vscode.ThemeColor(`tabNest.${g.color}`);
        item.command = {command:'tabNest.toggleHeader', title:g.collapsed ? 'Expand group' : 'Collapse group', arguments:[g.id]};
        item.tooltip = [
          `${name} · ${g.members.length} files · ${hidden} hidden`,
          ...g.members.map(uri => `${g.collapsed && !g.visibleMembers?.includes(uri) ? '[Hidden] ' : ''}${vscode.Uri.parse(uri).path.split('/').pop()}`),
          '',
          `Click to ${g.collapsed ? 'expand' : 'collapse'} · use the editor toolbar to manage groups`,
        ].join('\n');
        item.show();
      });
      return;
    }
    for (const item of this.groupItems.values()) item.dispose();
    this.groupItems.clear();
    this.groupOrder = [];
    const g = this.activeGroup();
    if (g && !config().compact) {
      this.item.text = `$(circle-large-filled) ${displayName(g)}${g.collapsed ? ' (collapsed)' : ''}`;
      this.item.color = new vscode.ThemeColor(`tabNest.${g.color}`);
      this.item.tooltip = `Tab group "${displayName(g)}" · ${g.members.length} tabs\nClick to switch groups`;
    } else {
      this.item.text = groups.length ? `$(layers) ${groups.length}` : '$(layers)';
      this.item.color = undefined;
      this.item.tooltip = 'Tab Groups · click to manage groups';
    }
    this.item.show();
  }

  dispose(): void {
    this.item.dispose();
    for (const item of this.groupItems.values()) item.dispose();
    this.groupItems.clear();
  }
}
