const { Resend }    = require('resend')
const nodemailer    = require('nodemailer')

let resend = null

function getClient() {
  if (resend) return resend
  if (!process.env.RESEND_API_KEY) return null
  resend = new Resend(process.env.RESEND_API_KEY)
  return resend
}

// ── Emails to members (reset codes, subscription reminders) ─────────────────
// Preferred order:
//   1. Resend with a verified domain (RESEND_API_KEY + EMAIL_FROM)  — best deliverability
//   2. The foundation's Gmail account (CONTACT_EMAIL_USER + CONTACT_EMAIL_PASS app password)
//   3. Resend test sender — only reaches the Resend account owner
let gmail = null
function getGmail() {
  if (gmail) return gmail
  if (!process.env.CONTACT_EMAIL_USER || !process.env.CONTACT_EMAIL_PASS) return null
  gmail = nodemailer.createTransport({
    service: 'gmail',
    auth: { user: process.env.CONTACT_EMAIL_USER, pass: process.env.CONTACT_EMAIL_PASS },
  })
  return gmail
}

const memberEmailConfigured = () => !!(getGmail() || getClient())

async function sendToMember({ to, subject, html }) {
  try {
    const client = getClient()
    if (client && process.env.EMAIL_FROM) {
      const { error } = await client.emails.send({ from: process.env.EMAIL_FROM, to, subject, html })
      return error ? { sent: false, error: error.message } : { sent: true, via: 'resend' }
    }
    const transport = getGmail()
    if (transport) {
      await transport.sendMail({ from: `"GRFW Portal" <${process.env.CONTACT_EMAIL_USER}>`, to, subject, html })
      return { sent: true, via: 'gmail' }
    }
    if (client) {
      const { error } = await client.emails.send({ from: 'GRFW Portal <onboarding@resend.dev>', to, subject, html })
      return error ? { sent: false, error: error.message } : { sent: true, via: 'resend-test' }
    }
    return { sent: false }
  } catch (err) {
    return { sent: false, error: err.message }
  }
}

/**
 * Send the password reset OTP to the user's email.
 */
async function sendResetCode(toEmail, code, name = 'there') {
  if (!memberEmailConfigured()) {
    console.log(`  [EMAIL] Password reset email for ${toEmail} not sent (set CONTACT_EMAIL_USER/PASS or RESEND_API_KEY to send real emails)`)
    return { sent: false }
  }

  const html = `
    <!DOCTYPE html>
    <html>
    <body style="font-family:Arial,sans-serif;background:#f0e8ff;padding:40px 0;margin:0">
      <div style="max-width:480px;margin:0 auto;background:white;border-radius:24px;overflow:hidden;box-shadow:0 8px 40px rgba(74,0,170,0.15)">
        <div style="background:linear-gradient(135deg,#1a0042,#4a00aa);padding:32px;text-align:center">
          <h1 style="color:#d97706;font-size:22px;margin:0;letter-spacing:1px">GRFW</h1>
          <p style="color:rgba(255,255,255,0.7);font-size:13px;margin:4px 0 0">GRFW Global Resilience Widows Foundation</p>
        </div>
        <div style="padding:40px 32px;text-align:center">
          <h2 style="color:#4a00aa;font-size:20px;margin:0 0 8px">Password Reset Code</h2>
          <p style="color:#6b7280;font-size:14px;margin:0 0 28px">
            Hi ${name}, enter this 6-digit code on the reset screen.<br/>
            It expires in <strong>90 seconds</strong>.
          </p>
          <div style="background:#f5f0ff;border:2px solid #4a00aa;border-radius:16px;padding:24px;margin:0 0 24px">
            <span style="font-size:48px;font-weight:bold;letter-spacing:12px;color:#4a00aa">${code}</span>
          </div>
          <p style="color:#9ca3af;font-size:12px;margin:0">
            If you did not request this, ignore this email — your password will not change.
          </p>
        </div>
        <div style="background:#f9f7ff;padding:16px;text-align:center;border-top:1px solid #ede0ff">
          <p style="color:#d97706;font-size:12px;margin:0">Empower • Support • Transform • Thrive</p>
        </div>
      </div>
    </body>
    </html>
  `

  const result = await sendToMember({ to: toEmail, subject: `${code} — Your GRFW Password Reset Code`, html })
  if (result.sent) console.log(`  Password reset code sent to ${toEmail} (via ${result.via})`)
  else console.error(`  Password reset email to ${toEmail} failed: ${result.error}`)
  return result
}

/**
 * Forward a contact form submission to grfwportal@gmail.com.
 * Requires CONTACT_EMAIL_USER and CONTACT_EMAIL_PASS (Gmail App Password) in env.
 */
async function sendContactEmail({ name, email, country, subject, message }) {
  const apiKey = process.env.RESEND_API_KEY
  if (!apiKey) {
    console.log(`  [CONTACT] Would send email from ${email}: ${subject}  (set RESEND_API_KEY to enable)`)
    return { sent: false }
  }
  const resendClient = new Resend(apiKey)

  const html = `
    <!DOCTYPE html>
    <html>
    <body style="font-family:Arial,sans-serif;background:#f0e8ff;padding:40px 0;margin:0">
      <div style="max-width:560px;margin:0 auto;background:white;border-radius:20px;overflow:hidden;box-shadow:0 8px 40px rgba(74,0,170,0.12)">
        <div style="background:linear-gradient(135deg,#1a0042,#4a00aa);padding:28px 32px">
          <h1 style="color:#d97706;font-size:20px;margin:0;letter-spacing:1px">GRFW Portal</h1>
          <p style="color:rgba(255,255,255,0.65);font-size:12px;margin:4px 0 0">New Contact Form Submission</p>
        </div>
        <div style="padding:32px">
          <table style="width:100%;border-collapse:collapse;font-size:14px;color:#374151">
            <tr><td style="padding:8px 0;color:#6b7280;width:120px">From</td><td style="padding:8px 0;font-weight:600">${name}</td></tr>
            <tr><td style="padding:8px 0;color:#6b7280">Email</td><td style="padding:8px 0"><a href="mailto:${email}" style="color:#4a00aa">${email}</a></td></tr>
            <tr><td style="padding:8px 0;color:#6b7280">Country</td><td style="padding:8px 0">${country || '—'}</td></tr>
            <tr><td style="padding:8px 0;color:#6b7280">Subject</td><td style="padding:8px 0;font-weight:600">${subject}</td></tr>
          </table>
          <div style="margin-top:20px;padding:20px;background:#f9f7ff;border-left:4px solid #4a00aa;border-radius:0 12px 12px 0">
            <p style="margin:0;font-size:14px;color:#374151;line-height:1.7;white-space:pre-wrap">${message}</p>
          </div>
        </div>
        <div style="background:#f9f7ff;padding:16px 32px;border-top:1px solid #ede0ff;text-align:center">
          <p style="color:#d97706;font-size:11px;margin:0">Empower • Support • Transform • Thrive</p>
        </div>
      </div>
    </body>
    </html>
  `

  try {
    const { error } = await resendClient.emails.send({
      from:     'GRFW Contact Form <onboarding@resend.dev>',
      to:       'grfwportal@gmail.com',
      replyTo:  `${name} <${email}>`,
      subject:  `[GRFW Contact] ${subject}`,
      html,
    })
    if (error) {
      console.error(`  Contact email failed: ${error.message}`)
      return { sent: false, error: error.message }
    }
    console.log(`  Contact email sent: ${subject} (from ${email})`)
    return { sent: true }
  } catch (err) {
    console.error(`  Contact email failed: ${err.message}`)
    return { sent: false, error: err.message }
  }
}

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

/**
 * Remind a member that their subscription is about to end (or has ended).
 * kind: '3d' | '1d' | 'expired'
 */
async function sendSubscriptionReminder({ toEmail, name, kind, expiry, monthlyFee, subscribeUrl }) {
  const endsOn = new Date(expiry).toLocaleString('en-ZA', {
    timeZone: 'Africa/Johannesburg', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit',
  })

  const copy = {
    '3d': {
      subject: 'Your GRFW subscription ends in 3 days',
      heading: 'Your subscription ends in 3 days',
      body:    `Your GRFW membership is active until <strong>${endsOn}</strong>. Renew before then to keep access to your courses, jobs, mentorship and community.`,
    },
    '1d': {
      subject: 'Reminder: your GRFW subscription ends tomorrow',
      heading: 'Your subscription ends tomorrow',
      body:    `Your GRFW membership ends on <strong>${endsOn}</strong>. After that your account will not be accessible until you renew.`,
    },
    expired: {
      subject: 'Your GRFW subscription has ended',
      heading: 'Your subscription has ended',
      body:    `Your GRFW membership ended on <strong>${endsOn}</strong>, so your account is no longer accessible. Renew now to get your access back straight away.`,
    },
  }[kind]

  if (!memberEmailConfigured()) {
    console.log(`  [EMAIL] Subscription reminder (${kind}) for ${toEmail}  (set CONTACT_EMAIL_USER/PASS or RESEND_API_KEY to send real emails)`)
    return { sent: false }
  }

  const html = `
    <!DOCTYPE html>
    <html>
    <body style="font-family:Arial,sans-serif;background:#f0e8ff;padding:40px 0;margin:0">
      <div style="max-width:520px;margin:0 auto;background:white;border-radius:24px;overflow:hidden;box-shadow:0 8px 40px rgba(74,0,170,0.15)">
        <div style="background:linear-gradient(135deg,#1a0042,#4a00aa);padding:32px;text-align:center">
          <h1 style="color:#d97706;font-size:22px;margin:0;letter-spacing:1px">GRFW</h1>
          <p style="color:rgba(255,255,255,0.7);font-size:13px;margin:4px 0 0">GRFW Global Resilience Widows Foundation</p>
        </div>
        <div style="padding:36px 32px">
          <h2 style="color:#4a00aa;font-size:20px;margin:0 0 16px">${copy.heading}</h2>
          <p style="color:#374151;font-size:14px;line-height:1.7;margin:0 0 12px">Hi ${escapeHtml(name || 'there')},</p>
          <p style="color:#374151;font-size:14px;line-height:1.7;margin:0 0 20px">${copy.body}</p>
          <div style="background:#f5f0ff;border-radius:14px;padding:16px 20px;margin:0 0 24px;font-size:14px;color:#374151">
            Your monthly plan: <strong style="color:#4a00aa">R${monthlyFee}</strong> for one month. Subscriptions do not renew automatically.
          </div>
          <div style="text-align:center;margin:0 0 24px">
            <a href="${subscribeUrl}" style="display:inline-block;background:#d97706;color:white;text-decoration:none;font-weight:bold;padding:14px 32px;border-radius:12px;font-size:15px">Renew my subscription</a>
          </div>
          <p style="color:#9ca3af;font-size:12px;line-height:1.6;margin:0">
            If the button doesn't work, copy this link into your browser:<br/>
            <a href="${subscribeUrl}" style="color:#4a00aa">${subscribeUrl}</a>
          </p>
        </div>
        <div style="background:#f9f7ff;padding:16px;text-align:center;border-top:1px solid #ede0ff">
          <p style="color:#d97706;font-size:12px;margin:0">Empower • Support • Transform • Thrive</p>
        </div>
      </div>
    </body>
    </html>
  `

  const result = await sendToMember({ to: toEmail, subject: copy.subject, html })
  if (result.sent) console.log(`  Subscription reminder (${kind}) sent to ${toEmail} (via ${result.via})`)
  else console.error(`  Reminder email (${kind}) to ${toEmail} failed: ${result.error}`)
  return result
}

/**
 * Tell someone their account application has been approved.
 * Members are pointed to log in and subscribe; admins to the admin panel.
 */
async function sendAccountApproved({ toEmail, name, role, monthlyFee }) {
  if (!memberEmailConfigured()) {
    console.log(`  [EMAIL] Account approved email for ${toEmail}  (set CONTACT_EMAIL_USER/PASS or RESEND_API_KEY to send real emails)`)
    return { sent: false }
  }
  const site     = process.env.FRONTEND_URL || 'https://grfw-frontend.vercel.app'
  const isAdmin  = role === 'admin' || role === 'super_admin'
  const url      = isAdmin ? `${site}/admin` : `${site}/auth/login`
  const subject  = isAdmin ? 'Your GRFW admin account has been approved' : 'Welcome to GRFW: your account has been approved'
  const body     = isAdmin
    ? `Your application to become a GRFW administrator has been approved. You can now sign in to the admin panel.`
    : `Good news! The GRFW team has reviewed your application and your membership has been <strong>approved</strong>.`
  const nextStep = isAdmin ? '' : `
          <div style="background:#f5f0ff;border-radius:14px;padding:16px 20px;margin:0 0 24px;font-size:14px;color:#374151;line-height:1.7">
            <strong style="color:#4a00aa">Next step:</strong> sign in and activate your monthly subscription${monthlyFee ? ` (<strong>R${monthlyFee}</strong> for one month)` : ''}
            to unlock your courses, job board, mentorship and community.
          </div>`

  const html = `
    <!DOCTYPE html>
    <html>
    <body style="font-family:Arial,sans-serif;background:#f0e8ff;padding:40px 0;margin:0">
      <div style="max-width:520px;margin:0 auto;background:white;border-radius:24px;overflow:hidden;box-shadow:0 8px 40px rgba(74,0,170,0.15)">
        <div style="background:linear-gradient(135deg,#1a0042,#4a00aa);padding:32px;text-align:center">
          <h1 style="color:#d97706;font-size:22px;margin:0;letter-spacing:1px">GRFW</h1>
          <p style="color:rgba(255,255,255,0.7);font-size:13px;margin:4px 0 0">GRFW Global Resilience Widows Foundation</p>
        </div>
        <div style="padding:36px 32px">
          <h2 style="color:#4a00aa;font-size:20px;margin:0 0 16px">Your account has been approved 🎉</h2>
          <p style="color:#374151;font-size:14px;line-height:1.7;margin:0 0 12px">Hi ${escapeHtml(name || 'there')},</p>
          <p style="color:#374151;font-size:14px;line-height:1.7;margin:0 0 20px">${body}</p>
          ${nextStep}
          <div style="text-align:center;margin:0 0 24px">
            <a href="${url}" style="display:inline-block;background:#d97706;color:white;text-decoration:none;font-weight:bold;padding:14px 32px;border-radius:12px;font-size:15px">${isAdmin ? 'Go to the admin panel' : 'Sign in to GRFW'}</a>
          </div>
          <p style="color:#9ca3af;font-size:12px;line-height:1.6;margin:0">
            If the button doesn't work, copy this link into your browser:<br/>
            <a href="${url}" style="color:#4a00aa">${url}</a>
          </p>
        </div>
        <div style="background:#f9f7ff;padding:16px;text-align:center;border-top:1px solid #ede0ff">
          <p style="color:#d97706;font-size:12px;margin:0">Empower • Support • Transform • Thrive</p>
        </div>
      </div>
    </body>
    </html>
  `
  const result = await sendToMember({ to: toEmail, subject, html })
  if (result.sent) console.log(`  Account approved email sent to ${toEmail} (via ${result.via})`)
  else console.error(`  Account approved email to ${toEmail} failed: ${result.error}`)
  return result
}

module.exports = { sendResetCode, sendContactEmail, sendSubscriptionReminder, sendAccountApproved }
