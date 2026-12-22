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
const crypto = require('crypto')
const { ingestNextBlock } = require('../../src/XChainDecoder/block_ingest.js')

const HEADER_HEX = '00'.repeat(80)
const HEADER_HASH = crypto.createHash('sha256').update(crypto.createHash('sha256')
    .update(Buffer.from(HEADER_HEX, 'hex')).digest()).digest().reverse().toString('hex')

function makeLoop(){
    return {
        lastProcessedBlockIndex: 0,
        lastProcessedTxIndex: 0,
        blocksQuantity: 0,
        blocksCount: 0,
        transactionsCount: 0,
        validTransactionsCount: 0,
        outputCount: 0,
    }
}

describe('header-only block fetch retry', function () {
    it('retries before opening a database transaction when getblock returns only a header', async function () {
        const calls = { decode: 0, begin: 0, insert: 0, rollback: 0, sleep: 0 }
        const decoder = {
            blockchainInfoLastBlock: 1,
            startBlockIndex: 1,
            synced: true,
            mempoolInterval: null,
            parseErrors: 0,
            connector: { getBlockHash: async () => HEADER_HASH },
            fetchBlockHex: async () => HEADER_HEX,
            xchainBlockDecoder: {
                blockFromHex: () => {
                    calls.decode++
                    return { prevHash: Buffer.alloc(32), timestamp: 1 }
                },
            },
            db: {
                beginTransaction: async () => { calls.begin++ },
                insertBlock: async () => { calls.insert++; return true },
                endTransaction: async () => { calls.rollback++ },
                getLastBlockIndex: async () => 0,
                getLastTxIndex: async () => 0,
            },
            sleep: async () => { calls.sleep++ },
        }

        const result = await ingestNextBlock.call(decoder, makeLoop())

        assert.strictEqual(result, 'continue')
        assert.deepStrictEqual(calls, { decode: 1, begin: 0, insert: 0, rollback: 1, sleep: 1 })
        assert.strictEqual(decoder.parseErrors, 1)
    })
})
