// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// For the Taproot envelope: the reveal's source was the commit's funder
// whatever key the envelope leaf names, so an address F paying B's P2TR address
// whose tree holds an envelope leaf over B's key let B act as F. At the key-binding
// height the funder is the source only when the leaf key controls the funder's
// output. Every case runs the real parseTransaction with only the RPC stubbed.

const assert = require('assert')
const childProcess = require('child_process')
const crypto = require('crypto')
const bitcoin = require('bitcoinjs-lib')
const ecc = require('tiny-secp256k1')
const XChainDecoder = require('../../../src/XChainDecoder')
const { carrierBindsFunder, envelopeKeyBindsFunder } = require('../../../src/XChainDecoder/source_resolution/carrier_key_binding.js')
const { CARRIER_WALKBACK_KEY_BINDING_ACTIVATION } = require('../../../src/protocol/constants/activation.js')

bitcoin.initEccLib(ecc)

const net = bitcoin.networks.regtest
const SIG = Buffer.alloc(64, 0x01)
const HEIGHT = 100

function key(seed){
    return Buffer.from(ecc.pointFromScalar(crypto.createHash('sha256').update(seed).digest(), true))
}

function pushData(bytes){
    return bytes.length <= 75 ? Buffer.concat([Buffer.from([bytes.length]), bytes])
        : Buffer.concat([Buffer.from([0x4c, bytes.length]), bytes])
}

// The envelope leaf exactly as the encoder assembles it, over x-only key `xonly`.
function envelopeScript(xonly){
    const O = bitcoin.opcodes
    const payload = bitcoin.script.compile([Buffer.from('SEND|0|XCHAIN|1000|' + 'n'.repeat(34) + '|')])
    return Buffer.concat([Buffer.from([O.OP_0, O.OP_IF]), pushData(Buffer.from('XCHN')), pushData(Buffer.from([0])),
        pushData(payload), Buffer.from([O.OP_ENDIF]), pushData(xonly), Buffer.from([O.OP_CHECKSIG])])
}

function leafScript(xonly){
    return bitcoin.script.compile([xonly, bitcoin.opcodes.OP_CHECKSIG])
}

function witnessWithPath(leafKey, internal, pathLength){
    const leaf = envelopeScript(leafKey)
    const siblings = Array.from({ length: pathLength }, (_, index) =>
        crypto.createHash('sha256').update('sibling ' + index).digest())
    let node = Buffer.from(bitcoin.crypto.taggedHash('TapLeaf', Buffer.concat([
        Buffer.from([0xc0, leaf.length]), leaf,
    ])))
    for (const sibling of siblings){
        node = Buffer.from(bitcoin.crypto.taggedHash('TapBranch', Buffer.compare(node, sibling) <= 0
            ? Buffer.concat([node, sibling]) : Buffer.concat([sibling, node])))
    }
    const tweak = bitcoin.crypto.taggedHash('TapTweak', Buffer.concat([internal, node]))
    const output = ecc.xOnlyPointAddTweak(internal, tweak)
    assert(output)
    const controlBlock = Buffer.concat([
        Buffer.from([0xc0 | output.parity]), internal, ...siblings,
    ])
    const spentScript = bitcoin.script.compile([bitcoin.opcodes.OP_1, Buffer.from(output.xOnlyPubkey)])
    return { witness: [SIG, leaf, controlBlock], spentScript }
}

// A funder output, a commit paying the envelope's P2TR output, and the reveal.
// `internal` and `siblings` shape the commit tree; `commitInput` is how the commit
// spends the funder output.
function envelopeCase({ funderScript, leafKey, internal = leafKey, siblings = null, commitInput = {} }){
    const leaf = envelopeScript(leafKey)
    const scriptTree = siblings ? [{ output: leaf }, siblings] : { output: leaf }
    const spend = bitcoin.payments.p2tr({ internalPubkey: internal, scriptTree,
        redeem: { output: leaf, redeemVersion: 0xc0 }, network: net })
    const prior = new bitcoin.Transaction()
    prior.version = 2
    prior.addInput(crypto.createHash('sha256').update(funderScript).digest(), 0)
    prior.addOutput(funderScript, 100000)
    const commit = new bitcoin.Transaction()
    commit.version = 2
    commit.addInput(prior.getHash(), 0, 0xffffffff, commitInput.script)
    commit.ins[0].witness = commitInput.witness || [SIG]
    commit.addOutput(spend.output, 50000)
    const reveal = new bitcoin.Transaction()
    reveal.version = 2
    reveal.addInput(commit.getHash(), 0)
    reveal.ins[0].witness = [SIG, leaf, Buffer.from(spend.witness[spend.witness.length - 1])]
    reveal.addOutput(funderScript, 40000)
    return { transactions: [prior, commit], reveal, spent: spend.address,
        funder: bitcoin.address.fromOutputScript(funderScript, net) }
}

async function decodeSource(c, blockHeight = HEIGHT){
    const decoder = new XChainDecoder('bitcoin-regtest', null, null, null, null, null,
        '127.0.0.1', 18443, 'rpc', 'rpc', false)
    const byId = new Map(c.transactions.map(tx => [tx.getId(), tx.toHex()]))
    decoder.connector = { getRawTransaction: async (txid) => byId.get(txid) }
    decoder.db = { getAddressId: async () => null, hasPubkey: async () => false, insertPubkey: async () => null }
    const result = await decoder.parseTransaction(c.reveal, new Set(), decoder.db, blockHeight)
    assert.strictEqual(result.envelope, true, 'the reveal must be recognized as an envelope')
    return result.source
}

function withRegtestHeight(height, run){
    const saved = CARRIER_WALKBACK_KEY_BINDING_ACTIVATION.BTC.regtest
    CARRIER_WALKBACK_KEY_BINDING_ACTIVATION.BTC.regtest = height
    return Promise.resolve().then(run).finally(() => {
        CARRIER_WALKBACK_KEY_BINDING_ACTIVATION.BTC.regtest = saved
    })
}

const F = key('funder')
const B = key('owner')
const p2pkh = (pubkey) => bitcoin.payments.p2pkh({ pubkey, network: net }).output

describe('envelope: B reveals from a P2TR output F paid', function (){
    it('decodes to the P2TR address spent, not F, when active', async function (){
        const c = envelopeCase({ funderScript: p2pkh(F), leafKey: B.subarray(1) })
        assert.strictEqual(await decodeSource(c), c.spent)
    })

    it('decodes to F below the activation height', async function (){
        const c = envelopeCase({ funderScript: p2pkh(F), leafKey: B.subarray(1) })
        await withRegtestHeight(HEIGHT + 1, async () => {
            assert.strictEqual(await decodeSource(c), c.funder)
        })
    })

    it('a Taproot funder whose key is not the leaf key does not bind', async function (){
        const funderScript = bitcoin.payments.p2tr({ internalPubkey: F.subarray(1), network: net }).output
        const c = envelopeCase({ funderScript, leafKey: B.subarray(1) })
        assert.strictEqual(await decodeSource(c), c.spent)
    })

    it('a leaf key off the curve does not crash and does not bind', async function (){
        const c = envelopeCase({ funderScript: p2pkh(F), leafKey: Buffer.alloc(32, 0xff), internal: B.subarray(1) })
        assert.strictEqual(await decodeSource(c), c.spent)
    })
})

// A reveal whose input 0 spends an output where the tapscript is never executed:
// a P2SH-wrapped version 1 program, a version 2 program, or a version 1 program that
// is not 32 bytes. Its leaf names the victim's key over a junk signature and a
// control block committing to nothing.
function unencumberedCase(funderScript, victimXonly, spentScript, revealScriptSig){
    const leaf = envelopeScript(victimXonly)
    const prior = new bitcoin.Transaction()
    prior.version = 2
    prior.addInput(crypto.createHash('sha256').update(spentScript).digest(), 0)
    prior.addOutput(funderScript, 100000)
    const commit = new bitcoin.Transaction()
    commit.version = 2
    commit.addInput(prior.getHash(), 0)
    commit.ins[0].witness = [SIG, key('victim')]
    commit.addOutput(spentScript, 50000)
    const reveal = new bitcoin.Transaction()
    reveal.version = 2
    reveal.addInput(commit.getHash(), 0, 0xffffffff, revealScriptSig)
    reveal.ins[0].witness = [SIG, leaf, Buffer.concat([Buffer.from([0xc0]), crypto.createHash('sha256').update(leaf).digest()])]
    reveal.addOutput(p2pkh(B), 40000)
    return { transactions: [prior, commit], reveal, victim: bitcoin.address.fromOutputScript(funderScript, net) }
}

describe('envelope: a reveal spending an unencumbered witness program never binds', function (){
    const victim = key('victim')
    const victimX = victim.subarray(1)
    const wrappedV1 = bitcoin.script.compile([bitcoin.opcodes.OP_1, Buffer.alloc(32, 0x21)])
    const p2shWrappedV1 = bitcoin.payments.p2sh({ redeem: { output: wrappedV1 }, network: net }).output
    const shapes = [
        ['P2SH(OP_1 <32>) with a P2WPKH victim', bitcoin.payments.p2wpkh({ pubkey: victim, network: net }).output,
            p2shWrappedV1, bitcoin.script.compile([wrappedV1])],
        ['a native version 2 program', bitcoin.payments.p2wpkh({ pubkey: victim, network: net }).output,
            bitcoin.script.compile([bitcoin.opcodes.OP_2, Buffer.alloc(32, 0x22)]), undefined],
        ['a version 1 program of 33 bytes', bitcoin.payments.p2wpkh({ pubkey: victim, network: net }).output,
            bitcoin.script.compile([bitcoin.opcodes.OP_1, Buffer.alloc(33, 0x23)]), undefined],
        ['P2SH(OP_1 <32>) with a P2TR victim', bitcoin.payments.p2tr({ internalPubkey: victimX, network: net }).output,
            p2shWrappedV1, bitcoin.script.compile([wrappedV1])],
    ]
    for (const [label, funderScript, spentScript, scriptSig] of shapes){
        it(label, async function (){
            const leafKey = funderScript.length === 34 ? funderScript.subarray(2) : victimX
            const c = unencumberedCase(funderScript, leafKey, spentScript, scriptSig)
            assert.notStrictEqual(await decodeSource(c), c.victim)
        })
    }

    it('a real P2TR output whose control block does not commit the leaf', async function (){
        const c = envelopeCase({ funderScript: p2pkh(F), leafKey: F.subarray(1) })
        c.reveal.ins[0].witness[2] = Buffer.concat([Buffer.from([0xc0]), B.subarray(1)])
        assert.strictEqual(await decodeSource(c), c.spent)
    })
})

describe('envelope: control block bounds', function (){
    it('refuses a control block with a 129-element path', function (){
        const c = witnessWithPath(F.subarray(1), B.subarray(1), 129)
        assert.strictEqual(envelopeKeyBindsFunder(c.witness, c.spentScript, p2pkh(F), {}), false)
    })

    it('refuses a 34-byte control block', function (){
        const c = witnessWithPath(F.subarray(1), B.subarray(1), 0)
        c.witness[2] = Buffer.concat([c.witness[2], Buffer.from([0])])
        assert.strictEqual(envelopeKeyBindsFunder(c.witness, c.spentScript, p2pkh(F), {}), false)
    })
})

describe('envelope: every creator shape still decodes to its creator', function (){
    it('P2PKH and P2WPKH creators, under either key parity', async function (){
        const odd = [...Array(16).keys()].map(i => key('parity ' + i)).find(k => k[0] === 0x03)
        for (const creator of [F, odd]){
            for (const funderScript of [p2pkh(creator), bitcoin.payments.p2wpkh({ pubkey: creator, network: net }).output]){
                const c = envelopeCase({ funderScript, leafKey: creator.subarray(1) })
                assert.strictEqual(await decodeSource(c), c.funder)
            }
        }
    })

    it('a P2SH-P2WPKH creator binds through its commit input', async function (){
        const redeem = bitcoin.payments.p2wpkh({ pubkey: F, network: net })
        const funderScript = bitcoin.payments.p2sh({ redeem, network: net }).output
        const c = envelopeCase({ funderScript, leafKey: F.subarray(1),
            commitInput: { script: bitcoin.script.compile([redeem.output]), witness: [SIG, F] } })
        assert.strictEqual(await decodeSource(c), c.funder)
    })

    it('a BIP86 single-key Taproot creator', async function (){
        const funderScript = bitcoin.payments.p2tr({ internalPubkey: F.subarray(1), network: net }).output
        const c = envelopeCase({ funderScript, leafKey: F.subarray(1) })
        assert.strictEqual(await decodeSource(c), c.funder)
    })

    it('an untweaked MuSig2 account (output key is the leaf key)', async function (){
        const funderScript = bitcoin.payments.p2tr({ pubkey: F.subarray(1), network: net }).output
        const c = envelopeCase({ funderScript, leafKey: F.subarray(1) })
        assert.strictEqual(await decodeSource(c), c.funder)
    })

    it('a 2-of-3 account whose recovery leaves sit beside the envelope leaf', async function (){
        const recovery = [{ output: leafScript(key('agent recovery').subarray(1)) },
            { output: leafScript(key('daemon recovery').subarray(1)) }]
        const funderScript = bitcoin.payments.p2tr({ internalPubkey: F.subarray(1), scriptTree: recovery, network: net }).output
        const c = envelopeCase({ funderScript, leafKey: F.subarray(1), siblings: recovery })
        assert.strictEqual(await decodeSource(c), c.funder)
    })
})

describe('envelope: the BIP86 key binding needs no ECC library hook', function (){
    it("computes the same BIP86 output key as payments.p2tr", function (){
        const expected = bitcoin.payments.p2tr({ internalPubkey: F.subarray(1), network: net }).pubkey
        const funderScript = bitcoin.script.compile([bitcoin.opcodes.OP_1, expected])
        const carrier = { key: F, keyHash: Buffer.from(bitcoin.crypto.hash160(F)) }
        assert.strictEqual(carrierBindsFunder(carrier, funderScript, {}), true)
    })

    it('binds a BIP86 key in a bare process without initEccLib', function (){
        const expected = bitcoin.payments.p2tr({ internalPubkey: F.subarray(1), network: net }).pubkey
        const funderScript = bitcoin.script.compile([bitcoin.opcodes.OP_1, expected])
        const child = `
            const { carrierBindsFunder } = require('./src/XChainDecoder/source_resolution/carrier_key_binding.js')
            const key = Buffer.from('${F.toString('hex')}', 'hex')
            const script = Buffer.from('${Buffer.from(funderScript).toString('hex')}', 'hex')
            if (!carrierBindsFunder({ key, keyHash: Buffer.alloc(20) }, script, {})) process.exit(1)
        `
        const result = childProcess.spawnSync(process.execPath, ['-e', child], {
            cwd: process.cwd(), encoding: 'utf8',
        })
        assert.strictEqual(result.status, 0, result.stderr)
    })
})
