const pool = require('./db')

function ts() {
  return new Date().toISOString()
}

async function initDb() {
  console.log(`[${ts()}] [initDb] Starting database initialisation`)

  // ── Schema check: does the users table have the 'name' column? ────────────
  const schemaQuery = `
    SELECT column_name FROM information_schema.columns
    WHERE table_name = 'users' AND column_name = 'name'
  `
  console.log(`[${ts()}] [initDb] Checking users table schema (looking for 'name' column)`)
  let colCheck
  try {
    const result = await pool.query(schemaQuery)
    colCheck = result.rows
    console.log(`[${ts()}] [initDb] Schema check result: ${colCheck.length} row(s) returned`)
  } catch (err) {
    console.error(`[${ts()}] [initDb] ERROR during schema check query`)
    console.error(`[${ts()}] [initDb] Query: ${schemaQuery.trim()}`)
    console.error(`[${ts()}] [initDb] ${err.message}`)
    console.error(err.stack)
    throw err
  }

  if (colCheck.length === 0) {
    // Table exists with wrong schema (id + data only) — drop and recreate
    console.log(`[${ts()}] [initDb] 'name' column missing — dropping users table for recreation`)
    try {
      await pool.query('DROP TABLE IF EXISTS users CASCADE')
      console.log(`[${ts()}] [initDb] users table dropped`)
    } catch (err) {
      console.error(`[${ts()}] [initDb] ERROR dropping users table: ${err.message}`)
      console.error(err.stack)
      throw err
    }
  }

  // ── Users table ───────────────────────────────────────────────────────────
  const createUsersSQL = `
    CREATE TABLE IF NOT EXISTS users (
      id                    TEXT PRIMARY KEY,
      name                  TEXT NOT NULL,
      email                 TEXT NOT NULL,
      role                  TEXT NOT NULL DEFAULT 'member',
      password              TEXT NOT NULL,
      country               TEXT,
      "isVerified"          INTEGER NOT NULL DEFAULT 0,
      status                TEXT NOT NULL DEFAULT 'pending_payment',
      avatar                TEXT,
      profile               TEXT,
      "isSubscribed"        INTEGER NOT NULL DEFAULT 0,
      "subscriptionPlan"    TEXT,
      "subscriptionExpiry"  TEXT,
      "rejectionReason"     TEXT,
      "widowhoodCategory"   TEXT DEFAULT 'established',
      "registrationFeePaid" INTEGER NOT NULL DEFAULT 0,
      "createdAt"           TEXT NOT NULL,
      "updatedAt"           TEXT
    )
  `
  console.log(`[${ts()}] [initDb] Creating users table (if not exists)`)
  try {
    await pool.query(createUsersSQL)
    console.log(`[${ts()}] [initDb] users table ready`)
  } catch (err) {
    console.error(`[${ts()}] [initDb] ERROR creating users table: ${err.message}`)
    console.error(err.stack)
    throw err
  }

  // Migrate existing tables — add new columns if they don't exist yet
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS "widowhoodCategory" TEXT DEFAULT 'established'`)
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS "registrationFeePaid" INTEGER NOT NULL DEFAULT 0`)

  // ── Content tables — simple id + JSON blob ────────────────────────────────
  const contentTables = ['skills', 'news', 'publications', 'events', 'jobs', 'mentors', 'audit_logs', 'approved_mentors', 'mentor_applications']
  for (const table of contentTables) {
    const sql = `
      CREATE TABLE IF NOT EXISTS "${table}" (
        id   TEXT PRIMARY KEY,
        data TEXT NOT NULL
      )
    `
    console.log(`[${ts()}] [initDb] Creating table '${table}' (if not exists)`)
    try {
      await pool.query(sql)
      console.log(`[${ts()}] [initDb] '${table}' table ready`)
    } catch (err) {
      console.error(`[${ts()}] [initDb] ERROR creating '${table}' table: ${err.message}`)
      console.error(`[${ts()}] [initDb] Query: ${sql.trim()}`)
      console.error(err.stack)
      throw err
    }
  }

  // ── One account per email (database-level backstop) ───────────────────────
  // Skipped (with a warning) if old duplicate accounts already exist, so startup never fails;
  // remove the duplicates in the admin panel and it is created on the next restart.
  const { rows: dupes } = await pool.query(
    `SELECT lower(trim(email)) AS email, COUNT(*)::int AS n FROM users GROUP BY lower(trim(email)) HAVING COUNT(*) > 1`
  )
  if (dupes.length) {
    console.warn(`[${ts()}] [initDb] WARNING: ${dupes.length} email(s) are used by more than one account: ${dupes.map((d) => d.email).join(', ')}. Delete the extra accounts so the unique-email rule can be enforced in the database.`)
  } else {
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users (lower(trim(email)))`)
    console.log(`[${ts()}] [initDb] unique email index ready`)
  }

  // ── Paystack references already used to unlock access ─────────────────────
  // Persisted so a payment can't be replayed after a server restart.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS used_payment_refs (
      reference  TEXT PRIMARY KEY,
      "userId"   TEXT NOT NULL,
      type       TEXT NOT NULL,
      "usedAt"   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `)
  console.log(`[${ts()}] [initDb] 'used_payment_refs' table ready`)

  // ── Subscription reminder emails already sent ─────────────────────────────
  // One row per (member, expiry date, reminder kind) so nobody gets the same email twice.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS subscription_reminders (
      "userId"  TEXT NOT NULL,
      expiry    TEXT NOT NULL,
      kind      TEXT NOT NULL,
      "sentAt"  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY ("userId", expiry, kind)
    )
  `)
  console.log(`[${ts()}] [initDb] 'subscription_reminders' table ready`)

  // ── Donations confirmed by Paystack ───────────────────────────────────────
  await pool.query(`
    CREATE TABLE IF NOT EXISTS donations (
      reference     TEXT PRIMARY KEY,
      amount        NUMERIC(12,2) NOT NULL,
      currency      TEXT NOT NULL DEFAULT 'ZAR',
      "donorName"   TEXT,
      "donorEmail"  TEXT,
      "paidAt"      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `)
  console.log(`[${ts()}] [initDb] 'donations' table ready`)

  console.log(`[${ts()}] [initDb] All database tables ready ✓`)
}

module.exports = initDb
