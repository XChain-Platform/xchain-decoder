// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// the P2SH/P2WSH source walk-back is key-bound.
//
// Every case runs the real parseTransaction, the per-transaction entry the block
// loop calls, with only the prevout RPC stubbed. Before the gate, input 0 spending
// any script-hash output resolved to whoever funded that output, so an address F
// paying into B's P2SH or P2WSH address let B act as F. At the gate the walk-back
// runs only for the encoder's chunk carrier whose CHECKSIG key hash is F's own.

const assert = require('assert')
const crypto = require('crypto')
const bitcoin = require('bitcoinjs-lib')
const ecc = require('tiny-secp256k1')
const XChainDecoder = require('../../../src/XChainDecoder')
const { CARRIER_WALKBACK_KEY_BINDING_ACTIVATION } = require('../../../src/protocol/constants/activation.js')
const roundtrip = require('../../fixtures/roundtrip-conformance.json')

bitcoin.initEccLib(ecc)

const SIG = Buffer.concat([Buffer.alloc(71, 0x30), Buffer.from([0x01])])
const HEIGHT = 100

function key(seed){
    return Buffer.from(ecc.pointFromScalar(crypto.createHash('sha256').update(seed).digest(), true))
}

function obfuscate(data, txid){
    const cipher = crypto.createCipheriv('aes-128-ctr', txid.substr(0, 16), txid.substr(16, 16))
    return Buffer.concat([cipher.update(data), cipher.final()])
}

function actionOutput(firstInputTxId, body){
    return bitcoin.payments.embed({ data: [obfuscate(Buffer.concat([Buffer.from('XCHN'), body]), firstInputTxId)] }).output
}

function sendBody(destination){
    return bitcoin.script.compile([Buffer.from('SEND|0|XCHAIN|1000|' + destination + '|')])
}

// The encoder's chunk-carrier script (xchain-encoder payload_encodings.js scriptHashPayload).
function carrierScript(chunk, keyHash){
    return bitcoin.script.compile([chunk, bitcoin.opcodes.OP_DROP, bitcoin.opcodes.OP_DUP,
        bitcoin.opcodes.OP_HASH160, keyHash, bitcoin.opcodes.OP_EQUALVERIFY, bitcoin.opcodes.OP_CHECKSIG])
}

function decoderFor(network, transactions){
    const decoder = new XChainDecoder(network, null, null, null, null, null,
        '127.0.0.1', 18443, 'rpc', 'rpc', false)
    const byId = new Map(transactions.map(tx => [tx.getId(), tx.toHex()]))
    decoder.connector = {
        getRawTransaction: async (txid) => {
            if (!byId.has(txid)) throw new Error('unexpected prevout fetch ' + txid)
            return byId.get(txid)
        }
    }
    decoder.db = {
        getAddressId: async () => null,
        hasPubkey: async () => false,
        insertPubkey: async () => null,
    }
    return decoder
}

// A transaction paying `script`, spending a never-fetched seed outpoint.
function payTo(script, tag){
    const tx = new bitcoin.Transaction()
    tx.version = 2
    tx.addInput(crypto.createHash('sha256').update(tag).digest(), 0)
    tx.addOutput(script, 100000)
    return tx
}

// F (funderScript) pays each of `outputs` in one transaction, as a commit would.
// `funderInput` is the scriptSig and witness the commit's input 0 spends F's output with.
function fundedBy(funderScript, outputs, tag, funderInput = { script: bitcoin.script.compile([SIG, key('funder')]) }){
    const prior = payTo(funderScript, tag)
    const funding = new bitcoin.Transaction()
    funding.version = 2
    funding.addInput(prior.getHash(), 0, 0xffffffff, funderInput.script)
    if (funderInput.witness) funding.ins[0].witness = funderInput.witness
    for (const script of outputs) funding.addOutput(script, 30000)
    return { prior, funding }
}

async function decodeSource(network, transactions, spend, blockHeight = HEIGHT){
    const decoder = decoderFor(network, transactions)
    const result = await decoder.parseTransaction(spend, new Set(), decoder.db, blockHeight)
    assert.ok(result, 'the spend must decode to an action')
    return result
}

const regtest = bitcoin.networks.regtest
const F = key('funder')
const B = key('owner')
const funderScript = bitcoin.payments.p2pkh({ pubkey: F, network: regtest }).output
const funderAddress = bitcoin.payments.p2pkh({ pubkey: F, network: regtest }).address
const destination = bitcoin.payments.p2pkh({ pubkey: key('destination'), network: regtest }).address

// Case (a): F pays B's P2SH-P2WPKH; B spends it as input 0 with an OP_RETURN SEND.
function nestedSegwitCase(){
    const redeem = bitcoin.payments.p2wpkh({ pubkey: B, network: regtest })
    const p2sh = bitcoin.payments.p2sh({ redeem, network: regtest })
    const { prior, funding } = fundedBy(funderScript, [p2sh.output], 'a')
    const spend = new bitcoin.Transaction()
    spend.version = 2
    spend.addInput(funding.getHash(), 0, 0xffffffff, bitcoin.script.compile([redeem.output]))
    spend.ins[0].witness = [SIG, B]
    spend.addOutput(actionOutput(funding.getId(), sendBody(destination)), 0)
    return { transactions: [prior, funding], spend, spender: p2sh.address }
}

// Case (b): the same with a single-key P2WSH output owned by B.
function singleKeyP2wshCase(){
    const witnessScript = bitcoin.script.compile([B, bitcoin.opcodes.OP_CHECKSIG])
    const p2wsh = bitcoin.payments.p2wsh({ redeem: { output: witnessScript }, network: regtest })
    const { prior, funding } = fundedBy(funderScript, [p2wsh.output], 'b')
    const spend = new bitcoin.Transaction()
    spend.version = 2
    spend.addInput(funding.getHash(), 0)
    spend.ins[0].witness = [SIG, witnessScript]
    spend.addOutput(actionOutput(funding.getId(), sendBody(destination)), 0)
    return { transactions: [prior, funding], spend, spender: p2wsh.address }
}

// A chunk-carrier commit and its reveal. `keyHash` is the carrier's CHECKSIG hash,
// `signer` the key the reveal pushes; F funds the commit either way.
function carrierCase(kind, redeemScripts, { funder = funderScript, signer = F, network = regtest, tag = kind, funderInput } = {}){
    const outputs = redeemScripts.map(script => kind === 'p2sh'
        ? bitcoin.payments.p2sh({ redeem: { output: script }, network }).output
        : bitcoin.payments.p2wsh({ redeem: { output: script }, network }).output)
    const { prior, funding } = fundedBy(funder, outputs, tag, funderInput)
    const reveal = new bitcoin.Transaction()
    reveal.version = 2
    redeemScripts.forEach((script, index) => {
        if (kind === 'p2sh'){
            reveal.addInput(funding.getHash(), index, 0xffffffff, bitcoin.script.compile([SIG, signer, script]))
        } else {
            reveal.addInput(funding.getHash(), index)
            reveal.ins[index].witness = [SIG, signer, script]
        }
    })
    reveal.addOutput(actionOutput(funding.getId(), Buffer.from(kind)), 0)
    return { transactions: [prior, funding], spend: reveal, outputs }
}

function chunkedCarrier(kind, keyHash){
    const body = bitcoin.script.compile([Buffer.from('BROADCAST|0|' + 'x'.repeat(600) + '|')])
    const chunks = [body.subarray(0, 400), body.subarray(400)]
    return { body, scripts: chunks.map(chunk => carrierScript(chunk, keyHash)) }
}

function withRegtestHeight(height, run){
    const saved = CARRIER_WALKBACK_KEY_BINDING_ACTIVATION.BTC.regtest
    CARRIER_WALKBACK_KEY_BINDING_ACTIVATION.BTC.regtest = height
    return Promise.resolve().then(run).finally(() => {
        CARRIER_WALKBACK_KEY_BINDING_ACTIVATION.BTC.regtest = saved
    })
}

describe('key-bound walk-back: activation map', function (){
    it('pins the activation map: regtest and mainnet at genesis, testnet at the release arming heights', function (){
        assert.deepStrictEqual(CARRIER_WALKBACK_KEY_BINDING_ACTIVATION, {
            BTC:  { mainnet: 0, testnet: 165210, regtest: 0 },
            LTC:  { mainnet: 0, testnet: 5133800, regtest: 0 },
            DOGE: { mainnet: 0, testnet: 68146200, regtest: 0 },
        })
    })
})

describe('case (a): a P2SH-P2WPKH output F paid to B', function (){
    it('decodes to the spending P2SH address, not F, when active', async function (){
        const c = nestedSegwitCase()
        const result = await decodeSource('bitcoin-regtest', c.transactions, c.spend)
        assert.strictEqual(result.source, c.spender)
        assert.notStrictEqual(result.source, funderAddress)
        assert.strictEqual(result.sourcePubkey, null, 'no key binds to a script-hash source')
    })

    it('decodes to F below the activation height (history replays unchanged)', async function (){
        const c = nestedSegwitCase()
        await withRegtestHeight(HEIGHT + 1, async () => {
            const result = await decodeSource('bitcoin-regtest', c.transactions, c.spend)
            assert.strictEqual(result.source, funderAddress)
        })
    })

    it('decodes to F below the testnet arming height', async function (){
        const c = nestedSegwitCase()
        const result = await decodeSource('bitcoin-testnet', c.transactions, c.spend)
        const testnetFunder = bitcoin.address.fromOutputScript(funderScript, bitcoin.networks.testnet)
        assert.strictEqual(result.source, testnetFunder)
    })
})

describe('case (b): a single-key P2WSH output F paid to B', function (){
    it('decodes to the spending P2WSH address, not F, when active', async function (){
        const c = singleKeyP2wshCase()
        const result = await decodeSource('bitcoin-regtest', c.transactions, c.spend)
        assert.strictEqual(result.source, c.spender)
    })

    it('decodes to F below the activation height', async function (){
        const c = singleKeyP2wshCase()
        await withRegtestHeight(HEIGHT + 1, async () => {
            const result = await decodeSource('bitcoin-regtest', c.transactions, c.spend)
            assert.strictEqual(result.source, funderAddress)
        })
    })
})

describe('case (c): a genuine chunk carrier still decodes to its creator', function (){
    for (const kind of ['p2sh', 'p2wsh']){
        it(`${kind} carrier funded and signed by F decodes to F, with the payload intact`, async function (){
            const { body, scripts } = chunkedCarrier(kind, bitcoin.crypto.hash160(F))
            const c = carrierCase(kind, scripts)
            const result = await decodeSource('bitcoin-regtest', c.transactions, c.spend)
            assert.strictEqual(result.source, funderAddress)
            assert.ok(Buffer.from(result.data).equals(bitcoin.script.decompile(body)[0]))
            assert.strictEqual(result.sourcePubkey, F.toString('hex'))
        })
    }

    it('a P2WPKH creator binds too', async function (){
        const p2wpkh = bitcoin.payments.p2wpkh({ pubkey: F, network: regtest })
        const { scripts } = chunkedCarrier('p2sh', bitcoin.crypto.hash160(F))
        const c = carrierCase('p2sh', scripts, { funder: p2wpkh.output, tag: 'wpkh' })
        const result = await decodeSource('bitcoin-regtest', c.transactions, c.spend)
        assert.strictEqual(result.source, p2wpkh.address)
    })

    it('every encoder P2SH/P2WSH conformance vector decodes to its caller address', async function (){
        const cases = roundtrip.p2shCases
        assert.ok(cases.length >= 4, 'the shared fixture must carry the chunk-lane vectors')
        for (const vector of cases){
            const scripts = vector.redeemScriptsHex.map(hex => Buffer.from(hex, 'hex'))
            const callerScript = bitcoin.address.toOutputScript(vector.pubKeyBase58, regtest)
            const kind = vector.encoding === 'P2SH' ? 'p2sh' : 'p2wsh'
            const c = carrierCase(kind, scripts, { funder: callerScript, tag: vector.name })
            const result = await decodeSource('bitcoin-regtest', c.transactions, c.spend)
            assert.strictEqual(result.source, vector.pubKeyBase58, vector.name)
        }
    })
})

// A P2SH-P2WPKH caller: the encoder tells it to send its pubkey hex, so the carrier
// names HASH160(key) while the commit is funded from its P2SH-P2WPKH address.
function nestedSegwitCreatorCase(carrierKey, network = regtest){
    const redeem = bitcoin.payments.p2wpkh({ pubkey: F, network })
    const creator = bitcoin.payments.p2sh({ redeem, network })
    const { scripts } = chunkedCarrier('p2sh', bitcoin.crypto.hash160(carrierKey))
    const c = carrierCase('p2sh', scripts, { funder: creator.output, signer: carrierKey, network, tag: 'nested',
        funderInput: { script: bitcoin.script.compile([redeem.output]), witness: [SIG, F] } })
    return { ...c, creator: creator.address }
}

describe('case (c) for script-hash and Taproot creators', function (){
    it('a P2SH-P2WPKH creator binds through its commit input', async function (){
        const c = nestedSegwitCreatorCase(F)
        const result = await decodeSource('bitcoin-regtest', c.transactions, c.spend)
        assert.strictEqual(result.source, c.creator)
    })

    it('a P2SH-P2WPKH creator on mainnet decodes to its own 3-address', async function (){
        const c = nestedSegwitCreatorCase(F, bitcoin.networks.bitcoin)
        assert.ok(c.creator.startsWith('3'))
        const result = await decodeSource('bitcoin-mainnet', c.transactions, c.spend)
        assert.strictEqual(result.source, c.creator)
    })

    it('a P2SH-P2WPKH funder whose key is not the carrier key does not bind', async function (){
        const c = nestedSegwitCreatorCase(B)
        const spent = bitcoin.address.fromOutputScript(c.outputs[0], regtest)
        const result = await decodeSource('bitcoin-regtest', c.transactions, c.spend)
        assert.strictEqual(result.source, spent)
    })

    // A Taproot creator binds through the key its carrier spend pushes, which
    // consensus has hashed against the carrier: BIP86 single key or untweaked.
    for (const [label, taproot] of [
        ['a BIP86 Taproot creator', bitcoin.payments.p2tr({ internalPubkey: F.subarray(1), network: regtest })],
        ['an untweaked Taproot creator', bitcoin.payments.p2tr({ pubkey: F.subarray(1), network: regtest })],
    ]){
        for (const kind of ['p2sh', 'p2wsh']){
            it(`${label} binds a ${kind} carrier through its pushed key`, async function (){
                const { scripts } = chunkedCarrier(kind, bitcoin.crypto.hash160(F))
                const c = carrierCase(kind, scripts, { funder: taproot.output, tag: label + kind,
                    funderInput: { script: Buffer.alloc(0), witness: [Buffer.alloc(64, 0x01)] } })
                const result = await decodeSource('bitcoin-regtest', c.transactions, c.spend)
                assert.strictEqual(result.source, taproot.address)
            })
        }
    }

    it('a Taproot funder whose key is not the carrier key does not bind', async function (){
        const taproot = bitcoin.payments.p2tr({ internalPubkey: F.subarray(1), network: regtest })
        const { scripts } = chunkedCarrier('p2sh', bitcoin.crypto.hash160(B))
        const c = carrierCase('p2sh', scripts, { funder: taproot.output, signer: B, tag: 'taproot-other',
            funderInput: { script: Buffer.alloc(0), witness: [Buffer.alloc(64, 0x01)] } })
        const spent = bitcoin.address.fromOutputScript(c.outputs[0], regtest)
        const result = await decodeSource('bitcoin-regtest', c.transactions, c.spend)
        assert.strictEqual(result.source, spent)
    })

    it('a P2SH funder that is not P2SH-P2WPKH stays unbound', async function (){
        const multisig = bitcoin.payments.p2ms({ m: 1, pubkeys: [F, B], network: regtest })
        const funder = bitcoin.payments.p2sh({ redeem: multisig, network: regtest })
        const { scripts } = chunkedCarrier('p2sh', bitcoin.crypto.hash160(F))
        const c = carrierCase('p2sh', scripts, { funder: funder.output, tag: 'p2sh-multisig',
            funderInput: { script: bitcoin.script.compile([bitcoin.opcodes.OP_0, SIG, multisig.output]) } })
        const spent = bitcoin.address.fromOutputScript(c.outputs[0], regtest)
        const result = await decodeSource('bitcoin-regtest', c.transactions, c.spend)
        assert.strictEqual(result.source, spent)
    })
})

describe('a carrier-shaped script that names another key', function (){
    // B builds a carrier-shaped P2SH address over B's own key hash and has F pay it.
    // The shape alone matches what the chunk extractor reads, so only the key
    // binding stops B from acting as F.
    it('decodes to the spent carrier address when active', async function (){
        const scripts = [carrierScript(sendBody(destination), bitcoin.crypto.hash160(B))]
        const c = carrierCase('p2sh', scripts, { signer: B, tag: 'forged' })
        const spent = bitcoin.address.fromOutputScript(c.outputs[0], regtest)
        const result = await decodeSource('bitcoin-regtest', c.transactions, c.spend)
        assert.strictEqual(result.source, spent)
    })

    it('decodes to F below the activation height', async function (){
        const scripts = [carrierScript(sendBody(destination), bitcoin.crypto.hash160(B))]
        const c = carrierCase('p2sh', scripts, { signer: B, tag: 'forged' })
        await withRegtestHeight(HEIGHT + 1, async () => {
            const result = await decodeSource('bitcoin-regtest', c.transactions, c.spend)
            assert.strictEqual(result.source, funderAddress)
        })
    })
})

describe('the whitelisted prelaunch P2SH test addresses spend as themselves', function (){
    // Mainnet fixtures carrying the exact script hashes of the two operator test
    // addresses; a decode needs no keys.
    for (const address of ['33rEn6kS5AYBZ6kNBhLf3nkQJu4XYVoUGu', '37t67ZoU5QAi5gGqu72KKWMCEFxM2VvwGy']){
        it(address, async function (){
            const mainnet = bitcoin.networks.bitcoin
            const spent = bitcoin.address.toOutputScript(address, mainnet)
            const mainnetFunder = bitcoin.payments.p2pkh({ pubkey: F, network: mainnet })
            const { prior, funding } = fundedBy(mainnetFunder.output, [spent], address)
            const spend = new bitcoin.Transaction()
            spend.version = 2
            spend.addInput(funding.getHash(), 0, 0xffffffff,
                bitcoin.script.compile([Buffer.concat([Buffer.from('0014', 'hex'), Buffer.alloc(20, 0x11)])]))
            spend.ins[0].witness = [SIG, key(address)]
            spend.addOutput(actionOutput(funding.getId(), sendBody(mainnetFunder.address)), 0)
            const result = await decodeSource('bitcoin-mainnet', [prior, funding], spend)
            assert.strictEqual(result.source, address)
        })
    }
})

describe('key-bound walk-back: callers without an input', function (){
    it('a caller passing no spending input keeps the unbound walk-back', async function (){
        const c = nestedSegwitCase()
        const decoder = decoderFor('bitcoin-regtest', c.transactions)
        const source = await decoder.getSourceFromOutput(c.transactions[1].getId(), 0, null, HEIGHT)
        assert.strictEqual(source, funderAddress)
    })
})
