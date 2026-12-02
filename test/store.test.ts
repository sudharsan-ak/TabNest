import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GroupStore, type StateStorage } from '../src/model/GroupStore.ts';

const mem = (): StateStorage & { data: Map<string, unknown> } => {
  const data = new Map<string, unknown>();
  return { data, get: (k) => data.get(k) as never, update: async (k, v) => void data.set(k, structuredClone(v)) };
};

test('create, add, move membership between groups', () => {
  const s = new GroupStore(mem(), mem());
  const a = s.create({ name: 'A', color: 'blue', uris: ['u1', 'u2'], viewColumn: 1 });
  const b = s.create({ name: 'B', color: s.nextColor(), uris: ['u3'], viewColumn: 1 });
  assert.equal(b.color, 'grey');
  s.addMembers(b.id, ['u1'], 0);
  assert.deepEqual(s.get(a.id)?.members, ['u2']);
  assert.deepEqual(s.get(b.id)?.members, ['u1', 'u3']);
  assert.equal(s.groupOf('u1')?.id, b.id);
});

test('emptied groups are deleted', () => {
  const s = new GroupStore(mem(), mem());
  const a = s.create({ name: 'A', color: 'blue', uris: ['u1'], viewColumn: 1 });
  s.removeMembers(['u1']);
  assert.equal(s.get(a.id), undefined);
});

test('state persists and saved snapshots survive ungroup', async () => {
  const ws = mem();
  const gl = mem();
  const s = new GroupStore(ws, gl);
  const a = s.create({ name: 'API', color: 'red', uris: ['u1', 'u2'], viewColumn: 2 });
  s.update(a.id, { collapsed: true });
  s.saveSnapshot(a.id);
  s.remove(a.id);

  await s.flush();
  const reloaded = new GroupStore(ws, gl);
  assert.equal(reloaded.all().length, 0);
  assert.deepEqual(reloaded.savedGroups().map((x) => [x.name, x.uris]), [['API', ['u1', 'u2']]]);
});

test('replaceUri follows renames and group move reorders', () => {
  const s = new GroupStore(mem(), mem());
  const a = s.create({ name: 'A', color: 'blue', uris: ['u1'], viewColumn: 1 });
  const b = s.create({ name: 'B', color: 'red', uris: ['u2'], viewColumn: 1 });
  s.replaceUri('u1', 'u1-renamed');
  assert.deepEqual(s.get(a.id)?.members, ['u1-renamed']);
  s.move(b.id, a.id);
  assert.deepEqual(s.all().map((g) => g.name), ['B', 'A']);
});

test('restore puts snapshotted groups back in place, taking their URIs back', () => {
  const s = new GroupStore(mem(), mem());
  const a = s.create({ name: 'A', color: 'blue', uris: ['u1', 'u2'], viewColumn: 1 });
  const b = s.create({ name: 'B', color: 'red', uris: ['u3'], viewColumn: 2 });
  s.create({ name: 'C', color: 'green', uris: ['u4'], viewColumn: 1 });
  s.update(b.id, { collapsed: true });
  const snaps = s.snapshot([a.id, b.id]);
  s.remove(a.id);
  s.remove(b.id);
  const d = s.create({ name: 'D', color: 'pink', uris: ['u2', 'u5'], viewColumn: 1 });

  const restored = s.restore(snaps);
  assert.deepEqual(restored.map((g) => g.name), ['A', 'B']);
  assert.deepEqual(s.all().map((g) => g.name), ['A', 'B', 'C', 'D']);
  assert.deepEqual(s.get(a.id)?.members, ['u1', 'u2']);
  assert.deepEqual(s.get(d.id)?.members, ['u5']);
  assert.equal(s.get(b.id)?.collapsed, true);
  assert.equal(s.get(b.id)?.viewColumn, 2);
});

test('restore skips ids in use again and empty snapshots', () => {
  const s = new GroupStore(mem(), mem());
  const a = s.create({ name: 'A', color: 'blue', uris: ['u1'], viewColumn: 1 });
  const snaps = s.snapshot([a.id, 'missing']);
  assert.equal(snaps.length, 1);
  assert.deepEqual(s.restore(snaps), []);
  s.remove(a.id);
  assert.deepEqual(s.restore([{ group: { ...snaps[0].group, members: [] }, index: 0 }]), []);
  assert.equal(s.all().length, 0);
});

test('workspace restoration keeps expanded and collapsed groups and active member', async () => {
  const ws = mem();
  const s = new GroupStore(ws);
  const a = s.create({name:'Expanded',color:'blue',uris:['a','b'],viewColumn:1});
  const b = s.create({name:'Collapsed',color:'green',uris:['c'],viewColumn:2});
  s.rememberActive(a.id,'b');
  s.update(b.id,{collapsed:true,pinnedMembers:['c']});
  s.saveSnapshot(b.id);
  await s.flush();
  const restored = new GroupStore(ws);
  assert.deepEqual(restored.all().map(g => [g.name,g.collapsed,g.members,g.viewColumn]), [['Expanded',false,['a','b'],1],['Collapsed',true,['c'],2]]);
  assert.equal(restored.get(a.id)?.lastActive,'b');
  assert.deepEqual(restored.get(b.id)?.pinnedMembers,['c']);
  assert.equal(new GroupStore(mem()).savedGroups().length,0);
  assert.equal(restored.savedGroups().length,1);
});

test('partial visibility survives reload and keeps membership on close', async () => {
  const ws = mem();
  const s = new GroupStore(ws);
  const g = s.create({name:'Partial',color:'yellow',uris:['a','b','c'],viewColumn:1});
  s.update(g.id,{collapsed:true});
  s.setVisibleMembers(g.id,['b','b','not-a-member']);
  s.rememberFocus('b',1);
  await s.flush();
  const restored = new GroupStore(ws);
  assert.deepEqual(restored.get(g.id)?.visibleMembers,['b']);
  assert.equal(restored.get(g.id)?.collapsed,true);
  assert.deepEqual(restored.sessionFocus(),{uri:'b',viewColumn:1});
  restored.setVisibleMembers(g.id,[]);
  assert.deepEqual(restored.get(g.id)?.members,['a','b','c']);
  restored.setVisibleMembers(g.id,['b']);
  restored.replaceUri('b','renamed');
  assert.deepEqual(restored.get(g.id)?.visibleMembers,['renamed']);
  assert.equal(restored.sessionFocus()?.uri,'renamed');
  restored.removeMembers(['renamed']);
  assert.deepEqual(restored.get(g.id)?.visibleMembers,[]);
  restored.update(g.id,{collapsed:false});
  assert.equal(restored.get(g.id)?.visibleMembers,undefined);
});

test('saved group follows live changes and unsaving leaves the group intact', async () => {
  const ws = mem();
  const s = new GroupStore(ws);
  const g = s.create({name:'A',color:'blue',uris:['a','b'],viewColumn:1});
  assert.equal(s.isSaved(g.id),false);
  s.saveSnapshot(g.id);
  assert.equal(s.isSaved(g.id),true);
  s.update(g.id,{name:'B',color:'green'});
  s.addMembers(g.id,['c']);
  s.removeMembers(['a']);
  s.replaceUri('b','renamed');
  assert.deepEqual(s.savedGroups().map(x=>[x.name,x.color,x.uris]),[['B','green',['renamed','c']]]);
  await s.flush();
  const reloaded = new GroupStore(ws);
  assert.equal(reloaded.isSaved(g.id),true);
  reloaded.deleteSaved(g.id);
  assert.equal(reloaded.isSaved(g.id),false);
  assert.deepEqual(reloaded.get(g.id)?.members,['renamed','c']);
  await reloaded.flush();
  assert.equal(new GroupStore(ws).isSaved(g.id),false);
});

test('closing or fully ungrouping a saved group retains its last nonempty snapshot', () => {
  const s = new GroupStore(mem());
  const g = s.create({name:'A',color:'yellow',uris:['a','b'],viewColumn:1});
  s.saveSnapshot(g.id);
  s.addMembers(g.id,['c']);
  s.removeMembers(['a','b','c']);
  assert.equal(s.get(g.id),undefined);
  assert.deepEqual(s.savedGroups()[0].uris,['a','b','c']);
});
