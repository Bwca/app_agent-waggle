/**
 * @fileoverview Unit tests for withPerTurnCost (server/services/
 * providers/claude.js). Confirmed against the real CLI: a persistent
 * stream-json process reports `total_cost_usd` as a running total for the
 * whole process, not per turn, so it has to be converted before anything
 * records it as one turn's cost.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeProvider, sessionCostSoFar, withPerTurnCost } from '../../server/services/providers/claude.js';

describe('withPerTurnCost', () => {
  test('converts the running total into each turn\'s own cost', () => {
    const proc = { costSoFar: 0 };
    const costs = [12.01, 12.33, 13.36].map((total) => withPerTurnCost(proc, { type: 'result', total_cost_usd: total }).total_cost_usd);
    assert.deepEqual(costs.map((c) => Number(c.toFixed(2))), [12.01, 0.32, 1.03]);
    assert.equal(proc.costSoFar, 13.36);
  });

  test('an errored turn that spent nothing costs 0, not the running total again', () => {
    const proc = { costSoFar: 13.73 };
    assert.equal(withPerTurnCost(proc, { type: 'result', is_error: true, total_cost_usd: 13.73 }).total_cost_usd, 0);
  });

  test('leaves non-result and uncosted events untouched', () => {
    const proc = { costSoFar: 5 };
    const assistant = { type: 'assistant', message: {} };
    assert.equal(withPerTurnCost(proc, assistant), assistant);
    const uncosted = { type: 'result', result: 'x' };
    assert.equal(withPerTurnCost(proc, uncosted), uncosted);
    assert.equal(proc.costSoFar, 5);
  });

  test('a total below the baseline means the CLI counted from 0, so it is all this turn\'s', () => {
    const proc = { costSoFar: 72 };
    assert.equal(withPerTurnCost(proc, { type: 'result', total_cost_usd: 0.5 }).total_cost_usd, 0.5);
    assert.equal(proc.costSoFar, 0.5);
  });
});

describe('resumed sessions', () => {
  const ID = '1e6deab2-e6f1-4324-9b0f-2b7729c49cc0';
  let configDir;
  const writeSession = (lines) => {
    configDir = mkdtempSync(join(tmpdir(), 'cost-state-'));
    mkdirSync(join(configDir, 'projects', '-work'), { recursive: true });
    writeFileSync(join(configDir, 'projects', '-work', `${ID}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    process.env.CLAUDE_CONFIG_DIR = configDir;
  };
  const cleanup = () => {
    delete process.env.CLAUDE_CONFIG_DIR;
    rmSync(configDir, { recursive: true, force: true });
  };
  const costState = (total) => ({ type: 'cost-state', sessionId: ID, totalCostUSD: total, modelUsage: {} });
  const filler = (n) => ({ type: 'user', message: { content: `ünïcode ${'x'.repeat(n)}` } });

  test('reads the last cost-state of the session, across chunk boundaries', () => {
    writeSession([costState(1.5), filler(300), costState(72.0004), filler(500), { type: 'last-prompt' }]);
    try {
      assert.equal(sessionCostSoFar(ID), 72.0004);
      assert.equal(sessionCostSoFar(ID, { chunkSize: 7 }), 72.0004);
    } finally { cleanup(); }
  });

  test('a session with no cost-state, or no session at all, starts from 0', () => {
    writeSession([filler(10)]);
    try {
      assert.equal(sessionCostSoFar(ID), 0);
      assert.equal(sessionCostSoFar('00000000-0000-0000-0000-000000000000'), 0);
    } finally { cleanup(); }
  });

  test('a resumed process\'s first turn costs only what it added to the restored total', () => {
    // The real numbers: a $0.0041413 turn, then a resumed process reporting $0.00586296.
    writeSession([costState(0.0041413)]);
    try {
      const state = claudeProvider.createProcessState({ id: 'a', workingDir: '/work', resumeId: ID }, { write: () => {} });
      const cost = withPerTurnCost(state, { type: 'result', total_cost_usd: 0.0058629599999999995 }).total_cost_usd;
      assert.equal(Number(cost.toFixed(8)), 0.00172166);
      const fresh = claudeProvider.createProcessState({ id: 'b', workingDir: '/work' }, { write: () => {} });
      assert.equal(fresh.costSoFar, 0);
    } finally { cleanup(); }
  });
});
