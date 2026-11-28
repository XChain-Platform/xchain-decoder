/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC – https://dankest.llc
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
const fs = require('fs')
const path = require('path')
const constants = require('../../../src/protocol/constants.js')
const activation = require('../../../src/protocol/constants/activation.js')
const wideExpiration = require('../../../src/protocol/constants/dispenser_wide_expiration.js')

const CONSTANTS_DIR = path.join(__dirname, '..', '..', '..', 'src', 'protocol', 'constants')
const GATE_ALIASES = {
    DISPENSER_WIDE_EXPIRATION_GATES: 'DISPENSER_WIDE_EXPIRATION_ACTIVATION',
}

const EXPLICIT_DOC_CONSTANTS = process.env.XC_DOC_CONSTANTS
const DOC_CONSTANTS = EXPLICIT_DOC_CONSTANTS || (process.env.XCHAIN_DOCS_DIR
    ? path.join(process.env.XCHAIN_DOCS_DIR, 'protocol', 'constants.js')
    : path.join(__dirname, '..', '..', '..', '..', 'xchain-documentation', 'protocol', 'constants.js'))

function canonicalConstants(test) {
    if (!fs.existsSync(DOC_CONSTANTS)) {
        if (EXPLICIT_DOC_CONSTANTS) assert.fail('XC_DOC_CONSTANTS does not exist: ' + DOC_CONSTANTS)
        test.skip()
    }
    return require(DOC_CONSTANTS)
}

function decoderActivationMaps() {
    const maps = new Map()
    const modules = [constants]
    for (const file of fs.readdirSync(CONSTANTS_DIR).filter(name => name.endsWith('.js'))) {
        modules.push(require(path.join(CONSTANTS_DIR, file)))
    }
    for (const exported of modules) {
        for (const [name, value] of Object.entries(exported)) {
            if (!name.endsWith('_ACTIVATION') && !name.endsWith('_GATES')) continue
            const canonicalName = GATE_ALIASES[name] || name
            if (maps.has(canonicalName)) assert.deepStrictEqual(maps.get(canonicalName), value,
                canonicalName + ' has conflicting decoder exports')
            maps.set(canonicalName, value)
        }
    }
    return Object.fromEntries(maps)
}

function assertRegistryParity(canonical) {
    const missing = []
    const drifted = []
    for (const [name, map] of Object.entries(decoderActivationMaps())) {
        if (!canonical[name]) missing.push(name)
        else if (!require('util').isDeepStrictEqual(map, canonical[name])) drifted.push(name)
    }
    assert.deepStrictEqual(missing, [], 'decoder activation maps missing from the canonical registry')
    assert.deepStrictEqual(drifted, [], 'decoder activation maps drifted from the canonical registry')
}

describe('decoder gate registry conformance', function () {
    it('pins the three previously unregistered decoder gate values', function () {
        assert.deepStrictEqual(activation.EXACT_INTEGER_EXPIRATION_ACTIVATION,
            { mainnet: null, testnet: 1792605600, regtest: 0 })
        assert.deepStrictEqual(wideExpiration.DISPENSER_WIDE_EXPIRATION_GATES,
            { mainnet: 9999999999, testnet: 1792605600, regtest: 0 })
        assert.deepStrictEqual(activation.P2WSH_WALKBACK_SEGWIT_GATE_ACTIVATION, {
            BTC:  { mainnet: 0, testnet: 0, regtest: 0 },
            LTC:  { mainnet: 0, testnet: 0, regtest: 0 },
            DOGE: { mainnet: null, testnet: null, regtest: 0 },
        })
    })

    it('keeps every exported decoder activation map in the canonical registry', function () {
        assertRegistryParity(canonicalConstants(this))
    })

    it('fails when a decoder activation map is absent from the registry', function () {
        const canonical = { ...canonicalConstants(this) }
        delete canonical.P2WSH_WALKBACK_SEGWIT_GATE_ACTIVATION
        assert.throws(() => assertRegistryParity(canonical), /missing from the canonical registry/)
    })
})
