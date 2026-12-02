export const GROUP_COLORS = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'] as const;
export type GroupColor = (typeof GROUP_COLORS)[number];

export const COLOR_EMOJI: Record<GroupColor, string> = {
  grey: '⚫',
  blue: '🔵',
  red: '🔴',
  yellow: '🟡',
  green: '🟢',
  pink: '🩷',
  purple: '🟣',
  cyan: '🩵',
  orange: '🟠',
};

/** A named, colored set of editor tabs. Members are URI strings; a URI belongs to at most one group. */
export interface Group {
  id: string;
  name: string;
  color: GroupColor;
  collapsed: boolean;
  members: string[];
  /** When collapsed, these members are intentionally visible. Missing means fully collapsed (v1 migration). */
  visibleMembers?: string[];
  /** VS Code editor group (split) column the group lives in. */
  viewColumn: number;
  lastActive?: string;
  pinnedMembers?: string[];
  /** Logical position of a hidden group among real tabs; no placeholder needed. */
  anchor?: GroupAnchor;
}

export interface SavedGroup {
  id: string;
  name: string;
  color: GroupColor;
  uris: string[];
  savedAt: number;
}

export function displayName(g: { name: string }): string {
  return g.name.trim() || 'Untitled group';
}

export function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// A partially expanded group stays in collapsed mode until its header is clicked.
export function visibleMembers(g: Group): string[] {
  return g.collapsed ? g.members.filter((uri) => g.visibleMembers?.includes(uri)) : [...g.members];
}
export function hiddenMembers(g: Group): string[] {
  const visible = new Set(visibleMembers(g));
  return g.members.filter((uri) => !visible.has(uri));
}
export interface SessionFocus { uri: string; viewColumn: number }

export interface GroupAnchor { before?: string; after?: string; index: number }
