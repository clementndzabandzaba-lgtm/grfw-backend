const pool = require('../db')

// Paystack returns metadata as an object, but older/other integrations may send a JSON string.
function metaOf(tx) {
  const m = tx?.metadata
  if (!m) return {}
  if (typeof m === 'string') { try { return JSON.parse(m) } catch { return {} } }
  return m
}

const isDonation = (tx) => tx?.status === 'success' && metaOf(tx).type === 'donation'

/**
 * Save a donation from a Paystack transaction that has ALREADY been verified with the Paystack API.
 * Safe to call more than once for the same payment (callback page + webhook): the reference is unique.
 * Returns true if this call saved it.
 */
async function recordFromTransaction(tx) {
  if (!isDonation(tx)) return false
  const meta = metaOf(tx)
  const { rowCount } = await pool.query(
    `INSERT INTO donations (reference, amount, currency, "donorName", "donorEmail", "paidAt")
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (reference) DO NOTHING`,
    [
      tx.reference,
      tx.amount / 100,                                   // Paystack amounts are in cents
      tx.currency || 'ZAR',
      meta.name || 'Anonymous Donor',
      tx.customer?.email || null,
      tx.paid_at || tx.paidAt || new Date().toISOString(),
    ]
  )
  return rowCount === 1
}

async function list() {
  const { rows } = await pool.query(
    `SELECT reference, amount::float AS amount, currency, "donorName", "donorEmail", "paidAt"
     FROM donations ORDER BY "paidAt" DESC`
  )
  return rows
}

module.exports = { recordFromTransaction, list, isDonation }
