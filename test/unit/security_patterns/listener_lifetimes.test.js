'use strict';

// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// Every server the decoder API opens bounds how long a request and its headers may take.
// startApi runs for real from a private copy of src/api.js whose decoder engine is a stub
// that never starts parsing; every server that begins listening during the call is
// recorded, so a listener added later is checked here with no test edit. A missing, zero
// or oversized requestTimeout or headersTimeout lets one slow client hold a socket open.

const assert = require('assert')
const fs     = require('fs')
const net    = require('net')
const path   = require('path')
const Module = require('module')

const API = path.resolve(__dirname, '../../../src/api.js')
const CEILINGS = { requestTimeout: 120 * 1000, headersTimeout: 60 * 1000 }

class StubDecoder {
    constructor() { this.stopFlag = false }
    start() { return new Promise(() => {}) }
    stop() { this.stopFlag = true }
    setObservabilityLogger() {}
}

async function freePort() {
    const probe = net.createServer()
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const { port } = probe.address()
    await new Promise((resolve) => probe.close(resolve))
    return port
}

// Loads src/api.js under its real path with the stub engine and the given port.
function privateApi(port) {
    const copy = new Module(API, module)
    copy.filename = API
    copy.paths = Module._nodeModulePaths(path.dirname(API))
    const realRequire = copy.require.bind(copy)
    copy.require = (id) => {
        if (id === './XChainDecoder') return StubDecoder
        if (id === './config') return { ...realRequire('./config'), DECODER_API_PORT: String(port) }
        return realRequire(id)
    }
    copy._compile(fs.readFileSync(API, 'utf8'), API)
    return copy.exports
}

const PROCESS_EVENTS = ['SIGTERM', 'SIGINT', 'uncaughtException', 'unhandledRejection']

// Runs startApi and answers every server that started listening during it.
async function listenersOfStartApi() {
    const api = privateApi(await freePort())
    const before = new Map(PROCESS_EVENTS.map((e) => [e, new Set(process.listeners(e))]))
    const opened = []
    const realListen = net.Server.prototype.listen
    net.Server.prototype.listen = function (...args) { opened.push(this); return Reflect.apply(realListen, this, args) }
    try {
        await api.startApi()
    } finally {
        net.Server.prototype.listen = realListen
        for (const event of PROCESS_EVENTS) {
            for (const fn of process.listeners(event)) if (!before.get(event).has(fn)) process.removeListener(event, fn)
        }
    }
    return opened
}

async function waitForListening(server) {
    if (server.listening) return
    await new Promise((resolve, reject) => {
        server.once('listening', resolve)
        server.once('error', reject)
    })
}

async function closeServers(servers) {
    for (const server of servers) {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
        if (!server.listening) continue
        await new Promise((resolve) => server.close(resolve))
    }
}

describe('decoder API listener lifetimes', function () {
    this.timeout(20000)

    it('bounds requestTimeout and headersTimeout on every server startApi opens', async function () {
        const servers = await listenersOfStartApi()
        try {
            assert.ok(servers.length > 0, 'startApi opened no listening server')
            for (const [i, server] of servers.entries()) {
                for (const [field, ceiling] of Object.entries(CEILINGS)) {
                    const value = server[field]
                    assert.ok(Number.isFinite(value) && value > 0 && value <= ceiling,
                        'server ' + i + ' ' + field + ' is ' + value + ', not in (0, ' + ceiling + ']')
                }
            }
        } finally {
            await closeServers(servers)
        }
    })

    it('rejects an oversized JSON body through the app startApi serves', async function () {
        const servers = await listenersOfStartApi()
        try {
            assert.ok(servers.length > 0, 'startApi opened no listening server')
            await waitForListening(servers[0])
            const body = JSON.stringify({
                jsonrpc: '2.0', method: 'ping', id: 1,
                params: { padding: 'x'.repeat(128 * 1024) }
            })
            const response = await fetch('http://127.0.0.1:' + servers[0].address().port + '/', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body
            })
            const payload = await response.json()
            assert.strictEqual(response.status, 413, 'startApi app accepted a body past its parser limit')
            assert.strictEqual(payload.error.code, -32600)
        } finally {
            await closeServers(servers)
        }
    })
})
