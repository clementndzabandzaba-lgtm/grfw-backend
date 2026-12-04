const router   = require('express').Router()
const bcrypt   = require('bcryptjs')
const jwt      = require('jsonwebtoken')
const { v4: uuidv4 } = require('uuid')
const { requireAuth, JWT_SECRET } = require('../middleware/auth')
const { logAction }    = require('../utils/auditLog')
const { sendResetCode, sendAccountApproved } = require('../utils/email')
const { verifyTransaction } = require('../utils/paystack')
const userRepo = require('../repositories/userRepo')
const pool     = require('../db')

// Shared in-memory user store — write-through cache backed by PostgreSQL.
// superadmin.js imports this same array reference.
const users = []

async function init() {
  const loaded = await userRepo.loadAll()
  users.length = 0
  users.push(...loaded)
  await seedSuperAdmin()
}

async function seedSuperAdmin() {
  const email    = process.env.SUPER_ADMIN_EMAIL    || 'superadmin@grfw.org'
  const password = process.env.SUPER_ADMIN_PASSWORD || 'ChangeMe@2026!'
  const name     = process.env.SUPER_ADMIN_NAME     || 'GRFW Super Admin'

  const existing = users.find((u) => normEmail(u.email) === normEmail(email))
  if (!existing) {
    const superAdmin = {
      id: 'sa-001', name, email,
      role: 'super_admin',
      password: await bcrypt.hash(password, 12),
      country: 'South Africa', isVerified: true, status: 'active',
      avatar: null, isSubscribed: true, subscriptionPlan: null, subscriptionExpiry: null,
      widowhoodCategory: null, registrationFeePaid: true,
      createdAt: new Date().toISOString(),
    }
    users.push(superAdmin)
    await userRepo.insert(superAdmin)
    console.log(`\n  Super Admin seeded: ${email}`)
  } else {
    // Always ensure the super admin stays active and has correct flags
    let changed = false
    if (existing.status !== 'active')           { existing.status = 'active'; changed = true }
    if (!existing.registrationFeePaid)           { existing.registrationFeePaid = true; changed = true }
    if (existing.role !== 'super_admin')         { existing.role = 'super_admin'; changed = true }
    if (changed) {
      await userRepo.update(existing)
      console.log(`  Super Admin record corrected in DB: ${email}`)
    }
  }
}

// ── Widowhood fee tables (ZAR, charged via Paystack) ─────────────────────────
// Registration is a flat R300 for everyone; the monthly subscription depends on the category.
// Keep these in sync with PLANS in frontend/src/lib/org.ts.
const REGISTRATION_FEES = {
  new_to_widowhood: 300,
  mid_widowhood:    300,
  established:      300,
}
const SUBSCRIPTION_FEES = {
  new_to_widowhood: 100,
  mid_widowhood:    150,
  established:      200,
}
const CATEGORY_LABELS = {
  new_to_widowhood: 'New to Widowhood (0–12 months)',
  mid_widowhood:    'Mid Widowhood (1–3 years)',
  established:      'Established (3+ years)',
}

function registrationFee(category) { return REGISTRATION_FEES[category] || REGISTRATION_FEES.established }
function subscriptionFee(category) { return SUBSCRIPTION_FEES[category] || SUBSCRIPTION_FEES.established }

// ── One account per email address ───────────────────────────────────────────
// Emails are compared trimmed and case-insensitively. The check and the push into `users` must
// happen with no `await` in between, so two simultaneous sign-ups can't both pass the check;
// the unique index on lower(email) (initDb.js) is the database-level backstop.
const normEmail  = (e) => String(e || '').trim().toLowerCase()
const emailTaken = (e) => users.some((u) => normEmail(u.email) === normEmail(e))
const looksLikeEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normEmail(e))
const isUniqueViolation = (err) => err && err.code === '23505'

// Emails the account owner that their application was approved. Fire-and-forget: a mail
// problem must never undo or block the approval itself.
function notifyApproved(u) {
  sendAccountApproved({
    toEmail:    u.email,
    name:       u.name,
    role:       u.role,
    monthlyFee: u.role === 'member' ? subscriptionFee(u.widowhoodCategory) : null,
  }).catch((err) => console.error(`  Approval email to ${u.email} failed: ${err.message}`))
}

// Guards against reusing a cheaper or someone else's Paystack payment to unlock access.
function paymentMismatch(tx, { type, userId, amount }) {
  if (tx.currency !== 'ZAR')                        return 'Unexpected payment currency.'
  if (tx.amount < Math.round(amount * 100))         return 'Payment amount does not match the fee.'
  if (tx.metadata?.type !== type)                   return 'Payment type does not match.'
  if (String(tx.metadata?.userId || '') !== String(userId)) return 'Payment does not belong to this account.'
  return null
}

// Atomically marks a Paystack reference as used. Returns false if it was already used,
// so the same payment can never unlock access twice (survives restarts; safe against double-clicks).
async function claimReference(reference, userId, type) {
  const { rowCount } = await pool.query(
    `INSERT INTO used_payment_refs (reference, "userId", type) VALUES ($1, $2, $3) ON CONFLICT (reference) DO NOTHING`,
    [reference, String(userId), type]
  )
  return rowCount === 1
}

const FRONTEND_URL = () => process.env.FRONTEND_URL || 'https://grfw-frontend.vercel.app'
const BACKEND_URL  = () => process.env.BACKEND_URL  || 'https://grfw-backend-production.up.railway.app'

const sign = (user) => jwt.sign(
  { id: user.id, email: user.email, role: user.role, name: user.name },
  JWT_SECRET,
  { expiresIn: '7d' }
)

const safeUser = (u) => ({
  id: u.id, name: u.name, email: u.email, role: u.role,
  country: u.country, isVerified: u.isVerified, status: u.status,
  avatar: u.avatar || null, createdAt: u.createdAt,
  isSubscribed:         u.isSubscribed         || false,
  subscriptionPlan:     u.subscriptionPlan     || null,
  subscriptionExpiry:   u.subscriptionExpiry   || null,
  widowhoodCategory:    u.widowhoodCategory    || null,
  registrationFeePaid:  !!u.registrationFeePaid,
})

// POST /api/auth/login
router.post('/login', async (req, res) => {
  const { email, password } = req.body
  if (!email || !password) return res.status(400).json({ success: false, error: 'Email and password are required.' })

  const user = users.find((u) => normEmail(u.email) === normEmail(email))
  if (!user) return res.status(401).json({ success: false, error: 'Invalid email or password.' })

  const passwordMatch = await bcrypt.compare(password, user.password)
  if (!passwordMatch) return res.status(401).json({ success: false, error: 'Invalid email or password.' })

  if (user.status === 'pending_payment') {
    return res.status(403).json({
      success: false,
      error: 'Your registration fee has not been paid. Complete payment to activate your account.',
      code: 'PENDING_PAYMENT',
      userId: user.id,
      widowhoodCategory: user.widowhoodCategory,
      amount: registrationFee(user.widowhoodCategory),
    })
  }
  if (user.status === 'pending_admin')      return res.status(403).json({ success: false, error: 'Your account is pending approval by a GRFW administrator.', code: 'PENDING_ADMIN' })
  if (user.status === 'pending_superadmin') return res.status(403).json({ success: false, error: 'Your admin account request is pending approval by GRFW leadership.', code: 'PENDING_SUPERADMIN' })
  if (user.status === 'rejected')           return res.status(403).json({ success: false, error: 'Your account was not approved.', code: 'REJECTED' })
  if (user.status === 'suspended')          return res.status(403).json({ success: false, error: 'Your account has been suspended. Please contact GRFW support.', code: 'SUSPENDED' })

  res.json({ success: true, data: { token: sign(user), user: safeUser(user) } })
})

// POST /api/auth/register
router.post('/register', async (req, res) => {
  const { name, email, password, country, role, avatar, profile, widowhoodCategory } = req.body
  if (!name || !email || !password) return res.status(400).json({ success: false, error: 'Name, email, and password are required.' })
  if (password.length < 8) return res.status(400).json({ success: false, error: 'Password must be at least 8 characters.' })
  if (!looksLikeEmail(email)) return res.status(400).json({ success: false, error: 'Please enter a valid email address.' })
  const DUPLICATE = 'An account with this email already exists. Please sign in instead, or use "Forgot password" if you can\'t remember your password.'
  if (emailTaken(email)) return res.status(409).json({ success: false, error: DUPLICATE })

  const hashedPassword = await bcrypt.hash(password, 12)
  // Re-check after the await: another sign-up with this email may have finished meanwhile.
  if (emailTaken(email)) return res.status(409).json({ success: false, error: DUPLICATE })

  const requestedRole = role === 'admin' ? 'admin' : 'member'
  const validCategory = ['new_to_widowhood', 'mid_widowhood', 'established'].includes(widowhoodCategory)
    ? widowhoodCategory : 'established'

  // Admins go to pending_superadmin; members must pay before activation
  const status = requestedRole === 'admin' ? 'pending_superadmin' : 'pending_payment'

  const newUser = {
    id: uuidv4(), name: name.trim(), email: normEmail(email),
    role: requestedRole, password: hashedPassword,
    country: country || 'Unknown', isVerified: false, status,
    avatar: avatar || null, profile: profile || {},
    isSubscribed: false, subscriptionPlan: null, subscriptionExpiry: null,
    widowhoodCategory: requestedRole === 'member' ? validCategory : null,
    registrationFeePaid: requestedRole === 'admin',  // admins skip payment
    createdAt: new Date().toISOString(),
  }
  users.push(newUser)
  try {
    await userRepo.insert(newUser)
  } catch (err) {
    // Remove from in-memory so state doesn't diverge from DB
    users.splice(users.indexOf(newUser), 1)
    if (isUniqueViolation(err)) return res.status(409).json({ success: false, error: DUPLICATE })
    console.error('DB insert failed during register:', err.message, err.stack)
    return res.status(500).json({ success: false, error: 'Account could not be created. Please try again.' })
  }

  const fee = requestedRole === 'member' ? registrationFee(validCategory) : 0

  res.status(201).json({
    success: true,
    message: requestedRole === 'admin'
      ? 'Your admin request has been submitted and is awaiting super admin approval.'
      : 'Account created. Please pay the registration fee to activate your account.',
    data: {
      userId: newUser.id,
      status,
      role: requestedRole,
      widowhoodCategory: newUser.widowhoodCategory,
      registrationFee: fee,
      categoryLabel: CATEGORY_LABELS[validCategory] || '',
    },
  })
})

// GET /api/auth/me
router.get('/me', requireAuth, (req, res) => {
  const user = users.find((u) => u.id === req.user.id)
  if (!user) return res.status(404).json({ success: false, error: 'User not found.' })
  res.json({ success: true, data: safeUser(user) })
})

// GET /api/auth/pending
router.get('/pending', requireAuth, (req, res) => {
  const caller = users.find((u) => u.id === req.user.id)
  if (!caller || !['admin', 'super_admin'].includes(caller.role)) return res.status(403).json({ success: false, error: 'Insufficient permissions.' })
  res.json({ success: true, data: users.filter((u) => u.status === 'pending_admin').map(safeUser) })
})

// GET /api/auth/pending-admins
router.get('/pending-admins', requireAuth, (req, res) => {
  const caller = users.find((u) => u.id === req.user.id)
  if (!caller || caller.role !== 'super_admin') return res.status(403).json({ success: false, error: 'Only super admins can view pending admin requests.' })
  res.json({ success: true, data: users.filter((u) => u.status === 'pending_superadmin').map(safeUser) })
})

// PATCH /api/auth/approve/:id
router.patch('/approve/:id', requireAuth, async (req, res) => {
  const caller = users.find((u) => u.id === req.user.id)
  if (!caller || !['admin', 'super_admin'].includes(caller.role)) return res.status(403).json({ success: false, error: 'Insufficient permissions.' })
  const target = users.find((u) => u.id === req.params.id)
  if (!target) return res.status(404).json({ success: false, error: 'User not found.' })

  if (target.status === 'pending_admin' && ['admin', 'super_admin'].includes(caller.role)) {
    target.status = 'active'
  } else if (target.status === 'pending_superadmin' && caller.role === 'super_admin') {
    target.status = 'active'
  } else {
    return res.status(403).json({ success: false, error: 'You do not have permission to approve this account.' })
  }

  try {
    await userRepo.update(target)
  } catch (err) {
    console.error('DB update failed during approve:', err.message, err.stack)
    return res.status(500).json({ success: false, error: 'Approval could not be saved to database. Please try again.' })
  }
  logAction({ actorName: caller.name, actorId: caller.id, actorRole: caller.role, action: target.role === 'admin' ? 'APPROVED_ADMIN' : 'APPROVED_MEMBER', target: `${target.name} (${target.email})`, risk: target.role === 'admin' ? 'high' : 'low' })
  notifyApproved(target)
  res.json({ success: true, message: `${target.name}'s account has been approved. They have been notified by email.`, data: safeUser(target) })
})

// PATCH /api/auth/reject/:id
router.patch('/reject/:id', requireAuth, async (req, res) => {
  const caller = users.find((u) => u.id === req.user.id)
  if (!caller || !['admin', 'super_admin'].includes(caller.role)) return res.status(403).json({ success: false, error: 'Insufficient permissions.' })
  const target = users.find((u) => u.id === req.params.id)
  if (!target) return res.status(404).json({ success: false, error: 'User not found.' })

  target.status = 'rejected'
  target.rejectionReason = req.body.reason || 'Application not approved.'
  try {
    await userRepo.update(target)
  } catch (err) {
    console.error('DB update failed during reject:', err.message, err.stack)
    return res.status(500).json({ success: false, error: 'Rejection could not be saved. Please try again.' })
  }
  logAction({ actorName: caller.name, actorId: caller.id, actorRole: caller.role, action: target.role === 'admin' ? 'REJECTED_ADMIN' : 'REJECTED_MEMBER', target: `${target.name} (${target.email})`, risk: 'medium' })
  res.json({ success: true, message: `${target.name}'s account has been rejected.` })
})

// GET /api/auth/all
router.get('/all', requireAuth, (req, res) => {
  const caller = users.find((u) => u.id === req.user.id)
  if (!caller || !['admin', 'super_admin'].includes(caller.role)) return res.status(403).json({ success: false, error: 'Insufficient permissions.' })
  res.json({ success: true, data: users.filter((u) => u.role !== 'super_admin').map(safeUser) })
})

// PATCH /api/auth/members/:id/status
router.patch('/members/:id/status', requireAuth, async (req, res) => {
  const caller = users.find((u) => u.id === req.user.id)
  if (!caller || !['admin', 'super_admin'].includes(caller.role)) return res.status(403).json({ success: false, error: 'Insufficient permissions.' })
  const { status } = req.body
  if (!['active', 'suspended'].includes(status)) return res.status(400).json({ success: false, error: 'Status must be "active" or "suspended".' })
  const target = users.find((u) => u.id === req.params.id)
  if (!target) return res.status(404).json({ success: false, error: 'Member not found.' })
  if (target.role !== 'member') return res.status(403).json({ success: false, error: 'Admins can only suspend member accounts.' })
  if (status === 'active' && target.role === 'member' && !target.registrationFeePaid) return res.status(400).json({ success: false, error: 'This member has not paid the R300 registration fee, so the account cannot be activated.' })
  const wasPending = String(target.status || '').startsWith('pending')
  target.status = status
  await userRepo.update(target).catch((err) => console.error('DB update failed:', err.message))
  if (status === 'active' && wasPending) notifyApproved(target)
  logAction({ actorName: caller.name, actorId: caller.id, actorRole: caller.role, action: status === 'suspended' ? 'SUSPENDED_MEMBER' : 'REACTIVATED_MEMBER', target: `${target.name} (${target.email})`, risk: 'medium' })
  res.json({ success: true, message: `${target.name} has been ${status === 'suspended' ? 'suspended' : 'reactivated'}.`, data: safeUser(target) })
})

// POST /api/auth/admin/add-user
router.post('/admin/add-user', requireAuth, async (req, res) => {
  const caller = users.find((u) => u.id === req.user.id)
  if (!caller || !['admin', 'super_admin'].includes(caller.role)) return res.status(403).json({ success: false, error: 'Insufficient permissions.' })
  const { name, email, password, role, widowhoodCategory } = req.body
  if (!name || !email || !password) return res.status(400).json({ success: false, error: 'Name, email, and password are required.' })
  if (password.length < 8) return res.status(400).json({ success: false, error: 'Password must be at least 8 characters.' })
  const requestedRole = ['member', 'admin'].includes(role) ? role : 'member'
  if (!looksLikeEmail(email)) return res.status(400).json({ success: false, error: 'Please enter a valid email address.' })
  const DUPLICATE = 'An account with that email already exists.'
  if (emailTaken(email)) return res.status(409).json({ success: false, error: DUPLICATE })
  const hashedPassword = await bcrypt.hash(password, 12)
  if (emailTaken(email)) return res.status(409).json({ success: false, error: DUPLICATE })

  const validCategory = ['new_to_widowhood', 'mid_widowhood', 'established'].includes(widowhoodCategory) ? widowhoodCategory : 'established'
  // No free accounts: members added by an admin still pay the R300 registration fee when they first log in.
  const status = requestedRole === 'admin' ? 'pending_admin' : 'pending_payment'

  const newUser = {
    id: uuidv4(), name: name.trim(), email: normEmail(email),
    role: requestedRole, password: hashedPassword,
    country: req.body.country || '', isVerified: true, status,
    avatar: null, profile: {},
    isSubscribed: false, subscriptionPlan: null, subscriptionExpiry: null,
    widowhoodCategory: requestedRole === 'member' ? validCategory : null,
    registrationFeePaid: requestedRole === 'admin',  // only admins skip payment
    createdAt: new Date().toISOString(), addedBy: caller.name,
  }
  users.push(newUser)
  try {
    await userRepo.insert(newUser)
  } catch (err) {
    users.splice(users.indexOf(newUser), 1)
    if (isUniqueViolation(err)) return res.status(409).json({ success: false, error: DUPLICATE })
    console.error('DB insert failed during admin/add-user:', err.message, err.stack)
    return res.status(500).json({ success: false, error: 'Account could not be saved to database. Please try again.' })
  }
  logAction({ actorName: caller.name, actorId: caller.id, actorRole: caller.role, action: `CREATED_${requestedRole.toUpperCase()}`, target: `${newUser.name} (${newUser.email}) — status: ${status}`, risk: requestedRole === 'admin' ? 'high' : 'low' })
  res.status(201).json({
    success: true,
    message: requestedRole === 'admin' ? `Admin account created. Approve it from the Approvals page before ${name} can log in.` : `Member account created. ${name} must pay the R300 registration fee on first login, then be approved and subscribe.`,
    data: safeUser(newUser),
  })
})

// PATCH /api/auth/admin/users/:id/status
router.patch('/admin/users/:id/status', requireAuth, async (req, res) => {
  const caller = users.find((u) => u.id === req.user.id)
  if (!caller || !['admin', 'super_admin'].includes(caller.role)) return res.status(403).json({ success: false, error: 'Insufficient permissions.' })
  const { status } = req.body
  if (!['active', 'suspended'].includes(status)) return res.status(400).json({ success: false, error: 'Status must be "active" or "suspended".' })
  const target = users.find((u) => u.id === req.params.id)
  if (!target) return res.status(404).json({ success: false, error: 'User not found.' })
  if (target.id === caller.id) return res.status(400).json({ success: false, error: 'You cannot suspend your own account.' })
  if (target.role === 'super_admin') return res.status(403).json({ success: false, error: 'Cannot modify a super admin account.' })
  if (status === 'active' && target.status === 'pending_superadmin' && caller.role !== 'super_admin') return res.status(403).json({ success: false, error: 'Only the super admin can approve admin applications.' })
  if (status === 'active' && target.role === 'member' && !target.registrationFeePaid) return res.status(400).json({ success: false, error: 'This member has not paid the R300 registration fee, so the account cannot be activated.' })
  const wasPending = String(target.status || '').startsWith('pending')
  target.status = status
  await userRepo.update(target).catch((err) => console.error('DB update failed:', err.message))
  if (status === 'active' && wasPending) notifyApproved(target)
  logAction({ actorName: caller.name, actorId: caller.id, actorRole: caller.role, action: status === 'suspended' ? 'SUSPENDED_USER' : 'REACTIVATED_USER', target: `${target.name} (${target.email})`, risk: 'medium' })
  res.json({ success: true, message: `${target.name} ${status === 'suspended' ? 'suspended' : 'reactivated'}.`, data: safeUser(target) })
})

// DELETE /api/auth/admin/users/:id
router.delete('/admin/users/:id', requireAuth, async (req, res) => {
  const caller = users.find((u) => u.id === req.user.id)
  if (!caller || !['admin', 'super_admin'].includes(caller.role)) return res.status(403).json({ success: false, error: 'Insufficient permissions.' })
  const idx = users.findIndex((u) => u.id === req.params.id)
  if (idx === -1) return res.status(404).json({ success: false, error: 'User not found.' })
  const target = users[idx]
  if (target.id === caller.id) return res.status(400).json({ success: false, error: 'You cannot delete your own account.' })
  if (target.role === 'super_admin') return res.status(403).json({ success: false, error: 'Cannot delete a super admin account.' })
  // Delete from the database first, so a failed delete can't make the account reappear after a restart.
  try {
    await userRepo.remove(target.id)
  } catch (err) {
    console.error('DB remove failed:', err.message)
    return res.status(500).json({ success: false, error: 'The account could not be deleted. Please try again.' })
  }
  const at = users.indexOf(target)
  if (at !== -1) users.splice(at, 1)
  logAction({ actorName: caller.name, actorId: caller.id, actorRole: caller.role, action: 'DELETED_USER', target: `${target.name} (${target.email}) — status: ${target.status}`, risk: 'high' })
  res.json({ success: true, message: `${target.name}'s account has been deleted.` })
})

// GET /api/auth/admin-stats
router.get('/admin-stats', requireAuth, (req, res) => {
  const caller = users.find((u) => u.id === req.user.id)
  if (!caller || !['admin', 'super_admin'].includes(caller.role)) return res.status(403).json({ success: false, error: 'Insufficient permissions.' })

  const pendingMembers   = users.filter((u) => u.status === 'pending_admin').map(safeUser)
  const activeMembers    = users.filter((u) => u.role === 'member' && u.status === 'active')
  const recentlyApproved = [...activeMembers].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()).slice(0, 5).map(safeUser)

  const { jobs }         = require('./jobs')
  const { skills }       = require('./skills')
  const { articles }     = require('./news')
  const { events }       = require('./events')
  const { publications } = require('./publications')

  res.json({
    success: true,
    data: {
      totalMembers:    activeMembers.length,
      activeJobs:      jobs.filter((j) => j.isActive).length,
      publishedSkills: skills.filter((s) => s.published).length,
      publishedNews:   articles.filter((a) => a.published).length,
      publishedEvents: events.filter((e) => e.published).length,
      publishedPubs:   publications.filter((p) => p.published).length,
      pendingMembers,
      recentlyApproved,
    },
  })
})

// ── Subscriptions (ZAR, category-based) ──────────────────────────────────────

router.get('/subscription', requireAuth, (req, res) => {
  const user = users.find((u) => u.id === req.user.id)
  if (!user) return res.status(404).json({ success: false, error: 'User not found.' })
  const now = new Date()
  const isActive = user.isSubscribed && user.subscriptionExpiry && new Date(user.subscriptionExpiry) > now
  if (user.isSubscribed && !isActive) {
    user.isSubscribed = false; user.subscriptionPlan = null
    userRepo.update(user).catch((err) => console.error('DB update failed:', err.message))
  }
  const monthlyFee = subscriptionFee(user.widowhoodCategory)
  res.json({
    success: true,
    data: {
      isSubscribed: isActive,
      subscriptionPlan:   user.subscriptionPlan,
      subscriptionExpiry: user.subscriptionExpiry,
      widowhoodCategory:  user.widowhoodCategory,
      monthlyFee,
      daysRemaining: isActive ? Math.ceil((new Date(user.subscriptionExpiry) - now) / (1000 * 60 * 60 * 24)) : 0,
    },
  })
})

// POST /api/auth/paystack/initialize-subscription — return reference for Paystack popup
router.post('/paystack/initialize-subscription', requireAuth, async (req, res) => {
  const user = users.find((u) => u.id === req.user.id)
  if (!user) return res.status(404).json({ success: false, error: 'User not found.' })
  if (user.role !== 'member') return res.status(403).json({ success: false, error: 'Subscriptions are for member accounts only.' })
  const amount = subscriptionFee(user.widowhoodCategory)
  res.json({ success: true, data: { reference: `sub-${user.id}-${Date.now()}`, email: user.email, amount, currency: 'ZAR' } })
})

// POST /api/auth/paystack/verify-subscription — verifies Paystack transaction and activates subscription
router.post('/paystack/verify-subscription', requireAuth, async (req, res) => {
  const { reference } = req.body
  if (!reference) return res.status(400).json({ success: false, error: 'reference is required.' })
  const user = users.find((u) => u.id === req.user.id)
  if (!user) return res.status(404).json({ success: false, error: 'User not found.' })
  try {
    const result = await verifyTransaction(reference)
    if (!result.status || result.data?.status !== 'success') {
      return res.status(402).json({ success: false, error: 'Payment not completed. Please try again.' })
    }
    const problem = paymentMismatch(result.data, { type: 'sub', userId: user.id, amount: subscriptionFee(user.widowhoodCategory) })
    if (problem) return res.status(400).json({ success: false, error: problem })
    if (!(await claimReference(result.data.reference, user.id, 'sub'))) {
      return res.status(400).json({ success: false, error: 'This payment has already been used.' })
    }
    // Renewing early extends from the current expiry, so paid days are never lost
    const current = user.subscriptionExpiry ? new Date(user.subscriptionExpiry) : null
    const expiry  = current && current > new Date() ? current : new Date()
    expiry.setMonth(expiry.getMonth() + 1)
    user.isSubscribed = true
    user.subscriptionPlan = 'monthly'
    user.subscriptionExpiry = expiry.toISOString()
    await userRepo.update(user).catch((err) => console.error('DB update failed:', err.message))
    console.log(`  Subscription activated for ${user.email}`)
    res.json({ success: true, message: 'Subscription activated!', data: safeUser(user) })
  } catch (err) {
    console.error('Paystack verify error:', err.message)
    res.status(500).json({ success: false, error: 'Could not verify payment. Please contact support.' })
  }
})

// POST /api/auth/cancel-subscription
router.post('/cancel-subscription', requireAuth, async (req, res) => {
  const user = users.find((u) => u.id === req.user.id)
  if (!user) return res.status(404).json({ success: false, error: 'User not found.' })
  // Per the Refund & Cancellation Policy: access continues until the end of the paid month.
  // Subscriptions never auto-renew, so cancelling just records the intent.
  user.subscriptionPlan = 'cancelled'
  await userRepo.update(user).catch((err) => console.error('DB update failed:', err.message))
  const until = user.subscriptionExpiry ? new Date(user.subscriptionExpiry).toDateString() : null
  res.json({ success: true, message: until
    ? `Subscription cancelled. You keep access until ${until}. You will not be charged again.`
    : 'Subscription cancelled. You will not be charged again.' })
})

// ── Registration payment (Paystack) ──────────────────────────────────────────

// POST /api/auth/paystack/verify-registration — called after Paystack popup succeeds
router.post('/paystack/verify-registration', async (req, res) => {
  const { userId, reference } = req.body
  if (!userId || !reference) return res.status(400).json({ success: false, error: 'userId and reference are required.' })
  const user = users.find((u) => u.id === userId)
  if (!user) return res.status(404).json({ success: false, error: 'User not found.' })
  if (user.registrationFeePaid) return res.json({ success: true, message: 'Already paid.', data: safeUser(user) })
  try {
    const result = await verifyTransaction(reference)
    if (!result.status || result.data?.status !== 'success') {
      return res.status(402).json({ success: false, error: 'Payment not completed. Please try again.' })
    }
    const problem = paymentMismatch(result.data, { type: 'registration', userId: user.id, amount: registrationFee(user.widowhoodCategory) })
    if (problem) return res.status(400).json({ success: false, error: problem })
    if (!(await claimReference(result.data.reference, user.id, 'registration'))) {
      return res.status(400).json({ success: false, error: 'This payment has already been used.' })
    }
    user.status              = 'pending_admin'
    user.registrationFeePaid = true
    user.isVerified          = true
    await userRepo.update(user).catch((err) => console.error('DB update failed:', err.message))
    logAction({ actorName: 'Paystack', actorId: 'system', actorRole: 'system', action: 'REGISTRATION_PAID', target: `${user.name} (${user.email})`, risk: 'low' })
    console.log(`  Registration paid — pending admin: ${user.email}`)
    res.json({ success: true, message: 'Payment confirmed! Your application is now under review.', data: safeUser(user) })
  } catch (err) {
    console.error('Paystack verify error:', err.message)
    res.status(500).json({ success: false, error: 'Could not verify payment. Please contact support.' })
  }
})

// ── Password Reset ────────────────────────────────────────────────────────────

// Reset codes live only in memory. Security rules:
//  • the code is ONLY ever sent by email: never returned in a response, never logged;
//  • the response is identical whether or not the email has an account (no account discovery);
//  • a code allows at most MAX_RESET_ATTEMPTS wrong guesses, then it is destroyed.
const crypto = require('crypto')
const resetCodes = []
const RESET_CODE_TTL_MS  = 90 * 1000
const MAX_RESET_ATTEMPTS = 5
const RESET_SENT_MESSAGE = 'If an account exists for that email, a 6-digit reset code has been sent to it. The code expires in 90 seconds.'
const findResetEntry = (email) => resetCodes.find((r) => r.email === normEmail(email))
const dropResetEntry = (entry) => { const i = resetCodes.indexOf(entry); if (i !== -1) resetCodes.splice(i, 1) }

router.post('/forgot-password', async (req, res) => {
  const { email } = req.body
  if (!email) return res.status(400).json({ success: false, error: 'Email is required.' })
  const user = users.find((u) => normEmail(u.email) === normEmail(email))
  if (!user) return res.json({ success: true, message: RESET_SENT_MESSAGE })

  const previous = findResetEntry(email)
  if (previous) dropResetEntry(previous)

  const code = String(crypto.randomInt(100000, 1000000))
  resetCodes.push({ email: normEmail(email), code, expiresAt: Date.now() + RESET_CODE_TTL_MS, attempts: 0 })

  const emailResult = await sendResetCode(user.email, code, user.name)
  if (!emailResult.sent) console.error(`  Password reset email could not be sent to ${user.email}${emailResult.error ? `: ${emailResult.error}` : ' (email is not configured)'}`)

  res.json({ success: true, message: RESET_SENT_MESSAGE })
})

router.post('/verify-reset-code', (req, res) => {
  const { email, code } = req.body
  if (!email || !code) return res.status(400).json({ success: false, error: 'Email and code are required.' })
  const entry = findResetEntry(email)
  if (!entry) return res.status(400).json({ success: false, error: 'Invalid or expired code. Please request a new one.', code: 'EXPIRED' })
  if (Date.now() > entry.expiresAt) {
    dropResetEntry(entry)
    return res.status(400).json({ success: false, error: 'Code expired. Request a new one.', code: 'EXPIRED' })
  }
  if (entry.code !== String(code).trim()) {
    entry.attempts += 1
    if (entry.attempts >= MAX_RESET_ATTEMPTS) {
      dropResetEntry(entry)
      return res.status(400).json({ success: false, error: 'Too many incorrect attempts. Please request a new code.', code: 'EXPIRED' })
    }
    return res.status(400).json({ success: false, error: `Invalid reset code. ${MAX_RESET_ATTEMPTS - entry.attempts} attempt(s) left.` })
  }
  entry.verified = true
  res.json({ success: true, message: 'Code verified. You may now set a new password.' })
})

router.post('/reset-password', async (req, res) => {
  const { email, code, newPassword } = req.body
  if (!email || !code || !newPassword) return res.status(400).json({ success: false, error: 'Email, code, and new password are required.' })
  if (newPassword.length < 8) return res.status(400).json({ success: false, error: 'Password must be at least 8 characters.' })
  const entry = findResetEntry(email)
  if (!entry || !entry.verified || entry.code !== String(code).trim()) return res.status(400).json({ success: false, error: 'Invalid or unverified reset code. Please start over.' })
  if (Date.now() > entry.expiresAt + 60000) {
    dropResetEntry(entry)
    return res.status(400).json({ success: false, error: 'Session expired. Please request a new reset code.', code: 'EXPIRED' })
  }
  const user = users.find((u) => normEmail(u.email) === normEmail(email))
  if (!user) return res.status(404).json({ success: false, error: 'User not found.' })
  user.password  = await bcrypt.hash(newPassword, 12)
  user.updatedAt = new Date().toISOString()
  await userRepo.update(user).catch((err) => console.error('DB update failed:', err.message))
  dropResetEntry(entry)
  res.json({ success: true, message: 'Password updated successfully. You can now sign in with your new password.' })
})

module.exports = { router, users, init, subscriptionFee, notifyApproved }
