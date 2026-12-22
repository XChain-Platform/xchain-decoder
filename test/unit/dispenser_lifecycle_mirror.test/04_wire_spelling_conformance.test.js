'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// Every DISPENSER spelling the indexer accepts must be one the decoder reads the same way.
// A create the indexer opens and the decoder does not register takes a buyer's payment and
// never dispenses, so this drives both repos' real functions over one spelling table, as a
// top-level action and inside a BATCH.

const assert = require('assert')
const path = require('path')
const sync = require('../../../bin/sync-batch-limits.js')
const { siblingOrSkip, realBatch } = require('../../helpers/indexer_batch_handler.js')
const { captureCommands } = require('../../../src/protocol/batch_sub_command_capture.js')
const { canonicalizeActionPayload } = require('../../../src/XChainDecoder/payload_helpers.js')
const { dispenserCommandPrefixFor, collectDispenserCreates, dispenserEditExtension } =
    require('../../../src/XChainDecoder/dispenser_registration.js')
const XChainDecoder = require('../../../src/XChainDecoder')

const INDEXER_ACTIONS = path.join(sync.INDEXER_ROOT, 'src', 'actions')
const BLOCK_TIME = 1797000000
const SOURCE = 'bcrt1qseller'
const NAMES = ['DISPENSER', 'dispenser', 'Dispenser', ' DISPENSER', 'DISPENSER ']
const VERSIONS = ['0', '1', '2', '', '"0"', "'0'", '"2"', '.0', '00', ' 0', ' ', '0x', '0x0', '0x2', '1e0', '-0', '+0', '0.0']
const BODIES = { 1: '5', 2: `5||${BLOCK_TIME + 86400}` }
const CREATE_BODY = 'BTC|TICK|100||1000|BTC||1'

// A height on each network at which the indexer refuses non-canonical names and VERSIONs. The
// testnet one is the first such height; the last case covers the block below it.
const ARMED = [['mainnet', 900000], ['testnet', 165450], ['regtest', 10]]

// One indexer: the real Batch handler and top-level entry over a stubbed database, with the
// dispatch replaced by the DISPENSER handler's own parameter phase. `accepted` holds the
// FORMAT of each DISPENSER that phase let through.
function indexerFor(network) {
    const batch = realBatch({ network, blockTime: BLOCK_TIME, handlerConfig: { NETWORK: network, COIN: 'BTC' } })
    const Dispenser = require(path.join(INDEXER_ACTIONS, 'dispenser', 'index.js'))
    const actions = batch.actions
    Object.assign(actions.indexerDb, {
        async createAddress() {}, async createTransaction() {}, async createTxIndex() { return 1 },
        async resolveAddressRefChecked(value) { return { value, rejected: false } },
    })
    Object.assign(actions.util, { setNumberFormats: (data) => data })
    const dispenser = new Dispenser(actions)
    const accepted = []
    actions.processAction = async (action, params, data, error) => {
        if (action === 'BATCH') return await batch.parse(params, data, error)
        if (action !== 'DISPENSER') return
        const ctx = { params, data, error }
        await dispenser.resolveDispenserParams(ctx)
        if (!ctx.error) accepted.push(ctx.format)
    }
    return { actions, accepted }
}

// The FORMAT the indexer accepts for the action data the decoder stored, or null.
async function indexerFormat(stored, network, height) {
    const { processTransaction } = require(path.join(INDEXER_ACTIONS, 'actions_class', 'transaction.js'))
    const { actions, accepted } = indexerFor(network)
    const log = console.log
    console.log = () => {}
    try {
        await processTransaction.call(actions, {
            source: SOURCE, destination: 'bcrt1qdestination', data: stored,
            tx_hash: 'aa'.repeat(32), block_index: height, block_time: BLOCK_TIME,
        })
    } finally {
        console.log = log
    }
    return accepted.length ? accepted[0] : null
}

// What the decoder stores for a wire payload: an unknown ACTION name is stored as empty data.
function storedData(wire) {
    const canonical = canonicalizeActionPayload(Buffer.from(wire))
    return canonical.isKnown ? canonical.buffer.toString() : ''
}

// The FORMAT the decoder acts on: 0 registers a create, 2 extends an expiration. A cancel
// is not mirrored, so it reads as null along with everything the decoder ignores.
function decoderFormat(stored, network) {
    const decoder = new XChainDecoder('bitcoin-regtest', 'h', '0', 'db', 'u', 'p', 'h', '0', 'u', 'p', false, null)
    decoder.consensusNetwork = network
    const block = { timestamp: BLOCK_TIME }
    const commands = captureCommands(stored, network, BLOCK_TIME)
    const prefix = dispenserCommandPrefixFor.call(decoder, block)
    const creates = collectDispenserCreates.call(decoder, commands, prefix, { source: SOURCE }, block, 'tx', 1)
    if (creates.length) return 0
    const edit = commands.some(command => dispenserEditExtension.call(decoder, command, prefix, { source: SOURCE }, block))
    return edit ? 2 : null
}

function wireFor(lane, name, version) {
    const digit = version.replace(/["']/g, '').trim()
    const body = BODIES[digit] || (digit === '0x2' ? BODIES[2] : CREATE_BODY)
    return (lane === 'BATCH' ? 'BATCH|0|' : '') + `${name}|${version}|${body}`
}

async function readBoth(lane, name, version, network, height) {
    const stored = storedData(wireFor(lane, name, version))
    return { indexer: await indexerFormat(stored, network, height), decoder: decoderFormat(stored, network) }
}

describe('DISPENSER wire spellings: indexer acceptance against decoder recognition', function () {
    this.timeout(20000)

    for (const [network, height] of ARMED) {
        for (const lane of ['top-level', 'BATCH']) {
            it(`${network} ${lane}: the decoder reads every spelling the indexer accepts`, async function () {
                if (!siblingOrSkip(this, sync.INDEXER_BATCH)) return
                const accepted = []
                for (const name of NAMES) {
                    for (const version of VERSIONS) {
                        const read = await readBoth(lane, name, version, network, height)
                        if (read.indexer === null) continue
                        accepted.push(`${name}|${version}`)
                        assert.strictEqual(read.decoder, read.indexer === 1 ? null : read.indexer,
                            `${name}|${version} is FORMAT ${read.indexer} to the indexer`)
                    }
                }
                assert.deepStrictEqual(accepted, ['DISPENSER|0', 'DISPENSER|1', 'DISPENSER|2'])
            })
        }
    }

    it('testnet below the canonical-wire height keeps the historical VERSION reading', async function () {
        if (!siblingOrSkip(this, sync.INDEXER_BATCH)) return
        for (const lane of ['top-level', 'BATCH']) {
            for (const version of ['', '"0"', "'0'"]) {
                assert.deepStrictEqual(await readBoth(lane, 'DISPENSER', version, 'testnet', 165449),
                    { indexer: 0, decoder: null }, `${lane} ${JSON.stringify(version)}`)
            }
        }
    })
})
