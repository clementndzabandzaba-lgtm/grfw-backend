// Emails members before (and when) their one-month subscription runs out.
// Runs hourly. Each (member, expiry, kind) is claimed in subscription_reminders before sending,
// so a reminder is sent at most once — across restarts — and renewing (new expiry) starts afresh.
const pool = require('../db')
const { users, subscriptionFee } = require('../routes/auth')
const { sendSubscriptionReminder } = require('../utils/email')

const HOUR = 60 * 60 * 1000
const DAY  = 24 * HOUR

// Which reminder (if any) is due for a member whose subscription ends at `expiry`.
function dueKind(expiry, now = Date.now()) {
  const left = new Date(expiry).getTime() - now
  if (Number.isNaN(left))  return null
  if (left <= 0)           return left > -3 * DAY ? 'expired' : null   // don't email long-lapsed accounts
  if (left <= DAY)         return '1d'
  if (left <= 3 * DAY)     return '3d'
  return null
}

async function claim(userId, expiry, kind) {
  const { rowCount } = await pool.query(
    `INSERT INTO subscription_reminders ("userId", expiry, kind) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [userId, expiry, kind]
  )
  return rowCount === 1
}

async function release(userId, expiry, kind) {
  await pool.query(`DELETE FROM subscription_reminders WHERE "userId"=$1 AND expiry=$2 AND kind=$3`, [userId, expiry, kind])
}

async function runOnce() {
  const frontendUrl = process.env.FRONTEND_URL || 'https://grfw-frontend.vercel.app'
  let sent = 0
  for (const u of users) {
    if (u.role !== 'member' || !u.subscriptionExpiry || !u.email) continue
    const kind = dueKind(u.subscriptionExpiry)
    if (!kind) continue
    try {
      if (!(await claim(u.id, u.subscriptionExpiry, kind))) continue
      const result = await sendSubscriptionReminder({
        toEmail:      u.email,
        name:         u.name,
        kind,
        expiry:       u.subscriptionExpiry,
        monthlyFee:   subscriptionFee(u.widowhoodCategory),
        subscribeUrl: `${frontendUrl}/subscribe`,
      })
      if (result.sent) sent++
      // Retry next hour if Resend rejected it (but not when email simply isn't configured).
      else if (result.error) await release(u.id, u.subscriptionExpiry, kind)
    } catch (err) {
      console.error(`  [reminders] ${u.email}: ${err.message}`)
    }
  }
  if (sent) console.log(`  [reminders] Sent ${sent} subscription reminder(s)`)
}

function start() {
  const tick = () => runOnce().catch((err) => console.error(`  [reminders] run failed: ${err.message}`))
  tick()
  setInterval(tick, HOUR)
  console.log('  [reminders] Subscription reminder job scheduled (hourly)')
}

module.exports = { start, runOnce, dueKind }
