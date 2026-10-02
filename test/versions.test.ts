import assert from 'node:assert/strict';
import { test } from 'node:test';
import { undoPoint, versionLabel, versionTree } from '../src/versions.ts';

test('undo forks from the entry before the last message', () => {
  const entries = [
    { id: 1, kind: 'pi.system' },
    { id: 2, kind: 'pi.user' },
    { id: 3, kind: 'pi.assistant' },
    { id: 4, kind: 'pi.user' },
    { id: 5, kind: 'pi.assistant' },
    { id: 6, kind: 'pi.tool-result' },
  ];
  assert.equal(undoPoint(entries), 3);
  assert.equal(undoPoint(entries.slice(0, 3)), 1);
  // The first message: nothing before it, so undo starts afresh.
  assert.equal(undoPoint(entries.slice(1, 3)), 'start');
  assert.equal(undoPoint([{ id: 1, kind: 'pi.system' }]), undefined);
});

test('labels number versions by age and add their names', () => {
  assert.equal(versionLabel(9, [0, 9, 4], {}), 'v3');
  assert.equal(versionLabel(4, [0, 9, 4], { 4: 'darker chorus' }), 'v2 darker chorus');
});

test('the tree: forks under their parents, empty undo leftovers hidden', () => {
  const versions = [
    { id: 0, ownMessages: ['make a pad', 'add drums', 'add a snare roll'] },
    { id: 5, parent: { conversationId: 0, at: 20 }, ownMessages: ['make the chords minor'] },
    // Left by /undo with nothing written in it, and not current: hidden.
    { id: 7, parent: { conversationId: 0, at: 30 }, ownMessages: [] },
    { id: 8, parent: { conversationId: 0, at: 25 }, ownMessages: [] },
  ];
  const state = { current: 8, names: { 5: 'darker' }, undoneFrom: { 7: 0, 8: 7 } };
  assert.deepEqual(
    versionTree(versions, state).map((v) => [v.depth, v.label, v.description, v.current]),
    [
      [0, 'v1', '3 messages · last: add a snare roll', false],
      [1, 'v2 darker', 'fork of v1 · 1 message · last: make the chords minor', false],
      [1, 'v4', 'undo of v1, 2 steps back', true],
    ],
  );
});
