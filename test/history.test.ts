import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PromptHistory } from '../src/history.ts';

test('what you typed comes back in the next run, oldest first', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ark-history-'));
  assert.deepEqual(new PromptHistory(dir).load(), []);
  const history = new PromptHistory(dir);
  history.add('assign track 1 to a synth pad');
  history.add('/play 5');
  history.add('a line\nwith a newline');
  history.add('   ');
  assert.deepEqual(new PromptHistory(dir).load(), ['assign track 1 to a synth pad', '/play 5', 'a line\nwith a newline']);
});

test('it keeps the last 100 and trims the file as it grows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ark-history-'));
  const history = new PromptHistory(dir);
  for (let i = 1; i <= 1001; i++) history.add(`message ${i}`);
  const loaded = new PromptHistory(dir).load();
  assert.equal(loaded.length, 100);
  assert.equal(loaded.at(-1), 'message 1001');
  assert.equal(readFileSync(join(dir, 'history'), 'utf8').split('\n').filter(Boolean).length, 100);
});
