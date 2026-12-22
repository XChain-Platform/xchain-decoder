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
const ecc = require('tiny-secp256k1')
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

// The seven elements of a chunk-carrier script, exactly as the encoder compiles it
// (payload_encodings.js scriptHashPayload): <data> OP_DROP OP_DUP OP_HASH160 <hash>
// OP_EQUALVERIFY OP_CHECKSIG. Any other script yields null. The data element is not
// checked: a one-byte push can decompile to an opcode number, and the caller decides
// what that means.
function carrierScriptOps(script){
    const ops = script ? decompileToBuffers(script) : null
    const o = bitcoin.opcodes
    if (!ops || ops.length !== 7) return null
    if (ops[1] !== o.OP_DROP || ops[2] !== o.OP_DUP || ops[3] !== o.OP_HASH160
        || ops[5] !== o.OP_EQUALVERIFY || ops[6] !== o.OP_CHECKSIG) return null
    return Buffer.isBuffer(ops[4]) && ops[4].length === 20 ? ops : null
}

// The 20-byte key hash of a chunk-carrier script whose data element is bytes, or null.
function carrierKeyHash(script){
    const ops = carrierScriptOps(script)
    return ops && Buffer.isBuffer(ops[0]) ? ops[4] : null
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

// The encoder carrier input 0 reveals for the spent script-hash output, as its
// CHECKSIG key hash and the public key the spend pushed for it (null when that push
// is not a key hashing to the carrier's hash), or null when input 0 spends anything
// else. Consensus has run the carrier's OP_DUP OP_HASH160 OP_EQUALVERIFY on that key.
function spentCarrier(spendingInput, carrierType, spentScript){
    const keyHash = carrierKeyHash(revealedCarrierScript(spendingInput, carrierType, spentScript))
    if (!keyHash) return null
    const pushed = carrierType === 'p2sh' ? decompileToBuffers(spendingInput.script)[1] : spendingInput.witness[1]
    const key = pushed instanceof Uint8Array && (pushed.length === 33 || pushed.length === 65) ? Buffer.from(pushed) : null
    return { keyHash, key: key && Buffer.from(bitcoin.crypto.hash160(key)).equals(keyHash) ? key : null }
}

function isTaprootOutput(script){
    return script.length === 34 && script[0] === 0x51 && script[1] === 0x20
}

// Whether a carrier's key controls the commit's funder. A P2PKH, P2WPKH or
// P2SH-P2WPKH funder binds by key hash. A Taproot funder binds when the carrier's
// pushed key, as an x-only key, is the funder's output key untweaked or under the
// single-key BIP86 tweak. Every other funder shape (a multisig or other P2SH script,
// P2WSH, a Taproot key with a script tree) stays unbound: the carrier key cannot be
// shown to control it, so the source is the carrier output spent.
function carrierBindsFunder(carrier, fundingScript, commitInput){
    if (isTaprootOutput(fundingScript)){
        if (!carrier.key) return false
        const outputKey = fundingScript.subarray(2, 34)
        return taprootKeysOf(carrier.key.subarray(1, 33), []).some(candidate => candidate.equals(outputKey))
    }
    const funderHash = fundingKeyHash(fundingScript, commitInput)
    return Boolean(funderHash && funderHash.equals(carrier.keyHash))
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
    const roots = [null]
    if (path.length === 1) roots.push(path[0])
    try {
        const tweaked = roots.map(root => ecc.xOnlyPointAddTweak(xonly,
            bitcoin.crypto.taggedHash('TapTweak', root ? Buffer.concat([xonly, root]) : xonly)))
        return [xonly, ...tweaked.filter(Boolean).map(key => Buffer.from(key.xOnlyPubkey))]
    } catch (err){
        // A leaf key off the curve tweaks to nothing; it can still only match as itself.
        return [xonly]
    }
}

function compactSize(length){
    if (length < 0xfd) return Buffer.from([length])
    const size = Buffer.alloc(length <= 0xffff ? 3 : 5)
    size[0] = length <= 0xffff ? 0xfd : 0xfe
    if (length <= 0xffff) size.writeUInt16LE(length, 1)
    else size.writeUInt32LE(length, 1)
    return size
}

// Whether the reveal witness's control block commits its leaf script to the spent
// output's key: the tapleaf hash folded up the merkle path, tweaking the control
// block's internal key, gives that output key with the control block's parity. The
// decoder checks this itself rather than lean on consensus having checked it.
function controlBlockCommits(revealWitness, outputKey){
    const controlBlock = Buffer.from(revealWitness[revealWitness.length - 1])
    if (controlBlock.length < 33 || (controlBlock.length - 33) % 32 !== 0
        || controlBlock.length > 33 + 32 * 128) return false
    const script = Buffer.from(revealWitness[revealWitness.length - 2])
    let node = Buffer.from(bitcoin.crypto.taggedHash('TapLeaf',
        Buffer.concat([Buffer.from([controlBlock[0] & 0xfe]), compactSize(script.length), script])))
    for (let offset = 33; offset + 32 <= controlBlock.length; offset += 32){
        const sibling = controlBlock.subarray(offset, offset + 32)
        node = Buffer.from(bitcoin.crypto.taggedHash('TapBranch', Buffer.compare(node, sibling) <= 0
            ? Buffer.concat([node, sibling]) : Buffer.concat([sibling, node])))
    }
    const internalKey = controlBlock.subarray(1, 33)
    let tweaked = null
    try {
        tweaked = ecc.xOnlyPointAddTweak(internalKey,
            bitcoin.crypto.taggedHash('TapTweak', Buffer.concat([internalKey, node])))
    } catch (err){
        return false
    }
    return Boolean(tweaked) && tweaked.parity === (controlBlock[0] & 1)
        && Buffer.from(tweaked.xOnlyPubkey).equals(outputKey)
}

// Whether the envelope leaf key controls the commit's funder. The reveal must spend a
// native version 1 output with a 32-byte program, whose control block commits the
// leaf: any other witness program (P2SH-wrapped, version 2 and up, another length) is
// unencumbered, so its "leaf" is never executed and proves nothing. Then the funder's
// P2TR key is one the leaf key spends, or the funder's P2PKH, P2WPKH or P2SH-P2WPKH
// key hash is HASH160 of the leaf key under either parity. Leaf keys are x-only, so a
// creator whose P2PKH address hashes an uncompressed key can never bind an envelope.
// Consensus has checked the leaf's signature, so a match proves the funder signed.
function envelopeKeyBindsFunder(revealWitness, spentScript, fundingScript, commitInput){
    const leaf = envelopeLeaf(revealWitness)
    if (!leaf || !isTaprootOutput(spentScript)) return false
    if (!controlBlockCommits(revealWitness, spentScript.subarray(2, 34))) return false
    if (isTaprootOutput(fundingScript)){
        const outputKey = fundingScript.subarray(2, 34)
        return taprootKeysOf(leaf.xonly, leaf.path).some(candidate => candidate.equals(outputKey))
    }
    const funderHash = fundingKeyHash(fundingScript, commitInput)
    if (!funderHash) return false
    return [0x02, 0x03].some(parity => Buffer.from(bitcoin.crypto.hash160(
        Buffer.concat([Buffer.from([parity]), leaf.xonly]))).equals(funderHash))
}

module.exports = { carrierKeyBindingActive, carrierScriptOps, decompileToBuffers, spentCarrier, carrierBindsFunder, envelopeKeyBindsFunder }
