// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// CARRIER_CHUNK_TEMPLATE_ACTIVATION: at and above it, P2SH/P2WSH chunks come only from
// inputs that reveal the encoder's carrier script, and an opcode in the data slot fails
// the transaction. Below it the legacy reader is pinned, truncation included.

const assert = require('assert')
const sinon = require('sinon')
const bitcoin = require('bitcoinjs-lib')
const XChainDecoder = require('../../../src/XChainDecoder')
const { CARRIER_CHUNK_TEMPLATE_ACTIVATION } = require('../../../src/protocol/constants/activation.js')

const SIG = Buffer.alloc(72, 0x30)
const KEY = Buffer.concat([Buffer.from([0x02]), Buffer.alloc(32, 0x44)])
const { OP_DROP, OP_DUP, OP_HASH160, OP_EQUALVERIFY, OP_CHECKSIG, OP_RETURN } = bitcoin.opcodes
const TAIL = Buffer.from(bitcoin.script.compile([OP_DROP, OP_DUP, OP_HASH160, Buffer.alloc(20, 0x55), OP_EQUALVERIFY, OP_CHECKSIG]))
const HEIGHT = 500

const PAYLOAD = Buffer.from(bitcoin.script.compile([Buffer.from('SEND|0|TEST|1|' + 'd'.repeat(60))]))
const ACTION = PAYLOAD.subarray(1)
const HEAD = PAYLOAD.subarray(0, 30), REST = PAYLOAD.subarray(30)
// A second multisig signature that happens to decompile to a leading push of 'junk'.
const PUSH_SHAPED_SIG = Buffer.from(bitcoin.script.compile([Buffer.from('junk'), Buffer.alloc(60, 1)]))

const carrierScript = (chunk) => Buffer.concat([Buffer.from(bitcoin.script.compile([chunk])), TAIL])
const reveal = (chunk) => [SIG, KEY, carrierScript(chunk)]
const rawReveal = (pushHex) => [SIG, KEY, Buffer.concat([Buffer.from(pushHex, 'hex'), TAIL])]
const multisigSpend = [Buffer.alloc(0), SIG, PUSH_SHAPED_SIG, Buffer.from('52ae', 'hex')]

function markerTx(lane, stacks){
    const tx = new bitcoin.Transaction()
    stacks.forEach((stack, i) => {
        tx.addInput(Buffer.alloc(32, 0x33), i)
        if (lane === 'p2wsh') tx.ins[i].witness = stack
        else tx.ins[i].script = bitcoin.script.compile(stack)
    })
    tx.addOutput(bitcoin.script.compile([OP_RETURN, Buffer.from('marker')]), 0n)
    return tx
}

async function parse(lane, stacks, height, network = 'bitcoin-regtest'){
    const decoder = new XChainDecoder(network, null, null, null, null, null, '127.0.0.1', 18443, 'rpc', 'rpc', false)
    decoder.removeObfuscation = sinon.stub().resolves(Buffer.from('XCHN' + lane))
    decoder.getSourceFromOutput = sinon.stub().resolves(null)
    decoder.findFundingFeeOutputs = sinon.stub().resolves([])
    return await decoder.parseTransaction(markerTx(lane, stacks), new Set(), null, height)
}

async function withRegtestHeight(height, run){
    const saved = CARRIER_CHUNK_TEMPLATE_ACTIVATION.BTC.regtest
    CARRIER_CHUNK_TEMPLATE_ACTIVATION.BTC.regtest = height
    try { return await run() } finally { CARRIER_CHUNK_TEMPLATE_ACTIVATION.BTC.regtest = saved }
}

const refused = (lane, index) => (err) => {
    assert.match(err.message, new RegExp('^' + lane.toUpperCase() + ' data extraction failed for input ' + index + ' of tx '))
    assert.strictEqual(err.deterministicParseFailure, true, 'quarantines at once, with no whole-block retry')
    return true
}

describe('chunk carrier template activation', function () {
    afterEach(() => sinon.restore())

    it('pins the activation map: unarmed on public networks, regtest at genesis', function () {
        const unarmed = { mainnet: null, testnet: null, regtest: 0 }
        assert.deepStrictEqual(CARRIER_CHUNK_TEMPLATE_ACTIVATION, { BTC: unarmed, LTC: unarmed, DOGE: unarmed })
    })

    for (const lane of ['p2sh', 'p2wsh']) {
        it(lane + ': rejects an opcode-valued carrier chunk when active', async function () {
            // OP_5 as compile() writes it, the raw one-byte push 01 05, OP_1NEGATE's byte, an empty push.
            for (const push of ['55', '0105', '0181', '00']){
                await assert.rejects(() => parse(lane, [reveal(HEAD), rawReveal(push)], HEIGHT), refused(lane, 1))
                await assert.rejects(() => parse(lane, [reveal(HEAD), rawReveal(push), reveal(REST)], HEIGHT), refused(lane, 1))
            }
        })

        it(lane + ': ignores a non-carrier multisig input when active', async function () {
            const result = await parse(lane, [reveal(HEAD), multisigSpend, reveal(REST)], HEIGHT)
            assert.ok(result.data.equals(ACTION))
            assert.strictEqual(result.rawData, null)
        })

        it(lane + ': preserves legacy chunk scanning when the gate is inactive', async function () {
            const dropped = await parse(lane, [reveal(PAYLOAD), rawReveal('0105')])
            assert.ok(dropped.data.equals(ACTION), 'the one-byte chunk is skipped without a failure')
            const mixed = await parse(lane, [reveal(PAYLOAD.subarray(0, -4)), multisigSpend])
            assert.ok(mixed.data.equals(Buffer.concat([ACTION.subarray(0, -4), Buffer.from('junk')])), 'the signature bytes land in the action')
        })

        it(lane + ': switches exactly at the activation height', async function () {
            await withRegtestHeight(HEIGHT, async () => {
                const stacks = [reveal(PAYLOAD), rawReveal('0105')]
                assert.ok((await parse(lane, stacks, HEIGHT - 1)).data.equals(ACTION))
                await assert.rejects(() => parse(lane, stacks, HEIGHT), refused(lane, 1))
            })
        })

        it(lane + ': stays on the legacy reader on public networks at any height', async function () {
            for (const network of ['bitcoin-mainnet', 'bitcoin-testnet', 'litecoin-mainnet']){
                const result = await parse(lane, [reveal(PAYLOAD), rawReveal('0105')], 9000000, network)
                assert.ok(result.data.equals(ACTION), network)
            }
        })

        it(lane + ': decodes an encoder-shaped reveal the same on both sides of the gate', async function () {
            for (const height of [undefined, HEIGHT]){
                const result = await parse(lane, [reveal(HEAD), reveal(REST)], height)
                assert.ok(result.data.equals(ACTION))
                assert.strictEqual(result.rawData, null)
            }
        })
    }
})
