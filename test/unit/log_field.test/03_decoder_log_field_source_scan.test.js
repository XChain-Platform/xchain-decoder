/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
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

const DECODER_DIR = path.join(__dirname, '../../../src/XChainDecoder')
const UNTRUSTED_INTERPOLATIONS = [
    /\$\{getAddress\}/,
    /\$\{fields\[ORACLE_ADDRESS_INDEX\]\}/,
    /\$\{decodedDataSplit\[V0_EXPIRATION_INDEX\]\}/,
    /\$\{canonical\.rawActionName[^}]*\}/,
]

describe('decoder logger source guard', function () {
    it('passes every interpolated wire field through logField', function () {
        const failures = []
        const files = fs.readdirSync(DECODER_DIR, { recursive: true })
            .filter(file => file.endsWith('.js'))

        for (const file of files) {
            const lines = fs.readFileSync(path.join(DECODER_DIR, file), 'utf8').split('\n')
            lines.forEach((line, index) => {
                if (!/logger\.(info|warn|error)\(/.test(line)) return
                if (!UNTRUSTED_INTERPOLATIONS.some(pattern => pattern.test(line))) return
                if (!line.includes('logField(')) failures.push(`${file}:${index + 1}`)
            })
        }

        assert.deepStrictEqual(failures, [])
    })
})
