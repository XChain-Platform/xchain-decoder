// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// A node answer is only trusted once its header hashes to the hash it was asked for, and
// a body is only stored once no transaction repeats in it (repeating the tail keeps the
// merkle root). The parse loop below runs with the real connector and block decoder, so
// only the RPC transport and the database are stand-ins.

const assert = require('assert')
const bitcoin = require('bitcoinjs-lib')
const BlockchainConnector = require('../../src/chain/blockchain_connector')
const XChainDecoder = require('../../src/XChainDecoder')
const { ingestNextBlock } = require('../../src/XChainDecoder/block_ingest.js')

function makeTx(tag){
    const tx = new bitcoin.Transaction()
    tx.version = 2
    tx.addInput(Buffer.alloc(32, tag), 0)
    tx.addOutput(Buffer.from([0x51]), 1000n)
    return tx
}

function makeBlock(txs, nonce, headerTxs = txs){
    const block = new bitcoin.Block()
    block.version = 2
    block.prevHash = Buffer.alloc(32, 0x07)
    block.merkleRoot = bitcoin.Block.calculateMerkleRoot(headerTxs)
    block.timestamp = 1700000000
    block.bits = 0x207fffff
    block.nonce = nonce
    block.transactions = txs
    return { hash: block.getId(), hex: block.toHex() }
}

const TXS = [1, 2, 3, 4, 5, 6].map(makeTx)
const REQUESTED = makeBlock(TXS.slice(0, 3), 1)
const SIBLING = makeBlock(TXS.slice(3), 2)

function connectorAnswering(answers){
    const connector = new BlockchainConnector('127.0.0.1', 0, 'user', 'pass')
    connector.rpcCallWithTimeoutRetry = async ({ method }) => answers[method]
    return connector
}

function harness(answers, network = 'bitcoin-regtest'){
    const decoder = new XChainDecoder(network, null, null, null, null, null, '127.0.0.1', 0, 'u', 'p', false)
    const calls = { begin: 0, stored: [], sleep: 0 }
    decoder.connector = connectorAnswering(answers)
    decoder.sleep = async () => { calls.sleep++ }
    decoder.blockchainInfoLastBlock = 8
    decoder.startBlockIndex = 8
    decoder.db = {
        beginTransaction: async () => { calls.begin++ },
        endTransaction: async () => {},
        getLastBlockIndex: async () => 7,
        getLastTxIndex: async () => 0,
        getBlockByIndex: async () => null,
        insertBlock: async (row) => { calls.stored.push(row.block_hash); return false },
    }
    const loop = { lastProcessedBlockIndex: 7, lastProcessedTxIndex: 0, blocksQuantity: 0, blocksCount: 0 }
    return { decoder, calls, pass: () => ingestNextBlock.call(decoder, loop) }
}

describe('requested block hash integrity', function () {
    it('returns a fetch retry when the fetched header hashes to another id', async function () {
        const answers = { getblockhash: REQUESTED.hash, getblock: SIBLING.hex }
        const { decoder, calls, pass } = harness(answers)
        assert.strictEqual(await pass(), 'continue')
        assert.deepStrictEqual(calls, { begin: 0, stored: [], sleep: 1 })
        assert.strictEqual(decoder._fetchErrorCount, 1)
        assert.strictEqual(decoder._auxPowParseErrorCount, 0, 'a wrong block is no AuxPoW strip fault')
        assert.strictEqual(decoder.connector.rpcErrors, 1)

        answers.getblock = REQUESTED.hex
        await pass()
        assert.deepStrictEqual(calls.stored, [REQUESTED.hash], 'the right body goes on to storage')
        assert.strictEqual(decoder._fetchErrorCount, 0)
    })

    it('raises the stall counter on the fifth wrong answer and never stores one', async function () {
        const { decoder, calls, pass } = harness({ getblockhash: REQUESTED.hash, getblock: SIBLING.hex })
        for (let i = 0; i < 6; i++) assert.strictEqual(await pass(), 'continue')
        assert.strictEqual(decoder.parseErrors, 1)
        assert.deepStrictEqual(calls.stored, [])
    })

    it('refuses the wrong header on both AuxPoW fetch paths without an escalation tag', async function () {
        const connector = connectorAnswering({
            getblockheader: SIBLING.hex.slice(0, 160), getblock: SIBLING.hex,
        })
        for (const method of ['getBlockWithoutAuxPow', 'getBlockReassembled']){
            await assert.rejects(() => connector[method](REQUESTED.hash), (err) => {
                assert.match(err.message, /answered with another block: requested /)
                assert.strictEqual(err.auxPowParseFailure, undefined)
                return true
            })
        }
    })

    it('accepts a requested hash in either letter case', async function () {
        const connector = connectorAnswering({ getblock: REQUESTED.hex })
        assert.strictEqual(await connector.getBlock(REQUESTED.hash.toUpperCase()), REQUESTED.hex)
    })
})

describe('a body that repeats its tail under an unchanged merkle root', function () {
    const cases = [
        ['the last of three transactions', TXS.slice(0, 3), [TXS[2]]],
        ['the last two of six transactions', TXS, TXS.slice(4)],
    ]
    for (const [label, txs, repeated] of cases){
        it('is refused before a database transaction opens: ' + label, async function () {
            const honest = makeBlock(txs, 9)
            const mutated = makeBlock([...txs, ...repeated], 9, txs)
            assert.strictEqual(mutated.hash, honest.hash, 'the header, and so the block hash, is the same')
            assert.ok(Buffer.from(bitcoin.Block.calculateMerkleRoot([...txs, ...repeated]))
                .equals(Buffer.from(bitcoin.Block.calculateMerkleRoot(txs))), 'the merkle root is the same')

            const answers = { getblockhash: honest.hash, getblock: mutated.hex }
            const { decoder, calls, pass } = harness(answers)
            assert.strictEqual(await pass(), 'continue')
            assert.strictEqual(calls.begin, 0)
            assert.deepStrictEqual(calls.stored, [])
            assert.strictEqual(decoder.parseErrors, 1)

            answers.getblock = honest.hex
            await pass()
            assert.deepStrictEqual(calls.stored, [honest.hash])
        })
    }
})
