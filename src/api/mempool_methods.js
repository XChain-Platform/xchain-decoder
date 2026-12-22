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
 ********************************************************************/

const config = require('../config');

async function readMempoolSnapshot(state, db, now, reportReadFailure){
    try {
        const rows  = await db.getMempoolTransactions(500);
        const total = await db.getMempoolTransactionCount();
        state.cache = { t: now, rows, total, read_ok_at: Date.now() };
        state.failedAt = 0;
        return true;
    } catch (err) {
        reportReadFailure(err);
        state.failedAt = Date.now();
        return false;
    }
}

async function refreshMempoolSnapshot(state, db, now, ttl, reportReadFailure){
    if (!db) {
        state.cache = { t: now, rows: [], total: 0, read_ok_at: null };
        return false;
    }
    const backoff = Math.min(1000, ttl);
    if (state.failedAt && now - state.failedAt < backoff) return true;
    if (!state.refresh) {
        state.refresh = readMempoolSnapshot(state, db, now, reportReadFailure)
            .finally(() => { state.refresh = null; });
    }
    return !(await state.refresh);
}

// getmempool's shared snapshot cache (see the method's comment). Held here so
// every request, whatever its limit, slices one cached 500-row window.
function createMempoolMethods(decoder, reportReadFailure){
    const state = { cache: null, failedAt: 0, refresh: null };
    return {
        // Serve the node-local pending snapshot to remote explorers.
        // Return node and XChain counts plus a bounded pre-validation window.
        // Cache the full window so request bursts share one database read.
        async getmempool(params) {
            const ttl = parseInt(config.GETMEMPOOL_CACHE_MS, 10) || 1000;
            const now = Date.now();
            const db  = decoder.mempoolDb || decoder.db;
            let stale = false;
            let snapshot = state.cache;
            if (!state.cache || (now - state.cache.t) >= ttl) {
                stale = await refreshMempoolSnapshot(state, db, now, ttl, reportReadFailure);
                snapshot = state.cache || { rows: [], total: 0, read_ok_at: null };
            }
            const limit = Math.max(1, Math.min(parseInt(params && params.limit, 10) || 500, 500));
            return {
                node_tx_count: decoder.nodeMempoolTxCount,
                node_updated_at: decoder.nodeMempoolUpdatedAt,
                stale,
                read_ok_at: snapshot.read_ok_at,
                total: snapshot.total,
                rows: snapshot.rows.slice(0, limit).map(r => ({
                    tx_hash: r.tx_hash,
                    source: r.source,
                    data: Buffer.isBuffer(r.data) ? r.data.toString('utf8') : r.data,
                    first_seen: Number.isFinite(r.first_seen) ? r.first_seen : null
                }))
            };
        }
    }
}

module.exports = { createMempoolMethods }
