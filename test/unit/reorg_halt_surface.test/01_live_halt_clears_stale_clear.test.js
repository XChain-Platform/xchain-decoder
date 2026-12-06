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
const XChainDecoder = require('../../../src/XChainDecoder')
const { haltReorg, validateClearedHaltResume } = require('../../../src/XChainDecoder/reorg_halt.js')
const { REORG_HALT_PROBE_INTERVAL_MS } = require('../../../src/XChainDecoder/constants.js')

function makeDecoder(){
    return new XChainDecoder(
        'bitcoin-regtest', 'h', '0', 'db', 'u', 'p', 'h', '0', 'u', 'p', false, null
    )
}

function seedClear(decoder){
    decoder.reorgHaltClearedAt = '2026-10-02T00:00:00.000Z'
    decoder.reorgHaltClearedReason = 'verified'
}

function assertLiveHaltHasNoClear(decoder){
    const status = decoder.getReorgHaltStatus()
    assert.strictEqual(status.halted, true)
    assert.strictEqual(status.cleared_at, null)
    assert.strictEqual(status.cleared_reason, null)
    assert.strictEqual(decoder.reorgHaltClearedAt, null)
    assert.strictEqual(decoder.reorgHaltClearedReason, null)
}

describe('live reorg halt clear-history contract', function () {
    it('drops a prior clear when an unrecorded halt survives a probe', async function () {
        const decoder = makeDecoder()
        seedClear(decoder)
        decoder.db = {
            markReorgHalted: async () => false,
            getReorgHaltMarker: async () => ({
                halted: false, at: null, reason: null,
                cleared_at: '2026-10-02T00:00:00.000Z', cleared_reason: 'verified'
            })
        }

        await haltReorg.call(decoder, 'over-deep', [])
        await decoder.checkReorgHalt({ now: Date.now() + REORG_HALT_PROBE_INTERVAL_MS + 1000 })
        assertLiveHaltHasNoClear(decoder)
    })

    it('drops a prior clear when resume validation raises a fresh halt', async function () {
        const decoder = makeDecoder()
        seedClear(decoder)
        decoder.logError = () => {}
        decoder.db = {
            countReorgDeletesAboveTip: async () => 3,
            markReorgHalted: async () => true
        }

        assert.strictEqual(await validateClearedHaltResume.call(decoder), false)
        assertLiveHaltHasNoClear(decoder)
    })

    it('drops a prior clear when a durable halt refuses rollback', async function () {
        const decoder = makeDecoder()
        seedClear(decoder)
        decoder.db = { isReorgHalted: async () => true }

        await assert.rejects(() => decoder.verifyReorg(100), err => err.reorgHalt === true)
        assertLiveHaltHasNoClear(decoder)
    })
})
