// Fresh Smiles Dental — backend server
//
// This is the "private" part of the system. Unlike booking.html and billing.html,
// which run in a patient's browser where anyone could view the code, this file
// only ever runs on a private server. That's why it's the only place allowed to
// hold the Stripe SECRET key and the database connection string.
//
// Storage: a real Postgres database (Neon), not a local file. A local file
// on Render's free tier can be wiped whenever the service restarts — a real
// external database persists independently of that.

const express = require('express');
const cors = require('cors');
const path = require('path');
const { Pool } = require('pg');
const { Resend } = require('resend');

const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;
if (!STRIPE_SECRET_KEY) {
  console.warn('Warning: STRIPE_SECRET_KEY is not set. Payment endpoints will fail until it is.');
}
const stripe = require('stripe')(STRIPE_SECRET_KEY);

const RESEND_API_KEY = process.env.RESEND_API_KEY;
if (!RESEND_API_KEY) {
  console.warn('Warning: RESEND_API_KEY is not set. Emails will be skipped until it is.');
}
const resend = RESEND_API_KEY ? new Resend(RESEND_API_KEY) : null;
const EMAIL_FROM = 'Fresh Smiles Dental <appointments@freshsmilesnow.com>';

// The patient-facing domain, used to build links in emails (e.g. the "pay
// your balance" link). Overridable via env var in case the domain changes.
const PUBLIC_SITE_URL = process.env.PUBLIC_SITE_URL || 'https://freshsmilenow.com';

// Where the office itself gets notified whenever a new appointment is booked
// (by a patient on the website, or by Rose over the phone).
// Supports multiple recipients — set OFFICE_EMAIL to a single address or a
// comma-separated list (e.g. "you@gmail.com,office@gmail.com").
const OFFICE_EMAIL = process.env.OFFICE_EMAIL;
const OFFICE_EMAILS = OFFICE_EMAIL ? OFFICE_EMAIL.split(',').map(e => e.trim()).filter(Boolean) : [];
if (OFFICE_EMAILS.length === 0) {
  console.warn('Warning: OFFICE_EMAIL is not set. The office will not receive new-booking notifications.');
}

// Sending an email is never allowed to break the actual booking/payment
// request it's attached to — if Resend isn't configured yet, or the send
// fails for any reason, we log it and move on rather than throwing.
// `to` can be a single address or an array of addresses.
async function sendEmail(to, subject, html) {
  const recipients = Array.isArray(to) ? to.filter(Boolean) : (to ? [to] : []);
  if (!resend || recipients.length === 0) return false;
  try {
    const result = await resend.emails.send({ from: EMAIL_FROM, to: recipients, subject, html });
    if (result && result.error) throw new Error(result.error.message || 'rejected');
    return true;
  } catch (err) {
    console.error('Email send failed:', err.message);
    return false;
  }
}

// Notifies the office whenever a new appointment is booked, whether that
// happened on the website or through Rose on the phone. `source` is just
// a label so staff can tell at a glance how the booking came in.
async function sendOfficeBookingNotification(booking, source, opts = {}) {
  if (OFFICE_EMAILS.length === 0) return false;
  const dateLabel = formatDateLabel(booking.date);
  const insuranceProvider = booking.insuranceProvider || booking.insurance_provider || '';
  const insuranceMemberId = booking.insuranceMemberId || booking.insurance_member_id || '';
  const insuranceGroupNumber = booking.insuranceGroupNumber || booking.insurance_group_number || '';
  const insuranceNotes = booking.insuranceNotes || booking.insurance_notes || '';

  return sendEmail(
    OFFICE_EMAILS,
    `${opts.subjectTag ? '[' + opts.subjectTag + '] ' : ''}New appointment booked — ${booking.name}, ${dateLabel}`,
    `${opts.bannerHtml || ''}<p>A new appointment was just booked${source ? ' (' + source + ')' : ''}:</p>
     <p>
       <strong>Patient:</strong> ${booking.name}<br>
       <strong>Phone:</strong> ${booking.phone || 'not given'}<br>
       <strong>Email:</strong> ${booking.email || 'not given'}<br>
       <strong>Date of birth:</strong> ${booking.dateOfBirth || booking.date_of_birth || 'not given'}<br>
       <strong>Home address:</strong> ${booking.homeAddress || booking.home_address || 'not given'}<br>
       <strong>Insurance provider:</strong> ${insuranceProvider || 'not given'}<br>
       <strong>Insurance member ID:</strong> ${insuranceMemberId || 'not given'}<br>
       <strong>Insurance group number:</strong> ${insuranceGroupNumber || 'not given'}<br>
       <strong>Insurance notes:</strong> ${insuranceNotes || 'not given'}<br>
       <strong>Date:</strong> ${dateLabel}<br>
       <strong>Time:</strong> ${booking.time}<br>
       <strong>Reason:</strong> ${booking.reason || 'not given'}
     </p>`
  );
}

// Same money-formatting the frontends use, so amounts look identical in
// emails as they do in the browser.
function formatMoney(n) {
  return Number(n || 0).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

// Emails a patient a direct link to pay their balance, along with the
// invoice code and amount spelled out in plain text (in case the link
// doesn't come through, or they're reading on a device where tapping
// links is inconvenient). Only ever called for unpaid balances — there's
// no reason to send a "pay this" link for something already paid.
async function sendBalanceEmail(invoice) { if (await require('./balance-sms')(invoice, PUBLIC_SITE_URL, formatMoney)) return;
  if (!invoice.email) return;
  const payLink = `${PUBLIC_SITE_URL}/billing.html?invoice=${encodeURIComponent(invoice.id)}`;
  await sendEmail(
    invoice.email,
    `A balance is ready for you — ${formatMoney(invoice.amount)}`,
    `<p>Hi ${(invoice.name || '').split(' ')[0] || 'there'},</p>
     <p>A balance of <strong>${formatMoney(invoice.amount)}</strong> is ready to be paid at <strong>Fresh Smiles Dental</strong>.</p>
     <p><strong>Invoice code:</strong> ${invoice.id}</p>
     <p><a href="${payLink}">Click here to pay your balance</a></p>
     <p>Or go to ${PUBLIC_SITE_URL}/billing.html and enter your invoice code above.</p>`
  );
}

// Notifies the office whenever a patient actually pays a balance online,
// same pattern as the new-booking notification — so staff know money came
// in without needing to check the Balances tab. `source` distinguishes a
// normal payment from one recovered via the Stripe webhook safety net.
async function sendOfficePaymentNotification(invoice, source) {
  if (OFFICE_EMAILS.length === 0) return;
  const amountFormatted = formatMoney(invoice.amount);
  await sendEmail(
    OFFICE_EMAILS,
    `Payment received — ${invoice.name}, ${amountFormatted}`,
    `<p>A balance was just paid${source ? ' (' + source + ')' : ''}:</p>
     <p>
       <strong>Patient:</strong> ${invoice.name}<br>
       <strong>Amount:</strong> ${amountFormatted}<br>
       <strong>Invoice:</strong> ${invoice.id}<br>
       <strong>Phone:</strong> ${invoice.phone || 'not given'}<br>
       <strong>Email:</strong> ${invoice.email || 'not given'}
     </p>`
  );
}

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.warn('Warning: DATABASE_URL is not set. Database endpoints will fail until it is.');
}
const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS bookings (
      id SERIAL PRIMARY KEY,
      date TEXT NOT NULL,
      time TEXT NOT NULL,
      name TEXT NOT NULL,
      phone TEXT,
      email TEXT,
      reason TEXT,
      booked_at TIMESTAMPTZ,
      arrived_at TIMESTAMPTZ,
      walk_in BOOLEAN DEFAULT FALSE
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS invoices (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT,
      email TEXT,
      amount NUMERIC NOT NULL,
      status TEXT NOT NULL DEFAULT 'unpaid',
      created_at TIMESTAMPTZ,
      paid_at TIMESTAMPTZ,
      stripe_payment_intent_id TEXT
    );
  `);
  // Safe to run even if the table already exists without these columns —
  // IF NOT EXISTS means it's a no-op on a database that already has them.
  await pool.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS email TEXT;`);
  await pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS insurance_provider TEXT;`);
  await pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS insurance_member_id TEXT;`);
  await pool.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS insurance_provider TEXT;`);
  await pool.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS insurance_member_id TEXT;`);
  await pool.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS insurance_status TEXT NOT NULL DEFAULT 'not_billed';`);
  await pool.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS insurance_group_number TEXT;`);
  await pool.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS insurance_notes TEXT;`);
  await pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS cancelled BOOLEAN DEFAULT FALSE;`);
  await pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS archived BOOLEAN DEFAULT FALSE;`);
  await pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS visit_status TEXT NOT NULL DEFAULT 'scheduled';`);
  await pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS date_of_birth TEXT;`);
  await pool.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS home_address TEXT;`);
  await pool.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS archived BOOLEAN DEFAULT FALSE;`);
  await pool.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS date_of_birth TEXT;`);
  await pool.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS home_address TEXT;`);
  console.log('Database ready.');
}

function genInvoiceId() {
  return 'INV-' + Math.random().toString(36).slice(2, 7).toUpperCase();
}

// Convert a database row (snake_case) into the shape the frontend expects (camelCase)
function bookingRowToJson(row) {
  return {
    id: row.id,
    date: row.date,
    time: row.time,
    name: row.name,
    phone: row.phone || '',
    email: row.email || '',
    dateOfBirth: row.date_of_birth || '',
    homeAddress: row.home_address || '',
    reason: row.reason || '',
    insuranceProvider: row.insurance_provider || '',
    insuranceMemberId: row.insurance_member_id || '',
    bookedAt: row.booked_at ? row.booked_at.toISOString() : null,
    arrivedAt: row.arrived_at ? row.arrived_at.toISOString() : undefined,
    walkIn: row.walk_in || undefined,
    visitStatus: row.visit_status || (row.arrived_at ? 'waiting' : 'scheduled'),
    cancelled: !!row.cancelled,
    archived: !!row.archived
  };
}

function invoiceRowToJson(row) {
  return {
    id: row.id,
    name: row.name,
    phone: row.phone || '',
    email: row.email || '',
    dateOfBirth: row.date_of_birth || '',
    homeAddress: row.home_address || '',
    insuranceProvider: row.insurance_provider || '',
    insuranceMemberId: row.insurance_member_id || '',
    insuranceGroupNumber: row.insurance_group_number || '',
    insuranceNotes: row.insurance_notes || '',
    insuranceStatus: row.insurance_status || 'not_billed',
    amount: Number(row.amount),
    status: row.status,
    createdAt: row.created_at ? row.created_at.toISOString() : null,
    paidAt: row.paid_at ? row.paid_at.toISOString() : undefined,
    stripePaymentIntentId: row.stripe_payment_intent_id || undefined,
    archived: !!row.archived
  };
}

// ---- Staff authentication ----
//
// Protects the staff dashboard and staff-only data endpoints with a simple
// shared username/password (HTTP Basic Auth). This is intentionally simple —
// one shared login for the office, not per-employee accounts — but it's
// real protection: without it, anyone with the URL could see every
// patient's name, phone, insurance, and revenue.
const STAFF_USERNAME = process.env.STAFF_USERNAME || 'staff';
const STAFF_PASSWORD = process.env.STAFF_PASSWORD;

const crypto = require('crypto');
const { splitName, parseDob, to24h } = require('./rose-dentrix');
// Staff sign-in cookie (lets staff log in with a normal form instead of the
// browser's Basic-auth popup). Stateless: an HMAC of the staff password, so
// changing STAFF_PASSWORD signs everyone out.
function staffCookieValue() {
  return crypto.createHmac('sha256', STAFF_PASSWORD || 'x').update('fs-staff-session').digest('hex');
}
function hasStaffCookie(req) {
  const m = /(?:^|;\s*)fs_staff=([a-f0-9]+)/.exec(req.headers.cookie || '');
  if (!m || !STAFF_PASSWORD) return false;
  const a = Buffer.from(m[1]);
  const b = Buffer.from(staffCookieValue());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function requireStaffAuth(req, res, next) {
  if (!STAFF_PASSWORD) {
    // Fail closed: if no password has been configured, staff routes are
    // locked out entirely rather than silently left open.
    return res.status(503).send('Staff area is not yet configured. Set STAFF_PASSWORD on the server.');
  }
  if (hasStaffCookie(req)) return next();
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Basic ')) {
    if (req.method === 'GET' && !req.originalUrl.startsWith('/api') && req.accepts('html')) {
      return res.redirect('/staff-login?next=' + encodeURIComponent(req.originalUrl));
    }
    res.set('WWW-Authenticate', 'Basic realm="Fresh Smiles Staff"');
    return res.status(401).send('Authentication required.');
  }
  const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8');
  const separatorIndex = decoded.indexOf(':');
  const user = decoded.slice(0, separatorIndex);
  const pass = decoded.slice(separatorIndex + 1);
  if (user === STAFF_USERNAME && pass === STAFF_PASSWORD) {
    return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="Fresh Smiles Staff"');
  return res.status(401).send('Invalid credentials.');
}

const app = express();
app.use(cors());

// Staff sign-in page (password form) — sets the fs_staff cookie.
const staffLoginFails = new Map();
function staffLoginPage(next, msg) {
  const safeNext = /^\/[A-Za-z0-9_\-\/.?=&%]*$/.test(next || '') && !String(next).startsWith('//') ? next : '/staff.html';
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Staff sign in</title><style>body{font-family:system-ui,sans-serif;background:#F6F8F6;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}form{background:#fff;padding:32px;border-radius:14px;box-shadow:0 4px 24px rgba(0,0,0,.08);width:300px}h1{font-size:20px;margin:0 0 16px;color:#14261F}input{width:100%;box-sizing:border-box;padding:12px;border:1px solid #DCE4DF;border-radius:8px;font-size:16px;margin-bottom:12px}button{width:100%;padding:12px;background:#167567;color:#fff;border:0;border-radius:8px;font-size:16px;cursor:pointer}p{color:#B3432F;font-size:14px;margin:0 0 12px}</style></head><body><form method="post" action="/staff-login"><h1>Fresh Smiles Staff</h1>' + (msg ? '<p>' + msg + '</p>' : '') + '<input type="password" name="password" placeholder="Staff password" autofocus autocomplete="current-password"><input type="hidden" name="next" value="' + safeNext + '"><button>Sign in</button></form></body></html>';
}
app.get('/staff-login', (req, res) => {
  res.type('html').send(staffLoginPage(req.query.next, ''));
});
app.post('/staff-login', express.urlencoded({ extended: false }), (req, res) => {
  if (!STAFF_PASSWORD) return res.status(503).send('Staff area is not yet configured.');
  const ip = req.ip || 'x';
  const rec = staffLoginFails.get(ip) || { n: 0, t: Date.now() };
  if (Date.now() - rec.t > 15 * 60 * 1000) { rec.n = 0; rec.t = Date.now(); }
  if (rec.n >= 10) return res.status(429).type('html').send(staffLoginPage(req.body.next, 'Too many attempts. Try again in 15 minutes.'));
  const a = Buffer.from(String(req.body.password || ''));
  const b = Buffer.from(STAFF_PASSWORD);
  if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
    staffLoginFails.delete(ip);
    res.set('Set-Cookie', 'fs_staff=' + staffCookieValue() + '; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax');
    const n = String(req.body.next || '');
    return res.redirect(/^\/[A-Za-z0-9_\-\/.?=&%]*$/.test(n) && !n.startsWith('//') ? n : '/staff.html');
  }
  rec.n++; staffLoginFails.set(ip, rec);
  res.status(401).type('html').send(staffLoginPage(req.body.next, 'Wrong password.'));
});

// Stripe webhook — the safety net for online payments. If a patient's
// connection drops right after Stripe successfully charges them but before
// their browser can call /confirm, this is what still marks the invoice
// paid. Must be registered BEFORE express.json(), since Stripe's signature
// verification needs the raw, unparsed request body — not JSON-parsed.
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET;
if (!STRIPE_WEBHOOK_SECRET) {
  console.warn('Warning: STRIPE_WEBHOOK_SECRET is not set. Payments will only be recorded if the patient\'s browser successfully confirms them — set this up in Stripe + Render for a reliable backstop.');
}
app.post('/webhooks/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
  let event;
  try {
    if (!STRIPE_WEBHOOK_SECRET) {
      // No signing secret configured — can't verify this request actually
      // came from Stripe, so refuse it rather than trust it blindly.
      return res.status(400).send('Webhook signing secret not configured.');
    }
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Stripe webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  if (event.type === 'payment_intent.succeeded') {
    const paymentIntent = event.data.object;
    const invoiceId = paymentIntent.metadata && paymentIntent.metadata.invoiceId;
    if (invoiceId) {
      try {
        // Idempotent — if the patient's browser already confirmed this
        // payment normally, don't mark it paid (and email a receipt) again.
        const existing = await pool.query('SELECT * FROM invoices WHERE id = $1 AND archived = FALSE', [invoiceId]);
        if (existing.rows.length > 0 && existing.rows[0].status !== 'paid') {
          const result = await pool.query(
            `UPDATE invoices SET status = 'paid', paid_at = $1, stripe_payment_intent_id = $2 WHERE id = $3 AND archived = FALSE RETURNING *`,
            [new Date(), paymentIntent.id, invoiceId]
          );
          const invoice = invoiceRowToJson(result.rows[0]);
          if (invoice.email) {
            const amountFormatted = invoice.amount.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
            sendEmail(
              invoice.email,
              `Payment received — ${amountFormatted}`,
              `<p>Hi ${invoice.name.split(' ')[0]},</p>
               <p>This confirms your payment to <strong>Fresh Smiles Dental</strong>:</p>
               <p><strong>${amountFormatted}</strong> — invoice ${invoice.id}</p>
               <p>Thank you!</p>`
            ).catch(err => console.error('Payment receipt email failed:', err.message));
          }
          sendOfficePaymentNotification(invoice, 'via webhook').catch(err => console.error('Office payment notification failed:', err.message));
        }
      } catch (err) {
        console.error('Stripe webhook: failed to mark invoice paid:', err.message);
      }
    }
  }

  res.json({ received: true });
});

app.use(express.json());

// This route must come BEFORE express.static, so requesting staff.html
// directly always requires login rather than being served as a plain file.
app.get('/staff.html', requireStaffAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'staff.html'));
});

app.use(express.static(path.join(__dirname, 'public')));

// ---- Booking endpoints ----

// Get all bookings for one date (used to show how many patients are
// already booked in each slot — informational only, doesn't block booking)
app.get('/api/bookings/:date', async (req, res) => {
  try {
    // Public endpoint — anyone can call this without logging in, so it must
    // never return patient names, contact info, or health info. It exists
    // only to power the "already booked" count per time slot on
    // booking.html. Full patient details for a date require staff auth via
    // GET /api/bookings instead.
    const result = await pool.query('SELECT time FROM bookings WHERE date = $1 AND cancelled = FALSE AND archived = FALSE ORDER BY time', [req.params.date]);
    res.json(result.rows.map(r => ({ time: r.time })));
  } catch (err) {
    res.status(500).json({ error: 'Database error: ' + err.message });
  }
});

function formatDateLabel(dateStr) {
  const d = new Date(dateStr + 'T00:00:00');
  return d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
}

// Create a new booking
app.post('/api/bookings', async (req, res) => {
  const { date, time, name, phone, email, reason, insuranceProvider, insuranceMemberId, dateOfBirth, homeAddress } = req.body;
  if (!date || !time || !name || !phone) {
    return res.status(400).json({ error: 'date, time, name, and phone are required.' });
  }

  // Same safety net as Rose's booking tool — the booking.html date picker
  // already excludes Saturdays and specific closed dates, but that's a
  // frontend-only protection. Enforce it here too, since this endpoint is
  // reachable directly.
  const closedReason = officeClosedReason(date);
  if (closedReason) {
    return res.status(400).json({ error: `${closedReason} Please choose a different day.` });
  }
  if (getDayOfWeek(date) === 0 && timeSlotToMinutes(time) >= timeSlotToMinutes('4:00 PM')) {
    return res.status(400).json({ error: "We're only open until 4 PM on Sundays. Please choose an earlier time or a different day." });
  }

  try {
    // No conflict check — the office can see multiple patients in the same
    // slot (multiple chairs/providers), so overlapping bookings are allowed
    // by design, not a bug.
    const bookedAt = new Date();
    const result = await pool.query(
      `INSERT INTO bookings (date, time, name, phone, email, reason, insurance_provider, insurance_member_id, date_of_birth, home_address, booked_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
      [date, time, name, phone, email || '', reason || '', insuranceProvider || '', insuranceMemberId || '', dateOfBirth || '', homeAddress || '', bookedAt]
    );
    const booking = bookingRowToJson(result.rows[0]);
    res.status(201).json(booking);

    if (email) {
      await sendEmail(
        email,
        `Your appointment is confirmed — ${formatDateLabel(date)}`,
        `<p>Hi ${name.split(' ')[0]},</p>
         <p>Your appointment at <strong>Fresh Smiles Dental</strong> is confirmed:</p>
         <p><strong>${formatDateLabel(date)}</strong> at <strong>${time}</strong></p>
         <p>If you need to change or cancel, please call the office.</p>
         <p>See you soon!</p>`
      );
    }
    await sendOfficeBookingNotification({ ...booking, date }, 'website');
  } catch (err) {
    res.status(500).json({ error: 'Database error: ' + err.message });
  }
});

// Staff view: all upcoming bookings across all dates
app.get('/api/bookings', requireStaffAuth, async (req, res) => {
  try {
    const query = req.query.includeCancelled === 'true'
      ? 'SELECT * FROM bookings WHERE archived = FALSE ORDER BY date, time'
      : 'SELECT * FROM bookings WHERE cancelled = FALSE AND archived = FALSE ORDER BY date, time';
    const result = await pool.query(query);
    const all = result.rows.map(row => bookingRowToJson(row));
    res.json(all);
  } catch (err) {
    res.status(500).json({ error: 'Database error: ' + err.message });
  }
});


const VALID_VISIT_STATUSES = ['scheduled', 'waiting', 'in_room', 'done'];

// Staff: edit an existing appointment / arrived patient record.
app.put('/api/bookings/:id', requireStaffAuth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid booking ID.' });
  const { date, time, name, phone, email, reason, insuranceProvider, insuranceMemberId, dateOfBirth, homeAddress } = req.body;
  if (!date || !time || !name) {
    return res.status(400).json({ error: 'date, time, and name are required.' });
  }
  try {
    const result = await pool.query(
      `UPDATE bookings
       SET date = $1, time = $2, name = $3, phone = $4, email = $5, reason = $6,
           insurance_provider = $7, insurance_member_id = $8, date_of_birth = $9, home_address = $10
       WHERE id = $11 AND archived = FALSE
       RETURNING *`,
      [date, time, name, phone || '', email || '', reason || '', insuranceProvider || '', insuranceMemberId || '', dateOfBirth || '', homeAddress || '', id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'No active booking found.' });
    res.json(bookingRowToJson(result.rows[0]));
  } catch (err) {
    res.status(500).json({ error: 'Database error: ' + err.message });
  }
});

// Staff: update where an arrived patient is in the visit workflow.
app.post('/api/bookings/:id/visit-status', requireStaffAuth, async (req, res) => {
  const id = Number(req.params.id);
  const { status } = req.body;
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid booking ID.' });
  if (!VALID_VISIT_STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid visit status.' });
  try {
    // DOB and home address are optional at booking time, but a patient can't
    // be brought back to a room without them on file — insurance billing and
    // records depend on it. Check right before this specific transition
    // rather than at booking, so online/phone booking stays frictionless.
    if (status === 'in_room') {
      const check = await pool.query('SELECT date_of_birth, home_address FROM bookings WHERE id = $1 AND archived = FALSE', [id]);
      if (check.rows.length === 0) return res.status(404).json({ error: 'No active booking found.' });
      if (!check.rows[0].date_of_birth || !check.rows[0].home_address) {
        return res.status(400).json({
          error: 'Add date of birth and home address for this patient before starting the visit.',
          code: 'MISSING_PATIENT_INFO'
        });
      }
    }
    const result = await pool.query(
      `UPDATE bookings
       SET visit_status = $1,
           arrived_at = CASE WHEN arrived_at IS NULL AND $1 <> 'scheduled' THEN $2 ELSE arrived_at END
       WHERE id = $3 AND archived = FALSE
       RETURNING *`,
      [status, new Date(), id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'No active booking found.' });
    res.json(bookingRowToJson(result.rows[0]));
  } catch (err) {
    res.status(500).json({ error: 'Database error: ' + err.message });
  }
});

// Staff: remove a booking from staff views without permanently deleting it.
app.post('/api/bookings/:id/archive', requireStaffAuth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid booking ID.' });
  try {
    const result = await pool.query(
      `UPDATE bookings SET archived = TRUE, cancelled = TRUE WHERE id = $1 RETURNING *`,
      [id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'No booking found.' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Database error: ' + err.message });
  }
});

// Staff: edit a patient's contact/insurance info everywhere it currently appears.
app.put('/api/patients', requireStaffAuth, async (req, res) => {
  const { oldPhone, oldName, name, phone, email, dateOfBirth, homeAddress, insuranceProvider, insuranceMemberId, insuranceGroupNumber, insuranceNotes } = req.body;
  if (!oldPhone && !oldName) return res.status(400).json({ error: 'Need the current phone or name to find the patient.' });
  if (!name) return res.status(400).json({ error: 'Patient name is required.' });

  function buildPatientMatch(startIndex, values) {
    const matchParts = [];
    let i = startIndex;
    if (oldPhone) { values.push(oldPhone); matchParts.push(`phone = $${i++}`); }
    if (oldName) { values.push(oldName); matchParts.push(`LOWER(TRIM(name)) = LOWER(TRIM($${i++}))`); }
    return '(' + matchParts.join(' OR ') + ')';
  }

  try {
    const bookingValues = [name, phone || '', email || '', dateOfBirth || '', homeAddress || '', insuranceProvider || '', insuranceMemberId || ''];
    const bookingMatch = buildPatientMatch(8, bookingValues);
    await pool.query(
      `UPDATE bookings SET name = $1, phone = $2, email = $3, date_of_birth = $4, home_address = $5, insurance_provider = $6, insurance_member_id = $7
       WHERE archived = FALSE AND ${bookingMatch}`,
      bookingValues
    );

    const invoiceValues = [name, phone || '', email || '', dateOfBirth || '', homeAddress || '', insuranceProvider || '', insuranceMemberId || '', insuranceGroupNumber || '', insuranceNotes || ''];
    const invoiceMatch = buildPatientMatch(10, invoiceValues);
    await pool.query(
      `UPDATE invoices SET name = $1, phone = $2, email = $3, date_of_birth = $4, home_address = $5, insurance_provider = $6, insurance_member_id = $7,
          insurance_group_number = $8, insurance_notes = $9
       WHERE archived = FALSE AND ${invoiceMatch}`,
      invoiceValues
    );

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Database error: ' + err.message });
  }
});

// Staff: remove a patient from the Patients list by archiving that person's matching records.
app.post('/api/patients/archive', requireStaffAuth, async (req, res) => {
  const { phone, name } = req.body;
  if (!phone && !name) return res.status(400).json({ error: 'Need phone or name to archive a patient.' });
  const matchParts = [];
  const values = [];
  if (phone) { values.push(phone); matchParts.push(`phone = $${values.length}`); }
  if (name) { values.push(name); matchParts.push(`LOWER(TRIM(name)) = LOWER(TRIM($${values.length}))`); }
  const whereMatch = '(' + matchParts.join(' OR ') + ')';
  try {
    await pool.query(`UPDATE bookings SET archived = TRUE, cancelled = TRUE WHERE ${whereMatch}`, values);
    await pool.query(`UPDATE invoices SET archived = TRUE WHERE ${whereMatch}`, values);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Database error: ' + err.message });
  }
});

// Strips everything but digits, so "347-555-0134" and "(347) 555 0134"
// match regardless of how a phone number was originally typed.
function normalizeDigits(str) {
  return (str || '').replace(/\D/g, '');
}

// DOB needs smarter handling than plain digit-stripping: "01/15/1990" and
// "1-15-1990" are the same date, but stripped-digit comparison ("01151990"
// vs "1151990") would wrongly treat them as different because of the
// leading zero. Parse into month/day/year as numbers instead, so leading
// zeros don't matter.
function normalizeDob(str) {
  const parts = (str || '').split(/[^\d]+/).filter(Boolean);
  if (parts.length === 3) {
    const [a, b, c] = parts.map(p => parseInt(p, 10));
    return `${a}-${b}-${c}`;
  }
  return normalizeDigits(str);
}

// Simple edit distance, used only to decide when a mismatch is "close
// enough" to ask "is this you?" instead of flatly rejecting — catches a
// realistic single-character typo without loosening the bar so much that
// a stranger could get in by guessing.
function levenshtein(a, b) {
  const dp = [];
  for (let i = 0; i <= a.length; i++) dp.push([i]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[a.length][b.length];
}

// Patient: check in for an existing appointment. Requires name, phone, AND
// date of birth to all match — not just a name, since a public page with
// only name-matching lets anyone check in as anyone else. Matching happens
// in JS (not SQL) so formatting differences (dashes, slashes, spaces) don't
// cause a false mismatch. Only the single matched booking is ever returned
// — never a list of that day's other patients.
// Patient: check in for an existing appointment. Requires name, phone, AND
// date of birth to all match — not just a name, since a public page with
// only name-matching lets anyone check in as anyone else. Matching happens
// in JS (not SQL) so formatting differences (dashes, slashes, spaces) don't
// cause a false mismatch. Only the single matched booking is ever returned
// — never a list of that day's other patients.
//
// If nothing matches exactly, but the name matches exactly and one of
// phone/DOB matches exactly while the other is off by a single character
// (a realistic typo), this asks "is this you?" instead of rejecting — but
// only ever check in for real once the frontend sends confirmBookingId,
// which is only ever handed out after clearing that bar. If more than one
// booking is close enough to be ambiguous, this still rejects outright
// rather than guess which one they meant.
app.post('/api/bookings/:date/checkin', async (req, res) => {
  const { name, phone, dateOfBirth, confirmBookingId } = req.body;
  const date = req.params.date;

  if (confirmBookingId) {
    try {
      const result = await pool.query(
        'SELECT * FROM bookings WHERE id = $1 AND date = $2 AND cancelled = FALSE AND archived = FALSE',
        [confirmBookingId, date]
      );
      if (result.rows.length === 0) return res.status(404).json({ error: 'That appointment could not be found.' });
      const row = result.rows[0];
      if (!row.arrived_at) {
        const updated = await pool.query(
          `UPDATE bookings SET arrived_at = $1, visit_status = 'waiting' WHERE id = $2 RETURNING *`,
          [new Date(), row.id]
        );
        return res.json(bookingRowToJson(updated.rows[0]));
      }
      return res.json(bookingRowToJson(row));
    } catch (err) {
      return res.status(500).json({ error: 'Database error: ' + err.message });
    }
  }

  if (!name || !name.trim() || !phone || !phone.trim() || !dateOfBirth || !dateOfBirth.trim()) {
    return res.status(400).json({ error: 'Name, phone, and date of birth are all required to check in.' });
  }
  const normName = name.trim().toLowerCase();
  const normPhone = normalizeDigits(phone).slice(-10);
  const normDob = normalizeDob(dateOfBirth);
  try {
    const dayBookings = await pool.query(
      'SELECT * FROM bookings WHERE date = $1 AND cancelled = FALSE AND archived = FALSE',
      [date]
    );
    const exact = dayBookings.rows.find(row =>
      (row.name || '').trim().toLowerCase() === normName &&
      normalizeDigits(row.phone).slice(-10) === normPhone &&
      normalizeDob(row.date_of_birth) === normDob
    );
    if (exact) {
      if (!exact.arrived_at) {
        const updated = await pool.query(
          `UPDATE bookings SET arrived_at = $1, visit_status = 'waiting' WHERE id = $2 RETURNING *`,
          [new Date(), exact.id]
        );
        return res.json(bookingRowToJson(updated.rows[0]));
      }
      return res.json(bookingRowToJson(exact));
    }

    const close = dayBookings.rows.filter(row => {
      if ((row.name || '').trim().toLowerCase() !== normName) return false;
      const rowPhone = normalizeDigits(row.phone).slice(-10);
      const rowDob = normalizeDob(row.date_of_birth);
      const phoneExact = !!rowPhone && rowPhone === normPhone;
      const dobExact = !!rowDob && rowDob === normDob;
      const phoneClose = !phoneExact && rowPhone && levenshtein(rowPhone, normPhone) <= 1;
      const dobClose = !dobExact && rowDob && levenshtein(rowDob, normDob) <= 1;
      return (phoneExact && dobClose) || (dobExact && phoneClose);
    });

    if (close.length === 1) {
      return res.json({ needsConfirmation: true, bookingId: close[0].id, name: close[0].name, time: close[0].time });
    }

    // Same generic message whether nothing matched at all, several
    // ambiguous bookings were close, or only some fields were right —
    // never hint at which piece was wrong or that multiple exist.
    return res.status(404).json({ error: "We couldn't find a matching appointment. Please double-check your name, phone, and date of birth, or let the front desk know you've arrived." });
  } catch (err) {
    res.status(500).json({ error: 'Database error: ' + err.message });
  }
});

// Patient: walk-in with no appointment on file (or DOB/phone were never
// collected for their booking, so verified check-in isn't possible). No
// matching needed here since there may be nothing to match against.
app.post('/api/bookings/:date/walkin', async (req, res) => {
  const { name } = req.body;
  if (!name || !name.trim()) {
    return res.status(400).json({ error: 'A name is required to check in.' });
  }
  const date = req.params.date;
  const trimmedName = name.trim();
  try {
    const now = new Date();
    const inserted = await pool.query(
      `INSERT INTO bookings (date, time, name, phone, email, reason, booked_at, arrived_at, walk_in, visit_status)
       VALUES ($1, 'Walk-in', $2, '', '', '', $3, $3, TRUE, 'waiting') RETURNING *`,
      [date, trimmedName, now]
    );
    res.json(bookingRowToJson(inserted.rows[0]));
  } catch (err) {
    res.status(500).json({ error: 'Database error: ' + err.message });
  }
});

// ---- Invoice / billing endpoints ----

// Staff: create a balance
app.post('/api/invoices', requireStaffAuth, async (req, res) => {
  const { name, phone, email, dateOfBirth, homeAddress, amount, insuranceProvider, insuranceMemberId, insuranceGroupNumber, insuranceNotes } = req.body;
  if (!name || !amount || amount <= 0) {
    return res.status(400).json({ error: 'name and a positive amount are required.' });
  }
  try {
    const id = genInvoiceId();
    const createdAt = new Date();
    const initialInsuranceStatus = insuranceProvider ? 'pending' : 'not_billed';
    const result = await pool.query(
      `INSERT INTO invoices (id, name, phone, email, date_of_birth, home_address, amount, status, created_at, insurance_provider, insurance_member_id, insurance_group_number, insurance_notes, insurance_status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'unpaid', $8, $9, $10, $11, $12, $13) RETURNING *`,
      [id, name, phone || '', email || '', dateOfBirth || '', homeAddress || '', Number(amount), createdAt, insuranceProvider || '', insuranceMemberId || '', insuranceGroupNumber || '', insuranceNotes || '', initialInsuranceStatus]
    );
    const invoice = invoiceRowToJson(result.rows[0]);
    res.status(201).json(invoice);
    await sendBalanceEmail(invoice);
  } catch (err) {
    res.status(500).json({ error: 'Database error: ' + err.message });
  }
});

// Staff: edit insurance details on an existing balance (e.g. patient calls
// back later with their member ID they didn't have at first)
app.post('/api/invoices/:id/insurance', requireStaffAuth, async (req, res) => {
  const { insuranceProvider, insuranceMemberId, insuranceGroupNumber, insuranceNotes } = req.body;
  try {
    const existing = await pool.query('SELECT insurance_status FROM invoices WHERE id = $1 AND archived = FALSE', [req.params.id.toUpperCase()]);
    if (existing.rows.length === 0) return res.status(404).json({ error: 'No balance found for that ID.' });
    // If there wasn't a provider before and now there is, move it into "pending" automatically.
    const newStatus = (!existing.rows[0].insurance_status || existing.rows[0].insurance_status === 'not_billed') && insuranceProvider
      ? 'pending'
      : existing.rows[0].insurance_status;
    const result = await pool.query(
      `UPDATE invoices SET insurance_provider = $1, insurance_member_id = $2, insurance_group_number = $3, insurance_notes = $4, insurance_status = $5 WHERE id = $6 AND archived = FALSE RETURNING *`,
      [insuranceProvider || '', insuranceMemberId || '', insuranceGroupNumber || '', insuranceNotes || '', newStatus, req.params.id.toUpperCase()]
    );
    res.json(invoiceRowToJson(result.rows[0]));
  } catch (err) {
    res.status(500).json({ error: 'Database error: ' + err.message });
  }
});

const VALID_INSURANCE_STATUSES = ['not_billed', 'pending', 'paid', 'denied'];

// Staff: update just the insurance status on an existing balance
// (e.g. after hearing back from the insurer)
app.post('/api/invoices/:id/insurance-status', requireStaffAuth, async (req, res) => {
  const { status } = req.body;
  if (!VALID_INSURANCE_STATUSES.includes(status)) {
    return res.status(400).json({ error: 'Invalid insurance status.' });
  }
  try {
    const result = await pool.query(
      'UPDATE invoices SET insurance_status = $1 WHERE id = $2 AND archived = FALSE RETURNING *',
      [status, req.params.id.toUpperCase()]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'No balance found for that ID.' });
    res.json(invoiceRowToJson(result.rows[0]));
  } catch (err) {
    res.status(500).json({ error: 'Database error: ' + err.message });
  }
});


const VALID_INVOICE_STATUSES = ['unpaid', 'paid'];

// Staff: edit an existing balance.
app.put('/api/invoices/:id', requireStaffAuth, async (req, res) => {
  const { name, phone, email, dateOfBirth, homeAddress, amount, status, insuranceProvider, insuranceMemberId, insuranceGroupNumber, insuranceNotes, insuranceStatus } = req.body;
  if (!name || !amount || Number(amount) <= 0) {
    return res.status(400).json({ error: 'name and a positive amount are required.' });
  }
  if (status && !VALID_INVOICE_STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid payment status.' });
  if (insuranceStatus && !VALID_INSURANCE_STATUSES.includes(insuranceStatus)) return res.status(400).json({ error: 'Invalid insurance status.' });
  // Same rule as online payment: a balance can't be finalized as paid (even
  // via a manual staff entry, e.g. cash) without DOB/address on file. Checks
  // the values being saved in this same request, since staff often add them
  // and mark paid in one edit.
  if (status === 'paid' && (!dateOfBirth || !homeAddress)) {
    return res.status(400).json({
      error: 'Add date of birth and home address before marking this balance paid.',
      code: 'MISSING_PATIENT_INFO'
    });
  }
  try {
    const paidAtSql = status === 'paid' ? 'COALESCE(paid_at, NOW())' : 'NULL';
    const result = await pool.query(
      `UPDATE invoices
       SET name = $1, phone = $2, email = $3, date_of_birth = $4, home_address = $5, amount = $6, status = $7, paid_at = ${paidAtSql},
           insurance_provider = $8, insurance_member_id = $9, insurance_group_number = $10,
           insurance_notes = $11, insurance_status = $12
       WHERE id = $13 AND archived = FALSE
       RETURNING *`,
      [name, phone || '', email || '', dateOfBirth || '', homeAddress || '', Number(amount), status || 'unpaid', insuranceProvider || '', insuranceMemberId || '', insuranceGroupNumber || '', insuranceNotes || '', insuranceStatus || (insuranceProvider ? 'pending' : 'not_billed'), req.params.id.toUpperCase()]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'No active balance found for that ID.' });
    const invoice = invoiceRowToJson(result.rows[0]);
    res.json(invoice);
    // Only for unpaid balances — no reason to send a "pay this" link for
    // something that was just marked paid.
    if (invoice.status === 'unpaid') await sendBalanceEmail(invoice);
  } catch (err) {
    res.status(500).json({ error: 'Database error: ' + err.message });
  }
});

// Staff: remove a balance from staff views without permanently deleting it.
app.post('/api/invoices/:id/archive', requireStaffAuth, async (req, res) => {
  try {
    const result = await pool.query('UPDATE invoices SET archived = TRUE WHERE id = $1 RETURNING *', [req.params.id.toUpperCase()]);
    if (result.rows.length === 0) return res.status(404).json({ error: 'No balance found for that ID.' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Database error: ' + err.message });
  }
});

// Staff: list all invoices
app.get('/api/invoices', requireStaffAuth, async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM invoices WHERE archived = FALSE ORDER BY created_at');
    res.json(result.rows.map(invoiceRowToJson));
  } catch (err) {
    res.status(500).json({ error: 'Database error: ' + err.message });
  }
});

// Patient: look up one invoice by ID
app.get('/api/invoices/:id', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM invoices WHERE id = $1 AND archived = FALSE', [req.params.id.toUpperCase()]);
    if (result.rows.length === 0) return res.status(404).json({ error: 'No balance found for that ID.' });
    res.json(invoiceRowToJson(result.rows[0]));
  } catch (err) {
    res.status(500).json({ error: 'Database error: ' + err.message });
  }
});

// Patient: self-serve add date of birth and home address to their own
// balance, so they can complete payment without needing to call the office.
// This is public (same trust level as looking up or paying the balance —
// both already require knowing the invoice ID), and only ever touches these
// two fields, nothing else on the invoice.
app.post('/api/invoices/:id/patient-details', async (req, res) => {
  const { dateOfBirth, homeAddress } = req.body;
  if (!dateOfBirth || !homeAddress) {
    return res.status(400).json({ error: 'Please enter both your date of birth and home address.' });
  }
  try {
    const result = await pool.query(
      `UPDATE invoices SET date_of_birth = $1, home_address = $2 WHERE id = $3 AND archived = FALSE RETURNING *`,
      [dateOfBirth, homeAddress, req.params.id.toUpperCase()]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'No balance found for that ID.' });
    res.json(invoiceRowToJson(result.rows[0]));
  } catch (err) {
    res.status(500).json({ error: 'Database error: ' + err.message });
  }
});

// Patient: start a real payment for an invoice.
// This creates a genuine Stripe PaymentIntent — the object Stripe uses to track
// a real charge attempt — and returns a "client secret" the browser needs to
// finish the payment with Stripe directly. The secret key never leaves this server.
app.post('/api/invoices/:id/create-payment-intent', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM invoices WHERE id = $1 AND archived = FALSE', [req.params.id.toUpperCase()]);
    if (result.rows.length === 0) return res.status(404).json({ error: 'No balance found for that ID.' });
    const invoice = invoiceRowToJson(result.rows[0]);
    if (invoice.status === 'paid') return res.status(409).json({ error: 'This balance is already paid.' });

    // DOB and home address are required before a balance can actually be
    // paid — insurance billing and records depend on them, and payment is
    // the point where this invoice becomes final. Invoices are created by
    // staff, so if these are missing, staff need to add them (via the
    // Balances or Patients tab) before the patient can pay.
    if (!invoice.dateOfBirth || !invoice.homeAddress) {
      return res.status(400).json({
        error: 'This balance needs a date of birth and home address on file before it can be paid.',
        code: 'MISSING_PATIENT_INFO'
      });
    }

    const paymentIntent = await stripe.paymentIntents.create({
      amount: Math.round(invoice.amount * 100), // Stripe uses cents, not dollars
      currency: 'usd',
      metadata: { invoiceId: invoice.id, patientName: invoice.name }
    });
    res.json({ clientSecret: paymentIntent.client_secret });
  } catch (err) {
    res.status(500).json({ error: 'Could not start payment: ' + err.message });
  }
});

// Patient: after Stripe confirms the charge in the browser, verify it really
// succeeded (by asking Stripe directly, not by trusting the browser) before
// marking the balance paid. This is what stops someone from faking a "success"
// message without actually paying.
app.post('/api/invoices/:id/confirm', async (req, res) => {
  const { paymentIntentId } = req.body;
  try {
    const existing = await pool.query('SELECT * FROM invoices WHERE id = $1 AND archived = FALSE', [req.params.id.toUpperCase()]);
    if (existing.rows.length === 0) return res.status(404).json({ error: 'No balance found for that ID.' });

    // Already marked paid — most likely the Stripe webhook beat this
    // request to it. Nothing more to do; return the current state as-is
    // rather than re-processing and sending a duplicate receipt email.
    if (existing.rows[0].status === 'paid') {
      return res.json(invoiceRowToJson(existing.rows[0]));
    }

    const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);
    if (paymentIntent.status !== 'succeeded') {
      return res.status(400).json({ error: 'Payment has not succeeded yet.' });
    }
    const result = await pool.query(
      `UPDATE invoices SET status = 'paid', paid_at = $1, stripe_payment_intent_id = $2 WHERE id = $3 AND archived = FALSE RETURNING *`,
      [new Date(), paymentIntentId, req.params.id.toUpperCase()]
    );
    const invoice = invoiceRowToJson(result.rows[0]);
    res.json(invoice);

    if (invoice.email) {
      const amountFormatted = invoice.amount.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
      sendEmail(
        invoice.email,
        `Payment received — ${amountFormatted}`,
        `<p>Hi ${invoice.name.split(' ')[0]},</p>
         <p>This confirms your payment to <strong>Fresh Smiles Dental</strong>:</p>
         <p><strong>${amountFormatted}</strong> — invoice ${invoice.id}</p>
         <p>Thank you!</p>`
      ).catch(err => console.error('Payment receipt email failed:', err.message));
    }
    sendOfficePaymentNotification(invoice).catch(err => console.error('Office payment notification failed:', err.message));
  } catch (err) {
    res.status(500).json({ error: 'Could not confirm payment: ' + err.message });
  }
});

// ---- Rose (Vapi voice assistant) tool endpoints ----
//
// This is how Rose actually does things during a phone call. Vapi sends a
// POST here whenever the assistant decides to call one of its configured
// tools, and expects a response matching each tool call by its ID. Today
// these functions read/write our own database; once Dentrix Ascend API
// access is approved, the *inside* of these functions gets swapped to call
// Dentrix instead — Rose's side of the contract never has to change.

const VOICE_TIME_SLOTS = ['10:00 AM', '11:00 AM', '12:00 PM', '1:00 PM', '2:00 PM', '3:00 PM', '4:00 PM', '5:00 PM'];

// Specific one-off dates the office is fully closed on top of the regular
// weekly schedule (holidays, staff events, etc.) — add/remove dates here as
// needed, in YYYY-MM-DD format.
const CLOSED_DATES = ['2026-09-21', '2026-09-27', '2026-10-04', '2026-12-24', '2026-12-25'];

// Dates the office is open, but every appointment slot is already taken (not
// a closure — just nothing left to book). Callers hear a different message
// for these than for CLOSED_DATES.
const FULLY_BOOKED_DATES = ['2026-09-24', '2026-12-21', '2027-01-10', '2027-01-11', '2027-01-12', '2027-01-13', '2027-01-14'];

// Returns the day of week for a YYYY-MM-DD date string (0=Sunday, 6=Saturday).
// Parsed as UTC since there's no time component — avoids any local-timezone
// off-by-one risk right at a day boundary.
function getDayOfWeek(dateStr) {
  return new Date(dateStr + 'T00:00:00Z').getUTCDay();
}

// Single source of truth for "is this date bookable, and why not." Returns
// null if bookable, or a caller-friendly reason string if not — the wording
// is deliberately different for a genuine closure vs. a day that's open but
// has no slots left, since those aren't the same thing.
function officeClosedReason(dateStr) {
  if (getDayOfWeek(dateStr) === 6) return "We're closed on Saturdays.";
  if (CLOSED_DATES.includes(dateStr)) return `We're closed on ${formatDateLabel(dateStr)}.`;
  if (FULLY_BOOKED_DATES.includes(dateStr)) return `There are no appointments available on ${formatDateLabel(dateStr)}.`;
  return null;
}

// Gets the current date/time in the office's actual timezone (Eastern),
// regardless of what timezone this server happens to be running in.
function getNowInOfficeTimezone() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).formatToParts(now);
  const map = {};
  parts.forEach(p => { map[p.type] = p.value; });
  return {
    dateStr: `${map.year}-${map.month}-${map.day}`,
    minutesSinceMidnight: parseInt(map.hour, 10) * 60 + parseInt(map.minute, 10)
  };
}

function timeSlotToMinutes(slot) {
  const match = slot.match(/(\d+):(\d+)\s*(AM|PM)/i);
  if (!match) return 0;
  let hour = parseInt(match[1], 10);
  const minute = parseInt(match[2], 10);
  const meridiem = match[3].toUpperCase();
  if (meridiem === 'PM' && hour !== 12) hour += 12;
  if (meridiem === 'AM' && hour === 12) hour = 0;
  return hour * 60 + minute;
}

// Narrows a list of times to the ones with an open column in Dentrix. 5:00 PM is
// after online booking ends, so it can't be checked; the office adds those by
// hand. If Dentrix can't be checked right now, the list is returned as is.
async function keepOpenTimes(date, times, reason) {
  if (!roseDentrix.isOn()) return times;
  const open = await roseDentrix.openSlots(date, reason);
  if (!open) return times;
  return times.filter(t => t === '5:00 PM' || open[to24h(t)] > 0);
}

// The hourly times Rose can offer that day, before looking at Dentrix.
function officeTimes(date) {
  const day = getDayOfWeek(date);
  const now = getNowInOfficeTimezone();
  return VOICE_TIME_SLOTS.filter(t => {
    const m = timeSlotToMinutes(t);
    if (day === 0 && m >= timeSlotToMinutes('4:00 PM')) return false; // Sundays end at 4 PM
    if (day === 5 && m >= timeSlotToMinutes('3:00 PM')) return false; // Fridays end at 3 PM
    return date !== now.dateStr || m > now.minutesSinceMidnight;
  });
}

// "2:00 PM", or "1:00 PM or 3:00 PM" when both are equally close.
function closestTimes(time, times) {
  const gap = t => Math.abs(timeSlotToMinutes(t) - timeSlotToMinutes(time));
  const best = Math.min(...times.map(gap));
  return times.filter(t => gap(t) === best).join(' or ');
}

async function handleCheckAvailability(args) {
  const date = args.date;

  if (!date) return 'I need a specific date to check availability.';

  const closedReason = officeClosedReason(date);
  if (closedReason) {
    return `${closedReason} Would you like me to check a different day?`;
  }

  const possible = officeTimes(date);
  if (possible.length === 0) return `There are no more time slots today. Would you like me to check another day?`;
  const available = await keepOpenTimes(date, possible);
  if (available.length === 0) return `Every time on ${formatDateLabel(date)} is taken. Would you like me to check a different day?`;
  return `On ${date}, these times are available: ${available.join(', ')}. Any other time is not available. If the caller wants one that isn't listed, say that time is not available and ask if they want the closest time from this list.`;
}

async function handleBookAppointment(args) {
  const { date, time, name, phone, email, reason, dateOfBirth, homeAddress, insuranceProvider, insuranceMemberId } = args;
  if (!date || !time || !name || !phone) {
    return 'I need a date, time, patient name, and phone number to book this appointment.';
  }
  // Dentrix can't take a booking without these two.
  if (!splitName(name)) return "Not booked yet: I still need the patient's last name. Please ask for it, then book again.";
  if (!parseDob(dateOfBirth)) return "Not booked yet: I still need the patient's full date of birth (month, day and year). Please ask for it, then book again.";

  // Hard safety net — reject a closed date/day here too, not just in
  // check_availability, in case that step got skipped or a caller gave a
  // specific date and time directly. This is the function that actually
  // writes to the database, so this is the last line of defense.
  const closedReason = officeClosedReason(date);
  if (closedReason) {
    return `${closedReason} I can't book that day — would you like a different day instead?`;
  }
  if (getDayOfWeek(date) === 0 && timeSlotToMinutes(time) >= timeSlotToMinutes('4:00 PM')) {
    return `We're only open until 4 PM on Sundays, so that time isn't available — would you like an earlier time or a different day?`;
  }

  if (getDayOfWeek(date) === 5 && timeSlotToMinutes(time) >= timeSlotToMinutes('3:00 PM')) {
    return `Our last appointments on Fridays are before 3 PM, so that time isn't available — would you like an earlier time or a different day?`;
  }

  // All three columns full at that time: offer the closest open one instead.
  // (A time written some other way can't be compared, so it goes through as before.)
  if (to24h(time) && to24h(time) !== '17:00:00') {
    const open = await keepOpenTimes(date, [...new Set([time, ...officeTimes(date)])], reason);
    if (!open.includes(time)) {
      return open.length
        ? `Not booked: ${time} on ${formatDateLabel(date)} is not available. The closest available time is ${closestTimes(time, open)}. Tell the caller and ask if they want that instead.`
        : `Not booked: every time on ${formatDateLabel(date)} is taken. Tell the caller and ask if they want a different day.`;
    }
  }

  let bookingId = null;
  try {
    const inserted = await pool.query(
      `INSERT INTO bookings (date, time, name, phone, email, reason, date_of_birth, home_address, insurance_provider, insurance_member_id, booked_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [date, time, name, phone, email || '', reason || '', dateOfBirth || '', homeAddress || '', insuranceProvider || '', insuranceMemberId || '', new Date()]
    );
    bookingId = inserted.rows[0].id;
  } catch (err) {
    // Database down: the office email becomes the only record, so the caller
    // is only told "booked" if that email really went out.
    console.error('Booking could not be saved:', err.message);
    const emailed = await sendOfficeBookingNotification({ date, time, name, phone, email, reason, dateOfBirth, homeAddress, insuranceProvider, insuranceMemberId }, 'phone — Rose', {
      subjectTag: 'ADD BY HAND',
      bannerHtml: '<p style="background:#fdecea;padding:12px 14px;border-radius:6px"><strong>The office database is down, so this email is the only record of this appointment.</strong> Please add it to Dentrix by hand.</p>'
    });
    if (!emailed) return "I'm sorry, our booking system isn't working right now, so I can't book that appointment. Please call back a little later.";
  }
  // Don't make Rose wait on two sequential third-party email API calls
  // before she can confirm the booking out loud — that's real, noticeable
  // dead air on a live call. Fire both emails in the background instead;
  // if either fails, it's logged, not spoken to the caller.
  if (email) {
    sendEmail(
      email,
      `Your appointment is confirmed — ${formatDateLabel(date)}`,
      `<p>Hi ${name.split(' ')[0]},</p><p>Your appointment at <strong>Fresh Smiles Dental</strong> is confirmed for <strong>${formatDateLabel(date)}</strong> at <strong>${time}</strong>.</p>`
    ).catch(err => console.error('Patient confirmation email failed:', err.message));
  }
  const notifyOffice = () => sendOfficeBookingNotification({ date, time, name, phone, email, reason, dateOfBirth, homeAddress, insuranceProvider, insuranceMemberId }, 'phone — Rose')
    .catch(err => console.error('Office booking notification email failed:', err.message));
  // With ROSE_TO_DENTRIX=on the booking also goes into the Dentrix book, and
  // the office email is sent once we know whether that worked.
  if (bookingId === null) {
    // already emailed above
  } else if (roseDentrix.isOn()) {
    roseDentrix.queue(bookingId).catch(err => {
      console.error('Rose -> Dentrix queue failed:', err.message);
      notifyOffice();
    });
  } else {
    notifyOffice();
  }
  return `You're all set — booked for ${formatDateLabel(date)} at ${time}.`;
}

async function handleGetPatientInfo(args) {
  try {
    return await lookUpPatient(args);
  } catch (err) {
    console.error('Patient lookup failed:', err.message);
    return "I can't pull up patient records right now. Carry on and take the caller's details as usual.";
  }
}

async function lookUpPatient(args) {
  const phone = args.phone;
  if (!phone) return 'I need a phone number to look that up.';
  const bookingRes = await pool.query('SELECT * FROM bookings WHERE phone = $1 AND cancelled = FALSE AND archived = FALSE ORDER BY booked_at DESC LIMIT 1', [phone]);
  const invoiceRes = await pool.query('SELECT * FROM invoices WHERE phone = $1 AND archived = FALSE ORDER BY created_at DESC LIMIT 1', [phone]);
  if (bookingRes.rows.length === 0 && invoiceRes.rows.length === 0) {
    return "I don't have a record for that phone number yet — this may be a new patient.";
  }
  const booking = bookingRes.rows[0];
  const inv = invoiceRes.rows[0];
  const name = (inv && inv.name) || (booking && booking.name);
  // Prefer the invoice's insurance info (more complete — has group number too),
  // but fall back to whatever's saved on the booking if there's no invoice yet.
  const provider = (inv && inv.insurance_provider) || (booking && booking.insurance_provider);
  const memberId = (inv && inv.insurance_member_id) || (booking && booking.insurance_member_id);
  const insuranceText = provider
    ? `Insurance on file: ${provider}, member ID ${memberId || 'not given'}.`
    : 'No insurance on file.';
  return `Found ${name}. ${insuranceText}`;
}

// Actually saves insurance info a caller gives Rose over the phone, rather
// than just having her say "I'll pass that along" with nothing behind it.
// Attaches it to their most recent booking, since that's what links a
// phone number to a real record today.
async function handleSaveInsuranceInfo(args) {
  const { phone, insuranceProvider, insuranceMemberId } = args;
  if (!phone) return "I need a phone number to save that against.";
  if (!insuranceProvider) return "I need at least the insurance provider name to save this.";
  const result = await pool.query(
    `UPDATE bookings SET insurance_provider = $1, insurance_member_id = $2
     WHERE phone = $3 AND cancelled = FALSE AND archived = FALSE AND id = (SELECT id FROM bookings WHERE phone = $3 AND cancelled = FALSE AND archived = FALSE ORDER BY booked_at DESC LIMIT 1)
     RETURNING *`,
    [insuranceProvider, insuranceMemberId || '', phone]
  );
  if (result.rows.length === 0) {
    return "I couldn't find a booking for that phone number to attach the insurance info to. Let them know staff will need to add it manually.";
  }
  return `Saved — ${insuranceProvider}${insuranceMemberId ? ', member ID ' + insuranceMemberId : ''} is now on file for this patient's appointment.`;
}

// Actually cancels a real appointment — frees up the time slot for someone
// else, and keeps the record (marked cancelled) rather than deleting it,
// so staff can still see it happened.
async function handleCancelAppointment(args) {
  try {
    return await cancelInDatabase(args);
  } catch (err) {
    console.error('Cancellation failed:', err.message);
    const clean = s => String(s || 'not given').replace(/[<>&]/g, '');
    const emailed = await sendEmail(OFFICE_EMAILS, 'CANCEL BY HAND — a caller asked Rose to cancel',
      `<p>The office database is down, so Rose could not cancel this herself. Please cancel it by hand.</p><p><strong>Phone:</strong> ${clean(args.phone)}<br><strong>Date:</strong> ${clean(args.date)}</p>`);
    return emailed
      ? "I've passed the cancellation to the office, and they'll take care of it."
      : "I'm sorry, I can't cancel that right now. Please call back a little later.";
  }
}

async function cancelInDatabase(args) {
  const { phone, date } = args;
  if (!phone) return "I need a phone number to find the appointment to cancel.";
  let result;
  if (date) {
    result = await pool.query(
      'SELECT * FROM bookings WHERE phone = $1 AND date = $2 AND cancelled = FALSE AND archived = FALSE',
      [phone, date]
    );
  } else {
    result = await pool.query(
      `SELECT * FROM bookings WHERE phone = $1 AND cancelled = FALSE AND archived = FALSE
       AND date >= (SELECT to_char(now() AT TIME ZONE 'America/New_York', 'YYYY-MM-DD'))
       ORDER BY date ASC LIMIT 1`,
      [phone]
    );
  }
  if (result.rows.length === 0) {
    return `I couldn't find an upcoming appointment for that phone number${date ? ' on ' + date : ''}. Could you double check the number?`;
  }
  const booking = result.rows[0];
  await pool.query('UPDATE bookings SET cancelled = TRUE WHERE id = $1', [booking.id]);
  roseDentrix.notifyCancelled(booking).catch(err => console.error('Cancellation notice failed:', err.message));
  return `Done — the appointment on ${formatDateLabel(booking.date)} at ${booking.time} has been cancelled.`;
}

app.post('/api/vapi/tools', async (req, res) => {
  try {
    const toolCalls = (req.body.message && req.body.message.toolCalls) || [];
    const results = [];
    for (const call of toolCalls) {
      const fnName = call.function && call.function.name;
      let args = call.function && call.function.arguments;
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch (e) { args = {}; }
      }
      args = args || {};

      let result;
      try {
        if (fnName === 'check_availability') result = await handleCheckAvailability(args);
        else if (fnName === 'book_appointment') result = await handleBookAppointment(args);
        else if (fnName === 'get_patient_info') result = await handleGetPatientInfo(args);
        else result = `I don't recognize the function "${fnName}".`;
      } catch (innerErr) {
        result = `Something went wrong on our end: ${innerErr.message}`;
      }
      results.push({ toolCallId: call.id, result });
    }
    res.json({ results });
  } catch (err) {
    res.status(500).json({ error: 'Tool call failed: ' + err.message });
  }
});

// Simple REST-style versions of the same three abilities, for Vapi's
// "API Request" tool type, which just makes a plain HTTP call and reads
// back a plain JSON response — no special envelope needed.
app.get('/api/vapi/check-availability', async (req, res) => {
  try {
    const message = await handleCheckAvailability({ date: req.query.date });
    res.json({ message });
  } catch (err) {
    res.json({ message: `Something went wrong: ${err.message}` });
  }
});

app.post('/api/vapi/book-appointment', async (req, res) => {
  try {
    const message = await handleBookAppointment(req.body);
    res.json({ message });
  } catch (err) {
    res.json({ message: `Something went wrong: ${err.message}` });
  }
});

app.get('/api/vapi/patient-info', async (req, res) => {
  try {
    const message = await handleGetPatientInfo({ phone: req.query.phone });
    res.json({ message });
  } catch (err) {
    res.json({ message: `Something went wrong: ${err.message}` });
  }
});

app.post('/api/vapi/save-insurance-info', async (req, res) => {
  try {
    const message = await handleSaveInsuranceInfo(req.body);
    res.json({ message });
  } catch (err) {
    res.json({ message: `Something went wrong: ${err.message}` });
  }
});

app.post('/api/vapi/cancel-appointment', async (req, res) => {
  try {
    const message = await handleCancelAppointment(req.body);
    res.json({ message });
  } catch (err) {
    res.json({ message: `Something went wrong: ${err.message}` });
  }
});

// Post-visit review texts (see reviews.js)
const reviews = require('./reviews')({ app, pool, requireStaffAuth, sendEmail, OFFICE_EMAILS, PUBLIC_SITE_URL, timeSlotToMinutes });

// Sends Rose's phone bookings into the Dentrix appointment book (see rose-dentrix.js)
const roseDentrix = require('./rose-dentrix')({ pool, app, requireStaffAuth, sendEmail, OFFICE_EMAILS, formatDateLabel, sendOfficeBookingNotification });

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Fresh Smiles backend running on port ${PORT}`));

// The website and Rose stay up even when the database is down; this keeps
// trying until it is back, then starts the background jobs.
async function connectDatabase() {
  try {
    await initDB();
    await roseDentrix.initDb();
    reviews.start();
    roseDentrix.start();
  } catch (err) {
    console.error('Database is not available, trying again in 10 minutes:', err.message);
    setTimeout(connectDatabase, 10 * 60 * 1000);
  }
}
connectDatabase();
