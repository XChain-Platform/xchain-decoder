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
const sinon = require('sinon')
const bitcoin = require('bitcoinjs-lib')
const XChainDecoder = require('../../../src/XChainDecoder')

const PREV_HASH = Buffer.from('ab'.repeat(32), 'hex')
const ACTION = Buffer.from('SEND|0|TEST|1|destination')

function buildRepeatedMarkerTx(lane){
    const tx = new bitcoin.Transaction()
    tx.addInput(PREV_HASH, 0)
    const compiledAction = bitcoin.script.compile([ACTION])
    const redeemScript = bitcoin.script.compile([compiledAction])
    if(lane === 'p2wsh'){
        tx.ins[0].witness = [Buffer.alloc(72, 0x30), Buffer.alloc(33, 0x02), redeemScript]
    } else {
        tx.ins[0].script = bitcoin.script.compile([
            Buffer.alloc(72, 0x30), Buffer.alloc(33, 0x02), redeemScript,
        ])
    }
    for(let i = 0; i < 3; i++){
        tx.outs.push({
            script: bitcoin.script.compile([bitcoin.opcodes.OP_RETURN, Buffer.from([i])]),
            value: 0,
        })
    }
    return tx
}

function createDecoder(lane){
    const decoder = new XChainDecoder(
        'bitcoin-regtest', null, null, null, null, null,
        ['127', '0', '0', '1'].join('.'), 18443, 'rpc', 'rpc', false
    )
    decoder.getSourceFromOutput = sinon.stub().resolves(null)
    decoder.findFundingFeeOutputs = sinon.stub().resolves([])
    decoder.removeObfuscation = sinon.stub().resolves(Buffer.from('XCHN' + lane))
    return decoder
}

describe('chunk marker input extraction', function () {
    afterEach(() => sinon.restore())

    it('walks the P2WSH input lane once while preserving repeated-marker bytes', async function () {
        const decoder = createDecoder('p2wsh')
        const decompile = sinon.spy(bitcoin.script, 'decompile')

        const result = await decoder.parseTransaction(buildRepeatedMarkerTx('p2wsh'), new Set())

        assert.strictEqual(result.data.toString(), ACTION.toString())
        assert.strictEqual(result.rawData.toString(), ACTION.toString())
        assert.strictEqual(decompile.callCount, 5)
    })

    it('walks the P2SH input lane once while preserving repeated-marker bytes', async function () {
        const decoder = createDecoder('p2sh')
        const decompile = sinon.spy(bitcoin.script, 'decompile')

        const result = await decoder.parseTransaction(buildRepeatedMarkerTx('p2sh'), new Set())

        assert.strictEqual(result.data.toString(), ACTION.toString())
        assert.strictEqual(result.rawData.toString(), ACTION.toString())
        assert.strictEqual(decompile.callCount, 6)
    })
})
