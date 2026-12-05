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
 * XChain Decoder - Carrier key binding
 *
 * Pure script reads that tie a P2SH/P2WSH source walk-back to the carrier key
 *
 ********************************************************************/

const bitcoin = require('bitcoinjs-lib')
const { CARRIER_WALKBACK_KEY_BINDING_ACTIVATION } = require('../../protocol/constants/activation.js')

// Whether the key-bound walk-back applies to this decoder's chain at blockHeight. A
// missing height or an unpinned map value keeps the unbound walk-back.
function carrierKeyBindingActive(decoder, blockHeight){
    const coinMap = CARRIER_WALKBACK_KEY_BINDING_ACTIVATION[decoder.coinTick]
    const activation = coinMap ? coinMap[decoder.consensusNetwork] : null
    return typeof activation === 'number'
        && typeof blockHeight === 'number'
        && blockHeight >= activation
}

function decompileToBuffers(script){
    const chunks = bitcoin.script.decompile(script)
    return chunks && chunks.map(chunk => typeof chunk === 'number' ? chunk : Buffer.from(chunk))
}

// The script input 0 reveals for the spent script-hash output, in the encoder's
// carrier spend layout (<sig> <key> <script>), or null. The hash check ties the
// revealed script to the output actually spent rather than to any third push.
function revealedCarrierScript(input, carrierType, spentScript){
    if (!input) return null
    if (carrierType === 'p2sh'){
        const pushes = input.script && input.script.length > 0 ? decompileToBuffers(input.script) : null
        if (!pushes || pushes.length !== 3 || !Buffer.isBuffer(pushes[2])) return null
        return Buffer.from(bitcoin.crypto.hash160(pushes[2])).equals(spentScript.subarray(2, 22)) ? pushes[2] : null
    }
    const witness = input.witness
    if (!witness || witness.length !== 3 || !(witness[2] instanceof Uint8Array)) return null
    const witnessScript = Buffer.from(witness[2])
    return Buffer.from(bitcoin.crypto.sha256(witnessScript)).equals(spentScript.subarray(2, 34)) ? witnessScript : null
}

// The 20-byte key hash of a chunk-carrier script, exactly as the encoder compiles it
// (payload_encodings.js scriptHashPayload): <data> OP_DROP OP_DUP OP_HASH160 <hash>
// OP_EQUALVERIFY OP_CHECKSIG. Any other script yields null.
function carrierKeyHash(script){
    const ops = script ? decompileToBuffers(script) : null
    const o = bitcoin.opcodes
    if (!ops || ops.length !== 7 || !Buffer.isBuffer(ops[0])) return null
    if (ops[1] !== o.OP_DROP || ops[2] !== o.OP_DUP || ops[3] !== o.OP_HASH160
        || ops[5] !== o.OP_EQUALVERIFY || ops[6] !== o.OP_CHECKSIG) return null
    return Buffer.isBuffer(ops[4]) && ops[4].length === 20 ? ops[4] : null
}

// The key hash a P2PKH or P2WPKH output pays to, or null for any other script.
function outputKeyHash(script){
    if (script.length === 25 && script[0] === 0x76 && script[1] === 0xa9 && script[2] === 0x14
        && script[23] === 0x88 && script[24] === 0xac) return Buffer.from(script.subarray(3, 23))
    if (script.length === 22 && script[0] === 0x00 && script[1] === 0x14) return Buffer.from(script.subarray(2, 22))
    return null
}

// The key hash behind a P2SH-P2WPKH funder, read from the commit input that spent it:
// a single push of OP_0 <20-byte hash> that hashes to the funder's script hash. The
// encoder tells a P2SH caller to send its pubkey hex, so such a caller's carrier
// names that key's hash while the commit is funded from its P2SH-P2WPKH address.
function nestedSegwitKeyHash(fundingScript, commitInput){
    if (fundingScript.length !== 23 || fundingScript[0] !== 0xa9 || fundingScript[1] !== 0x14
        || fundingScript[22] !== 0x87 || !commitInput || !commitInput.script) return null
    const pushes = decompileToBuffers(commitInput.script)
    if (!pushes || pushes.length !== 1 || !Buffer.isBuffer(pushes[0])) return null
    const redeem = pushes[0]
    if (redeem.length !== 22 || redeem[0] !== 0x00 || redeem[1] !== 0x14) return null
    return Buffer.from(bitcoin.crypto.hash160(redeem)).equals(fundingScript.subarray(2, 22))
        ? redeem.subarray(2, 22) : null
}

// The CHECKSIG key hash of the encoder carrier that input 0 reveals for the spent
// script-hash output, or null when input 0 spends anything else.
function spentCarrierKeyHash(spendingInput, carrierType, spentScript){
    return carrierKeyHash(revealedCarrierScript(spendingInput, carrierType, spentScript))
}

// The key hash the commit's funder pays to: a P2PKH or P2WPKH output directly, or a
// P2SH-P2WPKH output through the commit input that spent it. Null for anything else.
function fundingKeyHash(fundingScript, commitInput){
    return outputKeyHash(fundingScript) || nestedSegwitKeyHash(fundingScript, commitInput)
}

// The x-only CHECKSIG key and the control-block path of an envelope reveal input, read
// from the witness the recognizer already accepted (script second to last, control
// block last), or null.
function envelopeLeaf(witness){
    if (!witness || witness.length < 2) return null
    const controlBlock = Buffer.from(witness[witness.length - 1])
    const ops = decompileToBuffers(witness[witness.length - 2])
    const xonly = ops && ops.length >= 2 ? ops[ops.length - 2] : null
    if (!Buffer.isBuffer(xonly) || xonly.length !== 32 || controlBlock.length < 33) return null
    const path = []
    for (let offset = 33; offset + 32 <= controlBlock.length; offset += 32) path.push(controlBlock.subarray(offset, offset + 32))
    return { xonly, path }
}

// The Taproot output keys a holder of x-only key `xonly` can spend by key path: the
// bare key (an untweaked MuSig2 account), the BIP86 tweak with no script tree, and the
// tweak by the leaf's single sibling hash (a 2-of-3 account whose own two recovery
// leaves sit beside the envelope leaf, so the account root is that sibling).
function taprootKeysOf(xonly, path){
    const roots = [undefined]
    if (path.length === 1) roots.push(path[0])
    try {
        return [xonly, ...roots.map(hash => Buffer.from(bitcoin.payments.p2tr({ internalPubkey: xonly, hash }).pubkey))]
    } catch (err){
        // A leaf key off the curve tweaks to nothing; it can still only match as itself.
        return [xonly]
    }
}

// Whether the envelope leaf key controls the commit's funder: the funder's P2TR key is
// one the leaf key spends, or the funder's P2PKH, P2WPKH or P2SH-P2WPKH key hash is
// HASH160 of the leaf key under either parity. Consensus has checked the leaf's
// signature, so a match proves the funder's key signed the reveal.
function envelopeKeyBindsFunder(revealWitness, fundingScript, commitInput){
    const leaf = envelopeLeaf(revealWitness)
    if (!leaf) return false
    if (fundingScript.length === 34 && fundingScript[0] === 0x51 && fundingScript[1] === 0x20){
        const outputKey = fundingScript.subarray(2, 34)
        return taprootKeysOf(leaf.xonly, leaf.path).some(candidate => candidate.equals(outputKey))
    }
    const funderHash = fundingKeyHash(fundingScript, commitInput)
    if (!funderHash) return false
    return [0x02, 0x03].some(parity => Buffer.from(bitcoin.crypto.hash160(
        Buffer.concat([Buffer.from([parity]), leaf.xonly]))).equals(funderHash))
}

module.exports = { carrierKeyBindingActive, spentCarrierKeyHash, fundingKeyHash, envelopeKeyBindsFunder }
