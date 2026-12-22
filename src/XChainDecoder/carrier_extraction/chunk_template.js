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
 **********************************************************************
 *
 * XChain Decoder - Chunk carrier template
 *
 * Reads P2SH/P2WSH payload chunks only from inputs that reveal the carrier script
 *
 ********************************************************************/

const { carrierScriptOps, decompileToBuffers } = require('../source_resolution/carrier_key_binding.js')
const { deterministicParseFailure } = require('../transaction_ingest/parse_failure.js')
const { CARRIER_CHUNK_TEMPLATE_ACTIVATION } = require('../../protocol/constants/activation.js')

// Whether the template rule applies to this decoder's chain at blockHeight. A missing
// height or an unpinned map value keeps the legacy reader.
function carrierChunkTemplateActive(decoder, blockHeight){
    const coinMap = CARRIER_CHUNK_TEMPLATE_ACTIVATION[decoder.coinTick]
    const activation = coinMap ? coinMap[decoder.consensusNetwork] : null
    return typeof activation === 'number'
        && typeof blockHeight === 'number'
        && blockHeight >= activation
}

// The script an input reveals: the last scriptSig push for P2SH, the last witness item
// for P2WSH. Consensus executes that element and no other, so a signature or a key in
// an unrelated input is never read as a script.
function revealedScript(input, lane){
    const stack = lane === 'P2SH' ? decompileToBuffers(input.script) : input.witness
    const script = stack && stack.length > 0 ? stack[stack.length - 1] : null
    return script instanceof Uint8Array ? script : null
}

// The payload chunks in input order. An input that reveals any other script carries no
// chunk. A carrier whose data element is an opcode fails the whole transaction, since
// skipping it would store a truncated action; the fault is in the transaction's own
// bytes, so it is tagged to quarantine at once instead of after block retries.
function readTemplateChunks(decoder, lane, transaction, nextTxId, nextDataBuffer){
    const pieces = nextDataBuffer.length > 0 ? [nextDataBuffer] : []
    if (lane === 'P2WSH' && decoder.network.supportsSegwit === false) return Buffer.concat(pieces)
    transaction.ins.forEach((input, index) => {
        const ops = carrierScriptOps(revealedScript(input, lane))
        if (!ops) return
        if (!Buffer.isBuffer(ops[0])){
            throw deterministicParseFailure(`${lane} data extraction failed for input ${index} of tx ${nextTxId}: carrier chunk is an opcode, not a data push`)
        }
        pieces.push(ops[0])
    })
    return Buffer.concat(pieces)
}

module.exports = { carrierChunkTemplateActive, readTemplateChunks }
