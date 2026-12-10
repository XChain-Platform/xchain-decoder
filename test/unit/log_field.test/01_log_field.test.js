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
const { logField } = require('../../../src/common/log_field.js')

describe('bounded log fields', function () {
    it('bounds a hostile 70000-character value and reports the cut', function () {
        const rendered = logField('A'.repeat(70000))

        assert.ok(rendered.length < 200)
        assert.ok(rendered.startsWith('A'.repeat(128)))
        assert.match(rendered, /69872 characters truncated/)
    })

    it('renders line breaks, tabs, ESC, and other controls as visible text', function () {
        const rendered = logField('start\r\n\t\x1b\x00\x7fend')

        assert.strictEqual(rendered, 'start\\r\\n\\t\\x1B\\x00\\x7Fend')
        assert.doesNotMatch(rendered, /[\r\n\t\x00-\x1f\x7f]/)
    })

    it('coerces null, undefined, Symbols, and Buffers without throwing', function () {
        assert.strictEqual(logField(null), 'null')
        assert.strictEqual(logField(undefined), 'undefined')
        assert.strictEqual(logField(Symbol('wire')), 'Symbol(wire)')
        assert.strictEqual(logField(Buffer.from([0x41, 0x0a, 0x1b])), 'A\\n\\x1B')
    })

    it('does not throw when value stringification throws', function () {
        const hostile = { toString(){ throw new Error('no stringify') } }

        assert.doesNotThrow(() => logField(hostile))
        assert.strictEqual(logField(hostile), '[unprintable]')
    })
})
