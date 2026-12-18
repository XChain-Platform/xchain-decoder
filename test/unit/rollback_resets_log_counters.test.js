// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

const assert = require('assert')
const fs = require('fs')
const path = require('path')
const { rederiveAfterRollback, resetAfterRollback, leaveReorgHaltPark, parkOrRethrow } = require('../../src/XChainDecoder/sync_loop.js')

// A rolled-back parse pass must not leak its in-memory counts into the next
// pass: the commit log line describes the block that actually committed.

function dirtyLoop() {
  return {
    lastProcessedBlockIndex: 500, lastProcessedTxIndex: 9999, blocksQuantity: 7,
    blocksCount: 36, transactionsCount: 120, validTransactionsCount: 234, outputCount: 88,
    mempoolPruneHashes: ['stale']
  }
}

function stubThis(logs) {
  return {
    startBlockIndex: 0,
    blockchainInfoLastBlock: 100,
    sleep: async () => {},
    log: (m) => logs.push(m),
    logWarn: () => {},
    parkOnReorgHalt: () => {},
    resumeFromReorgHaltPark: async () => true,
    db: {
      getLastBlockIndex: async () => 42,
      getLastTxIndex: async () => 1000,
      commitTransaction: async () => true,
      purgeExpiredDispensers: async () => 0,
      readRolledBackAboveTip: async () => 0
    }
  }
}

function assertZeroed(loop) {
  for (const k of ['blocksQuantity', 'blocksCount', 'transactionsCount', 'validTransactionsCount', 'outputCount']) {
    assert.strictEqual(loop[k], 0, k)
  }
  assert.strictEqual(loop.mempoolPruneHashes, null, 'mempoolPruneHashes')
}

describe('rollback zeroes the loop log counters', () => {
  it('resetAfterRollback zeroes all counters and re-derives the cursors', async () => {
    const loop = dirtyLoop()
    await resetAfterRollback.call(stubThis([]), loop)
    assertZeroed(loop)
    assert.strictEqual(loop.lastProcessedBlockIndex, 42)
    assert.strictEqual(loop.lastProcessedTxIndex, 1000)
  })

  it('rederiveAfterRollback resets without adding a retry pause', async () => {
    const loop = dirtyLoop()
    const decoder = stubThis([])
    let slept = false
    let releasedAbove = null
    decoder.sleep = async () => { slept = true }
    decoder.mempoolTxids = new Set(['returned-by-reorg'])
    decoder.mempoolLastReconcileAt = 123
    decoder.mempoolDb = {
      releaseConfirmedMempoolTransactionsAbove: (height) => { releasedAbove = height }
    }
    await rederiveAfterRollback.call(decoder, loop)
    assertZeroed(loop)
    assert.strictEqual(loop.lastProcessedBlockIndex, 42)
    assert.strictEqual(loop.lastProcessedTxIndex, 1000)
    assert.strictEqual(slept, false)
    assert.strictEqual(releasedAbove, 42)
    assert.strictEqual(decoder.mempoolTxids, null)
    assert.strictEqual(decoder.mempoolLastReconcileAt, 0)
  })
})

describe('rollback parking zeroes the loop log counters', () => {
  it('leaveReorgHaltPark zeroes all counters on resume', async () => {
    const loop = dirtyLoop()
    await leaveReorgHaltPark.call(stubThis([]), loop)
    assertZeroed(loop)
    assert.strictEqual(loop.lastProcessedTxIndex, 1000)
  })

  it('parkOrRethrow zeroes all counters when parking on a halt', async () => {
    const loop = dirtyLoop()
    await parkOrRethrow.call(stubThis([]), Object.assign(new Error('halt'), { reorgHalt: true, resetOnly: true }), loop)
    assertZeroed(loop)
  })
})

describe('rollback counter invariants', () => {
  it('a block parsed after a rollback starts its counts from zero', async () => {
    const loop = dirtyLoop()
    await resetAfterRollback.call(stubThis([]), loop)
    loop.blocksCount += 1
    loop.validTransactionsCount += 13
    assert.strictEqual(loop.blocksCount, 1)
    assert.strictEqual(loop.validTransactionsCount, 13)
  })

  it('keeps rollback cursor re-derivation in the shared helper', () => {
    const sourceDir = path.join(__dirname, '../../src/XChainDecoder')
    const hits = fs.readdirSync(sourceDir)
      .filter((name) => name.endsWith('.js'))
      .flatMap((name) => {
        const source = fs.readFileSync(path.join(sourceDir, name), 'utf8')
        return source.includes('getLastTxIndex(') ? [name] : []
      })
      .sort()
    assert.deepStrictEqual(hits, ['startup.js', 'sync_loop.js'])
  })
})
