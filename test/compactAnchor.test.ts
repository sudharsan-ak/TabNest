import { test } from 'node:test';
import assert from 'node:assert/strict';
import { placeGroupAtAnchor } from '../src/model/ordering.ts';

const items = [
  {key:'pin',uri:'pin',pinned:true},
  {key:'a',uri:'a'},
  {key:'b',uri:'b'},
  {key:'x',uri:'x',group:'g'},
  {key:'y',uri:'y',group:'g'},
];
const current = items.map(t=>t.key);
test('compact block returns between surviving neighbors without disturbing pinned tabs',()=>{
  assert.deepEqual(placeGroupAtAnchor(items,current,'g',{before:'a',after:'b',index:1}),['pin','a','x','y','b']);
});
test('compact block falls back to surviving neighbor or slot',()=>{
  assert.deepEqual(placeGroupAtAnchor(items,current,'g',{before:'a',after:'missing',index:0}),['pin','a','x','y','b']);
  assert.deepEqual(placeGroupAtAnchor(items,current,'g',{before:'missing',index:0}),['pin','x','y','a','b']);
});
