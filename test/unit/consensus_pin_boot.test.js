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
 * Boot-time consensus-pin verification, mirroring the indexer's own boot check.
 * start() must call coins.verifyConsensusPin(<net>) fail-closed BEFORE any
 * DB work, so a partial/stale deploy with drifted coin files halts instead of
 * parsing on-chain bytes with divergent network params.
 */

'use strict';

const assert = require('assert');
const sinon = require('sinon');
const XChainDecoder = require('../../src/XChainDecoder.js');
const coins = require('../../src/coins');

function makeDecoder (networkKey) {
    return new XChainDecoder(
        networkKey,
        'dburl', 3306, 'dbname', 'dbuser', 'dbpass',
        'nodeurl', 1234, 'nodeuser', 'nodepass',
        false, null
    );
}

describe('decoder boot consensus-pin verification', function () {
    afterEach(() => sinon.restore());

    it('derives the consensus network from the "<fullname>-<network>" key', function () {
        assert.strictEqual(makeDecoder('dogecoin-mainnet').consensusNetwork, 'mainnet');
        assert.strictEqual(makeDecoder('bitcoin-regtest').consensusNetwork, 'regtest');
        assert.strictEqual(makeDecoder('litecoin-testnet').consensusNetwork, 'testnet');
    });

    it('accepts the shipped mainnet coin files without skipping verification', function () {
        assert.deepStrictEqual(coins.verifyConsensusPin('mainnet'), { ok: true, skipped: false });
    });

    // Flip one pinned consensus value for every coin, ensuring boot refuses each tampered constant before any initialization can proceed.
    for (const tick of coins.ALLOWED_COINS) {
        it(`refuses a tampered ${tick} mainnet consensus subset`, function () {
            const coinPath = require.resolve(`../../src/coins/${tick}.js`);
            const indexPath = require.resolve('../../src/coins');
            const coinModule = require.cache[coinPath];
            const indexModule = require.cache[indexPath];
            const originalCoin = coinModule.exports;
            const tampered = JSON.parse(JSON.stringify(originalCoin));
            tampered.networks.mainnet.firstBlock += 1;
            try {
                coinModule.exports = tampered;
                delete require.cache[indexPath];
                const bootCoins = require('../../src/coins');
                assert.throws(
                    () => bootCoins.verifyConsensusPin('mainnet'),
                    new RegExp(`CONSENSUS CONFIG PIN MISMATCH for ${tick}/mainnet`)
                );
            } finally {
                coinModule.exports = originalCoin;
                require.cache[indexPath] = indexModule;
            }
        });
    }

    it('start() halts fail-closed on a pin mismatch, before any DB work', async function () {
        const stub = sinon.stub(coins, 'verifyConsensusPin')
            .throws(new Error('CONSENSUS CONFIG PIN MISMATCH (test)'));
        const decoder = makeDecoder('dogecoin-mainnet');
        await assert.rejects(() => decoder.start(), /CONSENSUS CONFIG PIN MISMATCH/);
        assert.ok(stub.calledOnceWithExactly('mainnet'));
        // Halted before the boot path constructed any Database handle.
        assert.strictEqual(decoder.db, null);
        assert.strictEqual(decoder.mempoolDb, null);
    });
});
