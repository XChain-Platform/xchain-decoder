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
 *
 * XChain Decoder - Decoder Class
 *
 * This file handles starting the decoder and parsing blocks and transactions
 *
 ********************************************************************/

const { format: formatLogLine } = require('node:util')
const {
    cancelGraceFloor,
    isDispenserCancelGraceParentFloorActive,
} = require('../protocol/dispenser_cancel_grace')
const protocolTime = require('../protocol/protocol_time')
const { logger, MEMPOOL_BATCH_SIZE, MEMPOOL_RECONCILE_INTERVAL_MS } = require('./constants.js')

function dedupNodeMempool(rawMempoolUnordered){
    // getrawmempool answers with an array of txids; rpcResult only guarantees the
    // result member is present, never its type. Reject any other shape HERE, at the
    // boundary, and let the catch below skip the poll: a malformed-but-iterable
    // answer (a bare string from an RPC proxy or a trimmed body) dedups into
    // per-character "txids", and deleteAndCompareTxsNotInList then anti-joins the
    // stored table against that snapshot and deletes every pending row, blanking
    // the published feed until a healthy poll refills it. Mirrors the shape check
    // the verbose-block consumer makes in BlockchainConnector.getBlockReassembled.
    if (!Array.isArray(rawMempoolUnordered)) {
        throw new Error('getrawmempool did not return an array')
    }

    // Dedup in linear time. Sorting 110,000 txids every five seconds adds no value:
    // both the in-memory diff and the SQL reconciler use set membership.
    return Array.from(new Set(rawMempoolUnordered))
}

function decodeMempoolTransaction(nextTxHex, nextTxHexIndex){
    let nextTx
    try {
        nextTx = this.xchainBlockDecoder.transactionFromHex(nextTxHex)
    } catch (err) {
        this.parseErrors++
        logger.error(formatLogLine(`Mempool: failed to parse tx hex (batch index ${nextTxHexIndex}): `, err))
        return null
    }

    return nextTx
}

// The open-dispenser set a pending tx is classified against, loaded once per cycle on
// mempoolDb with the same query and grace floor the block loop uses
// (loadOpenDispenserAddresses in block_store.js). A pending tx confirms at the earliest
// into the next block, whose header time is close to now, so wall-clock seconds stand
// in for that block's timestamp. The set is only an approximation: it cannot include a
// dispenser not committed when this classify-once row is first seen, and on legacy
// expiry networks it can retain a dispenser the confirming block expires first. A
// failed read also parses against an empty set. These differences only affect the
// non-consensus pending view; the block path is authoritative on confirmation.
function* loadMempoolParentProtocolTime(blockTime){
    if (!isDispenserCancelGraceParentFloorActive(this.consensusNetwork, blockTime)) return null
    if (this.lastProcessedBlockIndex < 0 ||
        typeof this.mempoolDb.getBlockByIndex !== 'function') return null

    const span = protocolTime.isProtocolTimeMtpActive(this.consensusNetwork)
        ? protocolTime.MEDIAN_TIME_SPAN + 1
        : 1
    const previousBlockTimes = []
    for (let height = this.lastProcessedBlockIndex;
        height >= 0 && previousBlockTimes.length < span; height--){
        let block
        try {
            block = yield this.mempoolDb.getBlockByIndex(height)
        } catch (err) {
            logger.error(formatLogLine('Mempool: failed to resolve parent protocol time:', err))
            return null
        }
        if (!block) break
        previousBlockTimes.push(block.block_time)
    }
    if (previousBlockTimes.length === 0) return null
    return protocolTime.protocolTime(
        this.consensusNetwork, previousBlockTimes[0], previousBlockTimes.slice(1))
}

function* loadMempoolOpenDispenserAddresses(){
    const blockTime = Math.floor(Date.now() / 1000)
    const parentProtocolTime = yield* loadMempoolParentProtocolTime.call(this, blockTime)
    const floor = cancelGraceFloor(this.consensusNetwork, blockTime, parentProtocolTime)
    let openDispenserAddresses = null
    try {
        openDispenserAddresses = yield this.mempoolDb.getAllOpenDispenserAddresses(floor)
    } catch (err) {
        logger.error(formatLogLine("Mempool: failed to load open dispenser addresses:", err))
    }
    if (openDispenserAddresses == null) {
        logger.error("Mempool: open dispenser addresses unavailable; classifying this cycle without them")
        return new Set()
    }
    return openDispenserAddresses
}

function* parseMempoolTransaction(nextTx, nextTransactionHash, openDispenserAddresses){
    let parseResult = null
    try {
        // Pass mempoolDb so parseTransaction recognizes the mempool lane and never
        // writes a replicated pubkey row. The envelope
        // recognition height is gated on this decoder's own
        // next block (lastProcessedBlockIndex + 1): a pending
        // tx confirms at the earliest into that block, and the
        // mempool view is per-instance and non-consensus, so a
        // briefly-lagging instance near the flag boundary is
        // acceptable where a forked BLOCK parse would not be.
        // This committed-row set is the closest pending-time approximation of the
        // block path's evolving set. The doc block above names the known differences.
        parseResult = yield this.parseTransaction(nextTx, openDispenserAddresses, this.mempoolDb, this.lastProcessedBlockIndex + 1)
    } catch (err) {
        // The surrounding try has no catch (only a finally for the busy
        // flag), so a single undecodable mempool tx would abort the whole
        // mempool update cycle. Skip just the tx; it is retried on the
        // next cycle anyway since it never reaches the database.
        this.parseErrors++
        logger.error(formatLogLine(`Mempool: parseTransaction failed for tx ${nextTransactionHash}, skipping:`, err))
        return undefined
    }
    return parseResult
}

// Apply the block path's two admission gates: an ACTION needs a resolved source
// (hasStorableContent), then the shared payload gate (buildStoredActionRecord).
// An unattributable ACTION is blanked, not skipped: the row is the seen-set entry.
// An unattributed ACTION that pays an open dispenser carries dispense outputs and keeps
// its text when that dispenser remains open in the confirming block's set.
function admitMempoolAction(parseResult, nextTransactionHash){
    const hasAction = (parseResult["data"] != null) && (parseResult["data"].length > 0)
    if (hasAction && !this.hasStorableContent(parseResult)){
        this.parseErrors++
        logger.error(`Mempool: tx ${nextTransactionHash}: XChain data found but source address could not be resolved`)
        return { skip: false, data: "", rawData: null, unattributed: true }
    }
    return this.buildStoredActionRecord(parseResult, nextTransactionHash, true)
}

function* storeBlankMempoolTransaction(nextTransactionHash){
    const stored = yield this.mempoolDb.insertMempoolTransaction({
        hash: nextTransactionHash,
        source: null,
        destination: null,
        amount: null,
        fee: 0,
        data: "",
        raw_data: null
    })
    if (!stored) {
        yield this.sleep(3000)
    }
    return !!stored
}

// The row is keyed on the txid the node listed, and the parsed tx must hash to it.
// A mismatch means this parse read different bytes than the node's (an unhandled
// serialization), so its source, outputs and payload cannot be trusted: the tx is
// skipped and counted in parseErrors, and the next cycle tries it again.
function* storeMempoolTransaction(nodeTxid, nextTxHex, nextTxHexIndex, openDispenserAddresses){
    let nextTx = decodeMempoolTransaction.call(this, nextTxHex, nextTxHexIndex)
    if (nextTx == null) {
        return { stored: false, valid: false }
    }

    const computedTxid = nextTx.getId()
    if (computedTxid !== nodeTxid) {
        this.parseErrors++
        logger.error(`Mempool: tx ${nodeTxid} parses to txid ${computedTxid}, skipping`)
        return { stored: false, valid: false }
    }
    let nextTransactionHash = nodeTxid

    let parseResult = null
    if (nextTx.ins.length > 0) {
        parseResult = yield* parseMempoolTransaction.call(this, nextTx, nextTransactionHash, openDispenserAddresses)
    }
    if (parseResult === undefined) {
        return { stored: false, valid: false }
    }
    if (parseResult === null) {
        const stored = yield* storeBlankMempoolTransaction.call(this, nextTransactionHash)
        return { stored, valid: false }
    }

    // Same admission gates as the confirmed-block path (admitMempoolAction):
    // buildStoredActionRecord owns the ceiling, the alias expansion, the
    // UTF-8 decode and the VALID_ACTION_NAMES check, so those payload gates cannot
    // make a pending tx silently vanish on confirm. Attribution can still differ as
    // documented above. It stores
    // the canonical payload as the SAME UTF-8 string the block path writes,
    // not hex: otherwise mempool_transactions.data ("434f..." hex) and
    // transactions.data ("COINPAY|..." text) hold the same on-wire ACTION in
    // two encodings and content-correlation between a pending row and its
    // confirmed twin silently mismatches (uuid:26220713). A rejected ACTION
    // on a money-bearing tx blanks to '' (never SQL NULL) for the same reason.
    const stored = admitMempoolAction.call(this, parseResult, nextTransactionHash)
    // Store a gate-skipped tx blanked as its seen-set entry (the block path rejects it
    // once; without a row every poll re-fetches it and re-counts its parse error).
    const blanked = stored.skip

    if (!(yield this.mempoolDb.insertMempoolTransaction({
        hash: nextTransactionHash,
        source: parseResult["source"],
        destination: parseResult["destination"],
        amount: parseResult["amount"],
        fee: 0,
        data: blanked ? "" : stored.data,
        raw_data: blanked ? null : stored.rawData

    }))) {
        yield this.sleep(3000)
        return { stored: false, valid: false }
    } else {
        const valid = !blanked && !stored.unattributed
            && (parseResult["data"] != null) && (parseResult["data"].length > 0)
        return { stored: true, valid }
    }
}

function* storeMempoolBatches(rawMempool, openDispenserAddresses){
    let validTransactionsCount = 0
    const storedTxids = new Set()
    let i = 0
    while (i < rawMempool.length) {
        let nextRawMempoolChunk = rawMempool.slice(i, i + MEMPOOL_BATCH_SIZE)

        let nextTxsHex = []
        try {
            nextTxsHex = yield this.connector.getRawTransactions(nextRawMempoolChunk)

        } catch (err) {
            logger.error(formatLogLine(`mempool: failed to fetch raw transactions for batch starting at index ${i}: `, err))
            logger.error(formatLogLine("Skipping batch and continuing...", err))
            i = i + MEMPOOL_BATCH_SIZE
            yield this.sleep(1000)
            continue
        }

        for (let nextTxHexIndex = 0; nextTxHexIndex < nextTxsHex.length; nextTxHexIndex++) {
            let nextTxHex = nextTxsHex[nextTxHexIndex]

            if (nextTxHex == null) {
                continue
            }

            // getRawTransactions answers in request order, so the index names the node txid.
            const nodeTxid = nextRawMempoolChunk[nextTxHexIndex]
            const outcome = yield* storeMempoolTransaction.call(
                this, nodeTxid, nextTxHex, nextTxHexIndex, openDispenserAddresses)
            if (outcome.stored) storedTxids.add(nodeTxid)
            if (outcome.valid) {
                validTransactionsCount = validTransactionsCount + 1
            }
        }

        i = i + MEMPOOL_BATCH_SIZE
    }
    return { validTransactionsCount, storedTxids }
}

function fastMempoolDelta(previousTxids, rawMempool){
    const currentTxids = new Set(rawMempool)
    return {
        arrivals: rawMempool.filter((hash) => !previousTxids.has(hash)),
        departures: Array.from(previousTxids).filter((hash) => !currentTxids.has(hash)),
    }
}

function* refreshMempoolRows(rawMempool, nodeMempoolCount, mempoolStartTime, reconcile){
    let validTransactionsCount = 0
    let arrivals = rawMempool.slice()
    let deletedTransactionsCount = 0
    let openDispenserAddresses = null

    // Keep the database-sized anti-join on the slow cadence. Fast polls compare two
    // process-local sets and write only the hashes whose membership changed.
    if (reconcile) {
        // Preserve the reconciler's existing read order and classification snapshot.
        openDispenserAddresses = yield* loadMempoolOpenDispenserAddresses.call(this)
        const deletedInfo = yield this.mempoolDb.deleteAndCompareTxsNotInList(arrivals)
        deletedTransactionsCount = deletedInfo.transactionsDeleted
    } else {
        const delta = fastMempoolDelta(this.mempoolTxids, rawMempool)
        arrivals = delta.arrivals
        if (delta.departures.length > 0) {
            deletedTransactionsCount = yield this.mempoolDb.deleteMempoolTransactions(delta.departures)
        }
    }
    const newArrivalsCount = arrivals.length
    let storedTxids = new Set()
    if (newArrivalsCount > 0) {
        // Load once for the changed txs only; an unchanged fast poll touches no DB rows.
        if (openDispenserAddresses == null) {
            openDispenserAddresses = yield* loadMempoolOpenDispenserAddresses.call(this)
        }
        const stored = yield* storeMempoolBatches.call(this, arrivals, openDispenserAddresses)
        validTransactionsCount = stored.validTransactionsCount
        storedTxids = stored.storedTxids
    }
    let mempoolEndTime = Date.now()
    let timeString = this.millisecondsToTimeString(mempoolEndTime - mempoolStartTime)
    // nodeMempoolCount, not arrivals.length: the latter is only this pass's delta.
    logger.info("Mempool updated! " + (reconcile ? "Reconciled." : "Fast poll.")
        + " Transactions (" + nodeMempoolCount + " in mempool, " + newArrivalsCount + " new, " + validTransactionsCount + " valid, " + deletedTransactionsCount + " less) [" + timeString + "]")
    // Failed arrivals stay absent from the process snapshot and retry on the next
    // fast tick. Successfully stored arrivals and pre-existing txids advance normally.
    return new Set(arrivals.filter((hash) => !storedTxids.has(hash)))
}

async function driveMempoolRows(rawMempool, nodeMempoolCount, mempoolStartTime, reconcile){
    // Drive generator steps so each node and database promise suspends once.
    // Keep skipped transactions free of additional suspensions.

    // Resume each yielded value before another caller can enter this stretch.
    // Keep the outer busy guard held across the entire driver call.

    // Throw rejected waits back into the generator for its local recovery.
    // Return its retry set only after the generator reaches completion.
    const steps = refreshMempoolRows.call(
        this, rawMempool, nodeMempoolCount, mempoolStartTime, reconcile)
    let next = steps.next()
    while (!next.done){
        let settled
        try {
            settled = await next.value
        } catch (err) {
            next = steps.throw(err)
            continue
        }
        next = steps.next(settled)
    }
    return next.value
}

module.exports = {
    async updateMempool(){
        if (this.reorgHaltParked) return
        if (!this.mempoolBusy) {
            let mempoolStartTime = Date.now()
            this.mempoolBusy = true
            let rawMempool = []
            // Mempool size as the node reported it, held separately because
            // deleteAndCompareTxsNotInList below empties and refills rawMempool in place.
            let nodeMempoolCount = 0
            let reconcile = false
            try {
                let rawMempoolUnordered = await this.connector.getRawMempool()
                rawMempool = dedupNodeMempool(rawMempoolUnordered)
                // A halt can park while the RPC is in flight. Do not begin database
                // work from that stale reply after the park has taken effect.
                if (this.reorgHaltParked) {
                    this.mempoolBusy = false
                    return
                }
                // Snapshot the node's total mempool size for the API's getmempool
                // method (deduped count, matching what this cycle actually processes).
                nodeMempoolCount = rawMempool.length
                this.nodeMempoolTxCount = nodeMempoolCount
                this.nodeMempoolUpdatedAt = Date.now()
                reconcile = this.mempoolTxids == null
                    || mempoolStartTime - this.mempoolLastReconcileAt >= MEMPOOL_RECONCILE_INTERVAL_MS
            } catch (error) {
                logger.error(formatLogLine("There were problems getting the mempool, trying again later.", error))
                this.mempoolBusy = false
                return
            }

            try {
                const retryTxids = await driveMempoolRows.call(
                    this, rawMempool, nodeMempoolCount, mempoolStartTime, reconcile)
                this.mempoolTxids = new Set(rawMempool.filter((hash) => !retryTxids.has(hash)))
                // Anchor cadence at pass start. Completion time can fall after the next
                // interval boundary and otherwise turn two 60-second settings into a
                // full reconciliation every 120 seconds.
                if (reconcile) this.mempoolLastReconcileAt = mempoolStartTime
            } finally {
                // Always clear the busy flag, even if a DB or parse operation above threw.
                // Otherwise a single transient failure would leave mempool tracking frozen
                // for the rest of the process lifetime.
                this.mempoolBusy = false
            }
        } else {
            logger.info("Mempool is still busy")
        }
    },
}
