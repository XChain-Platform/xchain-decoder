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

const crypto = require('crypto')

// Refuse a block or header answer whose 80-byte header does not hash to the block hash
// it was requested by. It is a wire fault, counted on the connector and left untagged,
// so the fetch retries and never escalates to per-tx reassembly.
function assertHeaderMatchesHash(connector, method, blockhash, hex) {
    const header = Buffer.from(hex.slice(0, 160), 'hex')
    const once = crypto.createHash('sha256').update(header).digest()
    const actual = crypto.createHash('sha256').update(once).digest().reverse().toString('hex')
    if (header.length === 80 && actual === String(blockhash).toLowerCase()) return
    connector.rpcErrors++
    throw new Error(`${method} answered with another block: requested ${blockhash}, its header hashes to ${actual}`)
}

module.exports = { assertHeaderMatchesHash }
