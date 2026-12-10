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

function stringify(value){
    try {
        return String(value)
    } catch (_) {
        return '[unprintable]'
    }
}

function escapeControl(character){
    if (character === '\n') return '\\n'
    if (character === '\r') return '\\r'
    if (character === '\t') return '\\t'
    return `\\x${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`
}

function normalizeMax(max){
    try {
        const numericMax = Number(max)
        return Number.isFinite(numericMax) ? Math.max(0, Math.floor(numericMax)) : 128
    } catch (_) {
        return 128
    }
}

function logField(value, max = 128){
    const escaped = stringify(value).replace(/[\u0000-\u001F\u007F-\u009F]/g, escapeControl)
    const limit = normalizeMax(max)
    if (escaped.length <= limit) return escaped
    return `${escaped.slice(0, limit)}...[${escaped.length - limit} characters truncated]`
}

module.exports = { logField }
