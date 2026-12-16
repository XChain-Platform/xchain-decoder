// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

const TRANSACTION_PARSE_ERROR_CODE = 'ERR_TRANSACTION_PARSE'

function deterministicParseFailure(message){
    const error = message instanceof Error ? message : new Error(message)
    error.deterministicParseFailure = true
    return error
}

function isDeterministicParseFailure(error){
    return Boolean(error && (
        error.deterministicParseFailure === true
        || error.code === TRANSACTION_PARSE_ERROR_CODE
    ))
}

module.exports = { deterministicParseFailure, isDeterministicParseFailure }
