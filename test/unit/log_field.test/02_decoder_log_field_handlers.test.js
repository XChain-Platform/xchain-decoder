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
 ********************************************************************/

'use strict'

const assert = require('assert')
const { logger } = require('../../../src/XChainDecoder/constants.js')
const { collectDispenserCreates } = require('../../../src/XChainDecoder/dispenser_registration.js')
const decoderMethods = require('../../../src/XChainDecoder/dispenser_and_oracle_fees.js')

const HOSTILE_TAIL = '\n\x1b' + 'A'.repeat(69998)

function dispenserContext(){
    return {
        consensusNetwork: 'regtest',
        parseErrors: 0,
        getDefaultExpiration: () => 200,
        hasRequiredDispenserCreateFields: fields => fields.length >= 10,
        dispenserOpensForThisChain: (giveCoin, getCoin) => giveCoin === 'BTC' && getCoin === 'BTC',
    }
}

function assertSafeLine(lines){
    assert.strictEqual(lines.length, 1)
    assert.ok(lines[0].length < 600, `unsafe log length: ${lines[0].length}`)
    assert.doesNotMatch(lines[0], /[\n\x1b]/)
}

describe('decoder wire fields in status logs', function () {
    let originalError
    let lines

    beforeEach(function () {
        lines = []
        originalError = logger.error
        logger.error = line => lines.push(String(line))
    })

    afterEach(function () {
        logger.error = originalError
    })

    it('bounds and escapes a hostile compacted GET_ADDRESS through create collection', function () {
        const command = `DISPENSER|0|BTC|TICK|1||10|BTC||1|^${HOSTILE_TAIL}`
        const context = dispenserContext()

        collectDispenserCreates.call(context, [command], 'DISPENSER|', { source: 'source' },
            { timestamp: 100 }, 'txid', 7)

        assertSafeLine(lines)
    })

    it('bounds and escapes a hostile expiration token through create collection', function () {
        const command = `DISPENSER|0|BTC|TICK|1||10|BTC||1|||||X${HOSTILE_TAIL}`
        const context = dispenserContext()

        collectDispenserCreates.call(context, [command], 'DISPENSER|', { source: 'source' },
            { timestamp: 100 }, 'txid', 7)

        assertSafeLine(lines)
    })

    it('bounds and escapes a hostile compacted ORACLE_ADDRESS through fee resolution', async function () {
        const command = `DISPENSER|0|BTC|TICK|1||10|BTC||1||||^${HOSTILE_TAIL}`
        const context = { consensusNetwork: 'regtest', parseErrors: 0 }

        await decoderMethods.resolveOracleFeeAddresses.call(context, command, 'source', 100, 'txid')

        assertSafeLine(lines)
    })

    it('escapes a hostile unknown ACTION name through stored-action construction', function () {
        const payload = Buffer.from(`UNKNOWN${HOSTILE_TAIL}|data`)
        const context = { parseErrors: 0 }

        decoderMethods.buildStoredActionRecord.call(context, {
            data: payload,
            rawData: payload,
            compiledDataLength: 1,
            payloadCeiling: payload.length + 1,
            dispenseOutputs: [],
            paymentOutputs: [],
        }, 'txid', false)

        assertSafeLine(lines)
    })
})
