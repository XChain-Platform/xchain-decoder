// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

'use strict'

const assert = require('assert')
const sinon = require('sinon')
const XChainDecoder = require('../../src/XChainDecoder')
const Database = require('../../src/db.js')
const { createMempoolMethods } = require('../../src/api')
const { MEMPOOL_BATCH_SIZE, positiveInterval } = require('../../src/XChainDecoder/constants.js')

function buildMempoolDb(calls, stored, failInsertFor){
    return {
        getAllOpenDispenserAddresses: async () => {
            calls.openDispenserReads++
            return new Set()
        },
        deleteAndCompareTxsNotInList: async (txids) => {
            calls.reconciles++
            const snapshot = new Set(txids)
            for (const hash of Array.from(stored)) {
                if (!snapshot.has(hash)) stored.delete(hash)
            }
            const arrivals = txids.filter((hash) => !stored.has(hash))
            txids.splice(0, txids.length, ...arrivals)
            return { transactionsDeleted: 0 }
        },
        deleteMempoolTransactions: async (txids) => {
            calls.deletes.push(txids.slice())
            let deleted = 0
            for (const hash of txids) {
                if (stored.delete(hash)) deleted++
            }
            return deleted
        },
        insertMempoolTransaction: async (row) => {
            calls.inserts.push(row.hash)
            if (failInsertFor.has(row.hash)) return false
            stored.add(row.hash)
            return true
        },
    }
}

function resetFastPollCalls(calls){
    calls.reconciles = 0
    calls.inserts.length = 0
    calls.deletes.length = 0
    calls.fetches.length = 0
    calls.openDispenserReads = 0
}

function buildFastPoll(nodeTxids){
    const decoder = new XChainDecoder(
        'bitcoin-regtest', 'h', '0', 'db', 'u', 'p', 'h', '0', 'u', 'p', false, null
    )
    const node = { txids: nodeTxids.slice() }
    const stored = new Set()
    const failInsertFor = new Set()
    const calls = {
        reconciles: 0,
        inserts: [],
        deletes: [],
        fetches: [],
        openDispenserReads: 0,
    }

    decoder.sleep = async () => {}
    decoder.connector = {
        getRawMempool: async () => node.txids.slice(),
        getRawTransactions: async (txids) => {
            calls.fetches.push(txids.slice())
            return txids.slice()
        },
    }
    decoder.xchainBlockDecoder = {
        transactionFromHex: (txid) => ({ ins: [], getId: () => txid }),
    }
    decoder.mempoolDb = buildMempoolDb(calls, stored, failInsertFor)

    const resetCalls = () => resetFastPollCalls(calls)
    return { decoder, node, stored, failInsertFor, calls, resetCalls }
}

describe('incremental mempool arrival polling', function () {
    this.timeout(0)

    it('inserts a new txid within one fast tick', async () => {
        const built = buildFastPoll(['old'])
        await built.decoder.updateMempool()
        built.resetCalls()

        built.node.txids.push('new')
        await built.decoder.updateMempool()

        assert.deepStrictEqual(built.calls.fetches, [['new']])
        assert.deepStrictEqual(built.calls.inserts, ['new'])
        assert.ok(built.stored.has('new'))
        assert.strictEqual(built.calls.reconciles, 0, 'the fast tick must not run the SQL anti-join')
    })

    it('does no inserts or deletes when the node snapshot is unchanged', async () => {
        const built = buildFastPoll(['old'])
        await built.decoder.updateMempool()
        built.resetCalls()

        await built.decoder.updateMempool()

        assert.deepStrictEqual(built.calls.fetches, [])
        assert.deepStrictEqual(built.calls.inserts, [])
        assert.deepStrictEqual(built.calls.deletes, [])
        assert.strictEqual(built.calls.openDispenserReads, 0)
        assert.strictEqual(built.calls.reconciles, 0)
    })
})

describe('incremental mempool snapshot scaling', function () {
    this.timeout(0)

    it('does no database work for an unchanged 110,000-id snapshot', async () => {
        const ids = Array.from({ length: 110000 }, (_, i) => i.toString(16).padStart(64, '0'))
        const built = buildFastPoll(ids)
        built.decoder.mempoolTxids = new Set(ids)
        built.decoder.mempoolLastReconcileAt = Date.now()

        await built.decoder.updateMempool()

        assert.deepStrictEqual(built.calls.fetches, [])
        assert.deepStrictEqual(built.calls.inserts, [])
        assert.deepStrictEqual(built.calls.deletes, [])
        assert.strictEqual(built.calls.openDispenserReads, 0)
        assert.strictEqual(built.calls.reconciles, 0)
        assert.strictEqual(built.decoder.mempoolTxids.size, ids.length)
    })

    it('fetches a flood of arrivals in bounded mempool batches', async () => {
        const ids = Array.from({ length: (2 * MEMPOOL_BATCH_SIZE) + 1 },
            (_, i) => i.toString(16).padStart(64, '0'))
        const built = buildFastPoll(ids)
        built.decoder.mempoolTxids = new Set()
        built.decoder.mempoolLastReconcileAt = Date.now()

        await built.decoder.updateMempool()

        assert.deepStrictEqual(built.calls.fetches.map((batch) => batch.length),
            [MEMPOOL_BATCH_SIZE, MEMPOOL_BATCH_SIZE, 1])
        assert.strictEqual(built.calls.inserts.length, ids.length)
        assert.strictEqual(built.stored.size, ids.length)
    })
})

describe('incremental mempool serialization and departures', function () {
    this.timeout(0)

    it('shares one in-flight cycle across concurrent tick and reconcile attempts', async () => {
        const built = buildFastPoll([])
        let releaseRpc
        let rpcCalls = 0
        built.decoder.connector.getRawMempool = () => {
            rpcCalls++
            return new Promise((resolve) => { releaseRpc = resolve })
        }

        const first = built.decoder.updateMempool()
        await Promise.resolve()
        await built.decoder.updateMempool()

        assert.strictEqual(rpcCalls, 1)
        assert.strictEqual(built.decoder.mempoolBusy, true)
        releaseRpc([])
        await first
        assert.strictEqual(built.decoder.mempoolBusy, false)
    })

    it('deletes only a txid that left the node mempool', async () => {
        const built = buildFastPoll(['keep', 'drop'])
        await built.decoder.updateMempool()
        built.resetCalls()

        built.node.txids = ['keep']
        await built.decoder.updateMempool()

        assert.deepStrictEqual(built.calls.deletes, [['drop']])
        assert.ok(built.stored.has('keep'))
        assert.ok(!built.stored.has('drop'))
        assert.deepStrictEqual(built.calls.inserts, [])
    })
})

describe('incremental mempool retry polling', function () {
    this.timeout(0)

    it('retries a failed arrival on the next fast tick', async () => {
        const built = buildFastPoll(['old'])
        await built.decoder.updateMempool()
        built.resetCalls()

        built.failInsertFor.add('retry')
        built.node.txids.push('retry')
        await built.decoder.updateMempool()
        assert.ok(!built.stored.has('retry'))
        assert.ok(!built.decoder.mempoolTxids.has('retry'))

        built.failInsertFor.delete('retry')
        built.resetCalls()
        await built.decoder.updateMempool()
        assert.deepStrictEqual(built.calls.fetches, [['retry']])
        assert.ok(built.stored.has('retry'))
    })

    it('keeps the prior snapshot and retries a failed departure delete', async () => {
        const built = buildFastPoll(['drop'])
        await built.decoder.updateMempool()
        built.resetCalls()
        built.node.txids = []
        const realDelete = built.decoder.mempoolDb.deleteMempoolTransactions
        let attempts = 0
        built.decoder.mempoolDb.deleteMempoolTransactions = async (txids) => {
            attempts++
            if (attempts === 1) throw new Error('delete failed')
            return realDelete(txids)
        }

        await assert.rejects(built.decoder.updateMempool(), /delete failed/)
        assert.ok(built.decoder.mempoolTxids.has('drop'))
        assert.strictEqual(built.decoder.mempoolBusy, false)

        await built.decoder.updateMempool()
        assert.strictEqual(attempts, 2)
        assert.ok(!built.decoder.mempoolTxids.has('drop'))
        assert.ok(!built.stored.has('drop'))
    })
})

describe('incremental mempool reconciliation', function () {
    this.timeout(0)

    it('uses the reconciler to repair database drift missed by fast snapshots', async () => {
        const built = buildFastPoll(['old'])
        await built.decoder.updateMempool()
        built.resetCalls()

        built.node.txids.push('missed')
        await built.decoder.updateMempool()
        assert.ok(built.stored.has('missed'))
        assert.ok(built.decoder.mempoolTxids.has('missed'))

        // Model database drift after the fast tick. The in-memory set alone would
        // consider this tx unchanged, so only the full anti-join can rediscover it.
        built.stored.delete('missed')

        built.resetCalls()
        built.decoder.mempoolLastReconcileAt = 0
        await built.decoder.updateMempool()

        assert.strictEqual(built.calls.reconciles, 1)
        assert.deepStrictEqual(built.calls.fetches, [['missed']])
        assert.ok(built.stored.has('missed'))
    })

    it('anchors reconciliation cadence at pass start', async () => {
        const clock = sinon.useFakeTimers({ now: 1000, toFake: ['Date'] })
        try {
            const built = buildFastPoll([])
            const reconcile = built.decoder.mempoolDb.deleteAndCompareTxsNotInList
            let slowFirstPass = true
            built.decoder.mempoolDb.deleteAndCompareTxsNotInList = async (txids) => {
                const result = await reconcile(txids)
                if (slowFirstPass) {
                    slowFirstPass = false
                    clock.tick(2000)
                }
                return result
            }

            await built.decoder.updateMempool()
            assert.strictEqual(built.decoder.mempoolLastReconcileAt, 1000)
            built.resetCalls()

            clock.tick(58000)
            await built.decoder.updateMempool()
            assert.strictEqual(built.calls.reconciles, 1,
                'a slow pass must not skip the next 60-second reconciliation boundary')
        } finally {
            clock.restore()
        }
    })
})

describe('incremental mempool polling guards', function () {
    this.timeout(0)

    it('keeps the existing guard and skips a malformed getrawmempool answer', async () => {
        const built = buildFastPoll([])
        built.decoder.connector.getRawMempool = async () => 'not-an-array'

        await built.decoder.updateMempool()

        assert.strictEqual(built.calls.reconciles, 0)
        assert.deepStrictEqual(built.calls.inserts, [])
        assert.deepStrictEqual(built.calls.deletes, [])
        assert.strictEqual(built.decoder.mempoolTxids, null)
        assert.strictEqual(built.decoder.mempoolBusy, false)
    })

    it('does not start or continue a poll while parked on a reorg halt', async () => {
        const built = buildFastPoll([])
        let rpcCalls = 0
        built.decoder.connector.getRawMempool = async () => { rpcCalls++; return [] }
        built.decoder.mempoolInterval = setInterval(() => {}, 100000)

        built.decoder.parkOnReorgHalt('test halt', 10)
        await built.decoder.updateMempool()

        assert.strictEqual(built.decoder.mempoolInterval, null)
        assert.strictEqual(rpcCalls, 0)
    })
})

describe('mempool interval validation', function () {
    it('accepts scheduler-safe positive integers and rejects unsafe values', () => {
        assert.strictEqual(positiveInterval('60000', 5000), 60000)
        assert.strictEqual(positiveInterval(undefined, 5000), 5000)
        assert.strictEqual(positiveInterval('0', 5000), 5000)
        assert.strictEqual(positiveInterval('-1', 5000), 5000)
        assert.strictEqual(positiveInterval('1.5', 5000), 5000)
        assert.strictEqual(positiveInterval('2147483648', 5000), 5000)
        assert.strictEqual(positiveInterval('not-a-number', 5000), 5000)
    })
})

describe('incremental mempool database delete', function () {
    it('deletes only the supplied hashes and releases its connection', async () => {
        const db = new Database('127.0.0.1', 3306, 'xchain_btc_regtest', 'u', 'p')
        const queries = []
        let releases = 0
        db.pool = {
            getConnection: async () => ({
                query: async (sql, params) => {
                    queries.push({ sql, params })
                    return { affectedRows: 2 }
                },
                release: async () => { releases++ },
            }),
        }

        const deleted = await db.deleteMempoolTransactions(['drop-a', 'drop-b', 'drop-a'])

        assert.strictEqual(deleted, 2)
        assert.strictEqual(queries.length, 1)
        assert.match(queries[0].sql, /WHERE tx_hash IN \(\?,\?\)/)
        assert.deepStrictEqual(queries[0].params, ['drop-a', 'drop-b'])
        assert.strictEqual(releases, 1)
    })
})

describe('getmempool default cache cadence', function () {
    let previousTtl
    let clock

    beforeEach(() => {
        previousTtl = process.env.GETMEMPOOL_CACHE_MS
        delete process.env.GETMEMPOOL_CACHE_MS
        clock = sinon.useFakeTimers({ now: 1000, toFake: ['Date'] })
    })

    afterEach(() => {
        clock.restore()
        sinon.restore()
        if (previousTtl === undefined) delete process.env.GETMEMPOOL_CACHE_MS
        else process.env.GETMEMPOOL_CACHE_MS = previousTtl
    })

    it('keeps burst protection while refreshing after one second', async () => {
        let reads = 0
        const getmempool = createMempoolMethods({
            nodeMempoolTxCount: 1,
            nodeMempoolUpdatedAt: 1000,
            mempoolDb: {
                getMempoolTransactions: async () => { reads++; return [] },
                getMempoolTransactionCount: async () => 0,
            },
        }).getmempool

        await getmempool({})
        clock.tick(999)
        await getmempool({})
        assert.strictEqual(reads, 1, 'requests inside the one-second window share the snapshot')
        clock.tick(1)
        await getmempool({})
        assert.strictEqual(reads, 2, 'the default snapshot refreshes at one second')
    })
})
