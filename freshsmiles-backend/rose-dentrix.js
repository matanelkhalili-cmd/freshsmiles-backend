// Rose -> Dentrix appointment book.
//
// The website's booking popup (Jarvis) already writes appointments into
// Dentrix Ascend. This module sends Rose's phone bookings through that same
// booking service, after the booking is safely saved in our own database.
//
// Rules this file sticks to:
//  - It never decides what Rose may offer or tell a caller.
//  - It never sends the same booking twice once a request may have gone out.
//  - Whatever happens, the office gets an email saying whether the
//    appointment is in Dentrix or has to be added by hand.
//
// Turned on for live calls with ROSE_TO_DENTRIX=on (Render > Environment).
const fs = require('fs');
const path = require('path');

const ENDPOINT = 'https://schedule.jarvisanalytics.com/graphql';
const OTHER_REASON = 'Other';

// Online-booking slots in Dentrix (Settings > Schedule Template), one per column
// and weekday, listed in the order to fill them. Only these three columns take
// phone and website bookings. Index 0 = Sunday ... 5 = Friday.
const COLUMNS = ['WEB APPTS', 'META ADS APPTS', 'OP-1'];
const CHAIRS = [
  ['64000000081905', '64000000081899', '64000000081880'], // Sunday
  ['64000000081906', '64000000081900', '64000000081881'], // Monday
  ['64000000081907', '64000000081901', '64000000081882'], // Tuesday
  ['64000000081909', '64000000081902', '64000000081883'], // Wednesday
  ['64000000081910', '64000000081903', '64000000081884'], // Thursday
  ['64000000081911', '64000000081904', '64000000081885'] // Friday
];

const Q_SERVICES = `query ($input: GetScheduleDetailsInput) { getScheduleDetails(input: $input) { services { id name duration } } }`;
const Q_PROVIDERS = `query GetProviders($input: GetProvidersInput) { getProviders(input: $input) { provider_id first_name last_name } }`;
const Q_TIMES = `query GetAvailabilityChunk($input: GetAvailabilityInput!) { getAvailabilityChunk(input: $input) { date data { date times { start end operatory_id hash } } } }`;
const Q_STATUS = `query GetAppointmentStatus($token: String!) { getAppointmentStatus(token: $token) { status error } }`;
const M_BOOK = `mutation ($input: ConfirmAppointmentInput!) { confirmAppointment(input: $input) { status_url appointment { appointment_datetime } provider { provider_id first_name last_name } } }`;

// ---------- small helpers (exported for tests) ----------

// "1:00 PM" -> "13:00:00"
function to24h(time) {
  const m = String(time || '').trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)$/i);
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const min = parseInt(m[2] || '0', 10);
  if (h < 1 || h > 12 || min > 59) return null;
  if (/pm/i.test(m[3]) && h !== 12) h += 12;
  if (/am/i.test(m[3]) && h === 12) h = 0;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}:00`;
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

// Accepts 1990-01-15, 01/15/1990, 1-15-1990, "January 15th, 1990".
// Returns YYYY-MM-DD, or null when it isn't a real past date.
function parseDob(value, today = new Date()) {
  const s = String(value || '').trim().toLowerCase();
  let y, mo, d, m;
  if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) [y, mo, d] = [+m[1], +m[2], +m[3]];
  else if ((m = s.match(/^(\d{1,2})[\/\-. ](\d{1,2})[\/\-. ](\d{4})$/))) [mo, d, y] = [+m[1], +m[2], +m[3]];
  else if ((m = s.match(/^([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/))) {
    mo = MONTHS.findIndex(x => x.startsWith(m[1])) + 1;
    d = +m[2]; y = +m[3];
  } else return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (!mo || dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  if (y < 1900 || dt > today) return null;
  return dt.toISOString().slice(0, 10);
}

// First word is the first name, everything after it is the last name, so
// two-part last names ("Garcia Lopez") stay together.
function splitName(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return null;
  return { first: parts[0], last: parts.slice(1).join(' ') };
}

function formatPhone(phone) {
  let d = String(phone || '').replace(/\D/g, '');
  if (d.length === 11 && d[0] === '1') d = d.slice(1);
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : null;
}

// Only returns the pieces that were really given; never guesses.
function parseAddress(text) {
  const s = String(text || '').trim();
  if (!s) return {};
  const out = {};
  const zip = s.match(/\b(\d{5})(?:-\d{4})?\s*$/);
  let rest = s;
  if (zip) { out.zip = zip[1]; rest = s.slice(0, zip.index); }
  rest = rest.replace(/[,\s]+$/, '');
  const st = rest.match(/[,\s]+(new york|new jersey|connecticut|ny|nj|ct)$/i);
  if (st) {
    out.state = { 'new york': 'NY', 'new jersey': 'NJ', connecticut: 'CT' }[st[1].toLowerCase()] || st[1].toUpperCase();
    rest = rest.slice(0, st.index).replace(/[,\s]+$/, '');
  }
  const bits = rest.split(',').map(x => x.trim()).filter(Boolean);
  if (bits.length > 1) out.city = bits.pop();
  out.address = bits.join(', ') || rest;
  return out;
}

// Caller's own words -> one of the office's appointment reasons.
const REASON_RULES = [
  [/emergen|urgen|pain|hurt|ache|swell|swollen|broke|chipped|bleed|dolor|duele|hincha|quebr|sangr/, /emergency/i],
  [/implant|bone graft/, /implant/i],
  [/extrac|wisdom|oral surg|pull|sacar|cordal|juicio/, /oral surgery/i],
  [/brace|bracket|invisalign|ortho|align|ortodon|frenos|frenillo/, /orthodont/i],
  [/gum|periodon|deep clean|enc[ií]a|limpieza profunda/, /periodont/i],
  [/root canal|filling|crown|cavity|cavities|\bcap\b|caries|empaste|relleno|corona|endodon|conducto/, /filling/i],
  [/child|kid|pediatric|\bson\b|daughter|niñ|\bhij[oa]\b/, /children/i],
  [/clean|check|exam|routine|consult|x-?ray|limpieza|chequeo|revisi|rutina/, /routine/i]
];
function pickService(reason, services) {
  const r = String(reason || '').toLowerCase();
  const exact = services.find(s => s.name.toLowerCase() === r);
  if (exact) return exact;
  for (const [said, target] of REASON_RULES) {
    if (said.test(r)) {
      const hit = services.find(s => target.test(s.name));
      if (hit) return hit;
    }
  }
  return services.find(s => s.name === OTHER_REASON) || null;
}

const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// A problem found BEFORE anything was sent: safe to add by hand.
class NotSent extends Error {}
// The request may have gone through: staff must look before adding it.
class Unsure extends Error {}

module.exports = function createRoseDentrix(deps) {
  const {
    pool, app, requireStaffAuth, sendEmail, OFFICE_EMAILS, formatDateLabel,
    sendOfficeBookingNotification,
    fetchImpl = globalThis.fetch,
    sleep = ms => new Promise(r => setTimeout(r, ms)),
    bookingPage = path.join(__dirname, 'public', 'booking.html'),
    isOn = () => String(process.env.ROSE_TO_DENTRIX || '').toLowerCase() === 'on'
  } = deps;

  // Same connection settings the public booking page uses, read from that
  // page so there is one place to update if Jarvis ever changes them.
  function loadConfig() {
    const html = fs.readFileSync(bookingPage, 'utf8');
    const grab = k => (html.match(new RegExp(`\\b${k}\\s*:\\s*["']?([^"',}\\s]+)`)) || [])[1];
    const cfg = { token: grab('token'), locationId: grab('locationId'), companyId: grab('companyId') };
    if (!cfg.token || !cfg.locationId || !cfg.companyId) throw new NotSent('Booking connection settings were not found on the booking page.');
    return cfg;
  }

  async function gql(cfg, query, variables, timeoutMs = 45000) {
    const res = await fetchImpl(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${cfg.token}` },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch (e) { throw new Error(`Booking service answered with status ${res.status}.`); }
    if (json.errors && json.errors.length) {
      const err = new Error(json.errors.map(e => {
        const v = e.extensions && e.extensions.validation;
        return v ? Object.values(v).flat().join(' ') : e.message;
      }).join('; '));
      // A plain refusal means nothing was booked; a server crash is unclear.
      err.rejected = !/internal server error|timed? ?out/i.test(err.message);
      throw err;
    }
    return json.data;
  }

  // Sends one saved booking row. Resolves with a short note on success.
  async function sendToDentrix(b) {
    const start = to24h(b.time);
    const name = splitName(b.name);
    const dob = parseDob(b.date_of_birth);
    const phone = formatPhone(b.phone);
    if (!start) throw new NotSent(`The time "${b.time}" could not be read.`);
    if (!name) throw new NotSent('A first and last name are both needed.');
    if (!dob) throw new NotSent('No valid date of birth was given, and Dentrix needs one.');
    if (!phone) throw new NotSent('The phone number is not a valid 10-digit number.');

    let cfg, service, base, providers, lookIn;
    try {
      cfg = loadConfig();
      base = { company_id: cfg.companyId, location_id: cfg.locationId };
      const details = await gql(cfg, Q_SERVICES, { input: base });
      const services = (details.getScheduleDetails && details.getScheduleDetails.services) || [];
      service = pickService(b.reason, services);
      if (!service) throw new NotSent('No matching appointment reason was found.');
      const provs = await gql(cfg, Q_PROVIDERS, { input: { ...base, service_id: service.id } });
      providers = (provs.getProviders || []).map(p => p.provider_id);
    } catch (err) {
      if (err instanceof NotSent) throw err;
      throw new NotSent(`The booking service could not be reached (${err.message}).`);
    }

    // Finds the time in one chair (or in any chair when no slot id is given).
    lookIn = async templateId => {
      try {
        for (const provider_id of providers) {
          const found = await gql(cfg, Q_TIMES, {
            input: {
              ...base, service_id: service.id, provider_id, useDatePicker: false, byWeekly: true, isMobile: true, date: b.date, patient_type: 'existing',
              ...(templateId ? { schedule_template_ids: [templateId] } : {})
            }
          });
          const chunk = found.getAvailabilityChunk;
          const day = ((chunk && chunk.data) || []).find(x => x.date === b.date);
          const slot = day && (day.times || []).find(t => t.start === start);
          if (slot) return { slot, provider_id };
        }
        return null;
      } catch (err) {
        throw new NotSent(`The booking service could not be reached (${err.message}).`);
      }
    };

    const notes = [
      'Booked by phone with Rose.',
      b.reason && `Reason: ${b.reason}`,
      b.insurance_provider && `Insurance: ${b.insurance_provider}${b.insurance_member_id ? ', member ID ' + b.insurance_member_id : ''}`
    ].filter(Boolean).join(' ');

    const input = {
      company_id: cfg.companyId, location_id: cfg.locationId,
      service_id: service.id, appointment_length: service.duration || 30,
      appointment_datetime: `${b.date} ${start}`,
      // "existing" lets the office's own match rule (last + first name + date
      // of birth) decide; if nothing matches, a new chart is made.
      patient_type: 'existing',
      first_name: name.first, last_name: name.last, birth_date: dob,
      gender: 'O', // not asked on the phone; staff can fill it in
      mobile_phone: phone,
      // The booking service insists on an email. NO_EMAIL_ADDRESS (Render >
      // Environment) is used when the caller has none; unset, staff add it by hand.
      ...(b.email || process.env.NO_EMAIL_ADDRESS ? { email: b.email || process.env.NO_EMAIL_ADDRESS } : {}),
      ...parseAddress(b.home_address),
      appointment_notes: notes, appointment_source: 'Rose - phone',
      for_someone_else: 'no', insurance: []
    };

    // First column first, then the next, until one is open.
    const weekday = new Date(b.date + 'T00:00:00Z').getUTCDay();
    let lost = false;
    for (const [i, templateId] of (CHAIRS[weekday] || []).entries()) {
      const open = await lookIn(templateId);
      if (!open) continue;
      const res = await book({ ...input, operatory_id: open.slot.operatory_id, provider_id: open.provider_id, hash: open.slot.hash });
      if (res === 'taken') { lost = true; continue; }
      return `Booked in Dentrix as "${service.name}" in ${COLUMNS[i]}.`;
    }
    throw new NotSent(lost
      ? 'Someone else took that slot first, and no other column was open.'
      : `${b.time} is not an open online slot in Dentrix that day (all three columns are taken, or it is outside the online hours).`);

    // Sends the booking once. 'taken' means nothing was booked, so the next
    // chair can safely be tried; every other problem stops here.
    async function book(input) {
    let token;
    try {
      const done = await gql(cfg, M_BOOK, { input });
      token = done.confirmAppointment && done.confirmAppointment.status_url;
    } catch (err) {
      if (err.rejected) throw new NotSent(`Dentrix booking was refused: ${err.message}`);
      throw new Unsure(`The connection dropped while booking (${err.message}).`);
    }
    if (!token) throw new Unsure('The booking was sent but no confirmation came back.');

    for (let i = 0; i < 30; i++) {
      await sleep(4000);
      let st;
      try { st = (await gql(cfg, Q_STATUS, { token })).getAppointmentStatus; } catch (e) { continue; }
      const status = st && st.status;
      if (status === 'success') return 'success';
      if (status === 'taken') return 'taken';
      if (status === 'failed' || status === 'expired' || status === 'error') {
        throw new NotSent(`Dentrix did not accept it${st.error ? ': ' + st.error : ''}.`);
      }
    }
    throw new Unsure('Dentrix had not confirmed it after two minutes.');
    }
  }

  // While the caller is on the line: how many of the three columns are open at
  // each start time that day, e.g. { '13:00:00': 2 }. Bookings still on their
  // way into Dentrix count as taken. Returns null when it can't be checked
  // quickly, so a slow service never blocks a call.
  async function openSlots(date, reason) {
    try {
      const cfg = loadConfig();
      const base = { company_id: cfg.companyId, location_id: cfg.locationId };
      const deadline = Date.now() + 12000;
      const ask = (q, v) => gql(cfg, q, v, Math.max(1, deadline - Date.now()));
      const details = await ask(Q_SERVICES, { input: base });
      const service = pickService(reason, (details.getScheduleDetails && details.getScheduleDetails.services) || []);
      if (!service) return null;
      const provs = await ask(Q_PROVIDERS, { input: { ...base, service_id: service.id } });
      const providers = (provs.getProviders || []).map(p => p.provider_id);
      const columns = CHAIRS[new Date(date + 'T00:00:00Z').getUTCDay()] || [];
      if (!providers.length || !columns.length) return null;
      const perColumn = await Promise.all(columns.map(async templateId => {
        const lists = await Promise.all(providers.map(provider_id => ask(Q_TIMES, {
          input: {
            ...base, service_id: service.id, provider_id, useDatePicker: false, byWeekly: true, isMobile: true,
            date, patient_type: 'existing', schedule_template_ids: [templateId]
          }
        })));
        return new Set(lists.flatMap(found => {
          const chunk = found.getAvailabilityChunk;
          const day = ((chunk && chunk.data) || []).find(x => x.date === date);
          return ((day && day.times) || []).map(t => t.start);
        }));
      }));
      const open = {};
      for (const starts of perColumn) for (const t of starts) open[t] = (open[t] || 0) + 1;
      const { rows } = await pool.query(
        `SELECT time FROM bookings WHERE date = $1 AND cancelled = FALSE AND archived = FALSE
         AND dentrix_status IN ('queued', 'sending') AND dentrix_at > now() - interval '10 minutes'`, [date]);
      for (const row of rows) { const t = to24h(row.time); if (open[t]) open[t]--; }
      return open;
    } catch (err) {
      console.error('Live opening check failed:', err.message);
      return null;
    }
  }

  const BANNERS = {
    booked: note => ['In Dentrix', '#e3f6ec', `<strong>Already in the Dentrix appointment book.</strong> ${esc(note)}`],
    manual: note => ['ADD TO DENTRIX', '#fdecea', `<strong>NOT in Dentrix. Please add this appointment by hand.</strong><br>Why: ${esc(note)}`],
    unsure: note => ['CHECK DENTRIX', '#fff4d6', `<strong>Please check Dentrix before adding this by hand; it may already be there.</strong><br>Why: ${esc(note)}`]
  };

  async function finish(row, status, note, source) {
    await pool.query('UPDATE bookings SET dentrix_status = $1, dentrix_note = $2 WHERE id = $3', [status, note, row.id]);
    const [tag, color, html] = BANNERS[status](note);
    await sendOfficeBookingNotification(row, source || 'phone — Rose', {
      subjectTag: tag,
      bannerHtml: `<p style="background:${color};padding:12px 14px;border-radius:6px">${html}</p>`
    });
    return { status, note };
  }

  // Claims the row first so two triggers can never both send it.
  async function sendBooking(id, { force = false } = {}) {
    const claim = await pool.query(
      `UPDATE bookings SET dentrix_status = 'sending', dentrix_at = now() WHERE id = $1 AND cancelled = FALSE AND archived = FALSE
       AND (dentrix_status IS NULL OR dentrix_status = 'queued'${force ? " OR dentrix_status = 'manual'" : ''}) RETURNING *`, [id]);
    const row = claim.rows[0];
    if (!row) return { status: 'skipped', note: 'Not found, cancelled, or already sent.' };
    try {
      return await finish(row, 'booked', await sendToDentrix(row));
    } catch (err) {
      const status = err instanceof NotSent ? 'manual' : 'unsure';
      console.error(`Rose -> Dentrix (${status}) booking ${id}:`, err.message);
      return finish(row, status, err.message);
    }
  }

  async function initDb() {
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS dentrix_status TEXT;');
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS dentrix_note TEXT;');
    await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS dentrix_at TIMESTAMPTZ;');
  }

  // Marks a fresh booking as waiting, then sends it without making the
  // caller wait on the phone.
  async function queue(id) {
    await pool.query("UPDATE bookings SET dentrix_status = 'queued', dentrix_at = now() WHERE id = $1", [id]);
    sendBooking(id).catch(err => console.error('Rose -> Dentrix failed:', err.message));
    checkLater();
  }

  // If the server restarted mid-booking, tell the office rather than lose it.
  async function recover() {
    const { rows } = await pool.query(
      `SELECT * FROM bookings WHERE dentrix_status IN ('queued', 'sending')
       AND cancelled = FALSE AND dentrix_at < now() - interval '6 minutes'`);
    for (const row of rows) {
      await finish(row, row.dentrix_status === 'queued' ? 'manual' : 'unsure', 'The server restarted while this was being sent.');
    }
  }
  // Only after a restart or a booking, never on a loop: constant checks keep
  // the database awake and use up its plan.
  function checkLater() {
    setTimeout(() => recover().catch(err => console.error('Rose -> Dentrix recovery failed:', err.message)), 7 * 60 * 1000).unref();
  }
  function start() { checkLater(); }

  // Dentrix can't be changed from here, so a phone cancellation has to reach staff.
  async function notifyCancelled(row) {
    if (row.dentrix_status !== 'booked' && row.dentrix_status !== 'unsure' && row.dentrix_status !== 'sending') return;
    await sendEmail(OFFICE_EMAILS, `REMOVE FROM DENTRIX — ${row.name} cancelled ${formatDateLabel(row.date)}`,
      `<p><strong>${esc(row.name)}</strong> (${esc(row.phone)}) cancelled with Rose by phone.</p>
       <p>Please remove this appointment from Dentrix: <strong>${esc(formatDateLabel(row.date))} at ${esc(row.time)}</strong>.</p>`);
  }

  // Staff-only: send one saved booking to Dentrix now (used for testing too).
  app.post('/api/bookings/:id/dentrix', requireStaffAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!id) return res.status(400).json({ error: 'Bad booking id.' });
      res.json(await sendBooking(id, { force: true }));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return { isOn, openSlots, queue, sendBooking, initDb, recover, start, notifyCancelled };
};

Object.assign(module.exports, { to24h, parseDob, splitName, formatPhone, parseAddress, pickService });
