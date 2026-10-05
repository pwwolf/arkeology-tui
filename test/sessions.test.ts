import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sessionName } from '../src/sessions.ts';

test('a session by its name, its file name or its path', () => {
  assert.equal(sessionName('2026-10-02-121316'), '2026-10-02-121316');
  assert.equal(sessionName('2026-10-02-121316.sqlite'), '2026-10-02-121316');
  assert.equal(sessionName('/Users/me/.ark-tui/sessions/2026-10-02-121316.sqlite'), '2026-10-02-121316');
  assert.equal(sessionName('Funky Acid Jam'), 'funky-acid-jam');
});
