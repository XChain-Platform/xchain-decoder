/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 *********************************************************************/

'use strict';

const assert = require('assert');
const sinon = require('sinon');
const { createMempoolMethods } = require('../../src/api');
const XChainDecoder = require('../../src/XChainDecoder');

let clock;
let previousTtl;

async function servesStaleSnapshotAndRetries(){
    const firstRow = { tx_hash: 'aa', source: 'alice', data: 'first', first_seen: 11 };
    const partialRow = { tx_hash: 'cc', source: 'carol', data: 'partial', first_seen: 33 };
    const recoveredRow = { tx_hash: 'bb', source: 'bob', data: 'second', first_seen: 22 };
    const getRows = sinon.stub();
    getRows.onCall(0).resolves([firstRow]);
    getRows.onCall(1).resolves([partialRow]);
    getRows.onCall(2).resolves([recoveredRow]);
    const getTotal = sinon.stub();
    getTotal.onCall(0).resolves(7);
    getTotal.onCall(1).rejects(new Error('count failed'));
    getTotal.onCall(2).resolves(8);
    const decoder = {
        nodeMempoolTxCount: 12,
        nodeMempoolUpdatedAt: 900,
        mempoolDb: {
            getMempoolTransactions: getRows,
            getMempoolTransactionCount: getTotal
        }
    };
    const getmempool = createMempoolMethods(decoder).getmempool;

    const fresh = await getmempool({ limit: 500 });
    assert.strictEqual(fresh.stale, false);
    assert.strictEqual(fresh.read_ok_at, 1000);
    assert.strictEqual(fresh.total, 7);
    assert.strictEqual(fresh.rows[0].tx_hash, 'aa');

    clock.tick(5000);
    const failed = await getmempool({ limit: 500 });
    assert.strictEqual(failed.stale, true);
    assert.strictEqual(failed.read_ok_at, 1000);
    assert.strictEqual(failed.total, 7);
    assert.strictEqual(failed.rows[0].tx_hash, 'aa');

    const backedOff = await getmempool({ limit: 500 });
    assert.strictEqual(getRows.callCount, 2);
    assert.strictEqual(getTotal.callCount, 2);
    assert.strictEqual(backedOff.stale, true);

    clock.tick(1000);
    const recovered = await getmempool({ limit: 500 });
    assert.strictEqual(getRows.callCount, 3);
    assert.strictEqual(getTotal.callCount, 3);
    assert.strictEqual(recovered.stale, false);
    assert.strictEqual(recovered.read_ok_at, 7000);
    assert.strictEqual(recovered.total, 8);
    assert.strictEqual(recovered.rows[0].tx_hash, 'bb');
}

async function reportsStaleEmptyFallback(){
    const getRows = sinon.stub().rejects(new Error('read failed'));
    const decoder = {
        nodeMempoolTxCount: -1,
        nodeMempoolUpdatedAt: null,
        mempoolDb: {
            getMempoolTransactions: getRows,
            getMempoolTransactionCount: sinon.stub().resolves(0)
        }
    };
    const getmempool = createMempoolMethods(decoder).getmempool;

    const result = await getmempool({ limit: 500 });
    assert.strictEqual(result.stale, true);
    assert.strictEqual(result.read_ok_at, null);
    assert.strictEqual(result.total, 0);
    assert.deepStrictEqual(result.rows, []);

    await getmempool({ limit: 500 });
    assert.strictEqual(getRows.callCount, 1);
    clock.tick(1000);
    await getmempool({ limit: 500 });
    assert.strictEqual(getRows.callCount, 2);
}

async function sharesConcurrentRefresh(){
    let releaseRows;
    const rowsReady = new Promise(resolve => { releaseRows = resolve; });
    const getRows = sinon.stub().returns(rowsReady);
    const getTotal = sinon.stub().resolves(1);
    const getmempool = createMempoolMethods({
        nodeMempoolTxCount: 1,
        nodeMempoolUpdatedAt: 1000,
        mempoolDb: { getMempoolTransactions: getRows, getMempoolTransactionCount: getTotal }
    }).getmempool;

    const first = getmempool({ limit: 500 });
    const second = getmempool({ limit: 500 });
    assert.strictEqual(getRows.callCount, 1, 'concurrent callers share the in-flight row read');
    releaseRows([{ tx_hash: 'aa', source: 'alice', data: 'first', first_seen: 11 }]);
    const replies = await Promise.all([first, second]);
    assert.strictEqual(getTotal.callCount, 1, 'concurrent callers share the in-flight count read');
    assert.deepStrictEqual(replies.map(reply => reply.rows[0].tx_hash), ['aa', 'aa']);
}

async function runTwoNullParsePolls(nodeTxid, parsedTxid, ins){
    const decoder = new XChainDecoder(
        'litecoin-regtest', 'h', '0', 'db', 'u', 'p', 'h', '0', 'u', 'p', false, null
    );
    const stored = new Map();
    let fetched = 0;
    let parseCalls = 0;
    decoder.mempoolDb = {
        getAllOpenDispenserAddresses: async () => new Set(),
        deleteAndCompareTxsNotInList: async (list) => {
            const remaining = list.filter(hash => !stored.has(hash));
            list.length = 0;
            remaining.forEach(hash => list.push(hash));
            return { transactionsDeleted: 0 };
        },
        insertMempoolTransaction: async (row) => { stored.set(row.hash, row); return true; }
    };
    decoder.connector = {
        getRawMempool: async () => [nodeTxid],
        getRawTransactions: async (chunk) => { fetched += chunk.length; return chunk.map(() => 'hex'); }
    };
    decoder.xchainBlockDecoder = {
        transactionFromHex: () => ({ ins, getId: () => parsedTxid })
    };
    decoder.parseTransaction = async () => { parseCalls++; return null; };

    await decoder.updateMempool();
    await decoder.updateMempool();
    return { decoder, fetched, parseCalls, stored };
}

async function storesNullParseAsSeenOnlyAfterTxidCheck(){
    for (const ins of [[], [{}]]) {
        const result = await runTwoNullParsePolls('listed-txid', 'listed-txid', ins);
        assert.strictEqual(result.fetched, 1, 'a blank seen-set row must prevent a second fetch');
        assert.deepStrictEqual(result.stored.get('listed-txid'), {
            hash: 'listed-txid', source: null, destination: null, amount: null,
            fee: 0, data: '', raw_data: null
        });
    }

    const mismatch = await runTwoNullParsePolls('listed-txid', 'different-txid', []);
    assert.strictEqual(mismatch.stored.size, 0, 'a txid mismatch must not write a seen-set row');
    assert.strictEqual(mismatch.parseCalls, 0, 'a txid mismatch must not reach parsing');
    assert.strictEqual(mismatch.decoder.parseErrors, 2, 'each mismatched poll must be counted');
}

describe('getmempool stale reads', function () {
    beforeEach(function () {
        previousTtl = process.env.GETMEMPOOL_CACHE_MS;
        process.env.GETMEMPOOL_CACHE_MS = '5000';
        clock = sinon.useFakeTimers({ now: 1000, toFake: ['Date'] });
        sinon.stub(console, 'error');
    });

    afterEach(function () {
        clock.restore();
        sinon.restore();
        if (previousTtl === undefined) delete process.env.GETMEMPOOL_CACHE_MS;
        else process.env.GETMEMPOOL_CACHE_MS = previousTtl;
    });

    it('serves the last good snapshot as stale and retries immediately after a failed refresh', servesStaleSnapshotAndRetries);
    it('reports a stale empty fallback when the first read fails without a prior good timestamp', reportsStaleEmptyFallback);
    it('shares one database refresh across concurrent callers', sharesConcurrentRefresh);
    it('stores null parses as seen only after their txid matches', storesNullParseAsSeenOnlyAfterTxidCheck);
});
