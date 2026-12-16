// WAHA (WhatsApp HTTP API) REST client. Replaces the previous in-process
// Baileys connection with calls to a separately-run, separately-reconnecting
// WAHA instance (see deploy notes for how/where it runs). Exposes the same
// method names/shapes the rest of this app already expects from Baileys'
// `sock` object (groupMetadata, sendMessage, groupUpdateSubject,
// updateProfilePicture), so the feature modules under src/features/ and
// server.js didn't need to change.
//
// Needs WAHA_BASE_URL, WAHA_API_KEY and (optionally, defaults to "default")
// WAHA_SESSION set in .env.

const WAHA_BASE_URL = process.env.WAHA_BASE_URL;
const WAHA_API_KEY = process.env.WAHA_API_KEY;
const WAHA_SESSION = process.env.WAHA_SESSION || 'default';

function assertConfigured() {
  if (!WAHA_BASE_URL || !WAHA_API_KEY) {
    throw new Error('WAHA_BASE_URL and WAHA_API_KEY must be set in .env to connect to WhatsApp via WAHA.');
  }
}

async function wahaFetch(path, options = {}) {
  assertConfigured();
  const res = await fetch(`${WAHA_BASE_URL}${path}`, {
    ...options,
    headers: {
      'X-Api-Key': WAHA_API_KEY,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`WAHA request failed: ${options.method || 'GET'} ${path} -> ${res.status} ${body}`);
  }
  // Some WAHA endpoints (e.g. group rename/picture) return no body on success.
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

// Translates one raw WAHA/whatsmeow group participant (from
// GET /api/{session}/groups/{id} — fields JID, PhoneNumber, LID,
// DisplayName, IsAdmin, IsSuperAdmin) into the shape Baileys'
// groupMetadata() used to return for a participant.
//
// Deliberately does NOT look up WAHA's /contacts endpoint here — this
// runs on every groupMetadata() call, which happens on every dashboard
// page load (see server.js's /api/status and idleReport.js's
// refreshMembership(), both called per-request) — a live HTTP lookup
// per participant on every one of those would be slow and would hammer
// WAHA's API for no benefit. Real names are instead kept fresh in the
// local contacts cache (db.js's upsertContactInfo/getContactInfo) by a
// periodic poll of WAHA's /contacts/all endpoint — see getAllContacts()
// below and webhookHandlers.js, which calls it on a timer, since WAHA
// has no contact-update webhook event to push this instead. idleReport.js
// already has its own cache-fallback chain for exactly this gap and
// needs no changes to use it here.
function translateParticipant(raw) {
  return {
    id: raw.JID,
    phoneNumber: raw.PhoneNumber || undefined,
    name: null,
    notify: null,
    verifiedName: null,
    admin: raw.IsSuperAdmin ? 'superadmin' : raw.IsAdmin ? 'admin' : null,
  };
}

async function groupMetadata(jid) {
  const raw = await wahaFetch(`/api/${WAHA_SESSION}/groups/${encodeURIComponent(jid)}`);
  return {
    subject: raw.Name,
    participants: (raw.Participants || []).map(translateParticipant),
  };
}

async function sendMessage(jid, content) {
  if (content.image) {
    return wahaFetch('/api/sendImage', {
      method: 'POST',
      body: JSON.stringify({
        session: WAHA_SESSION,
        chatId: jid,
        file: {
          mimetype: 'image/jpeg',
          filename: 'image.jpg',
          data: content.image.toString('base64'),
        },
        caption: content.caption,
        ...(content.mentions ? { mentions: content.mentions } : {}),
      }),
    });
  }
  return wahaFetch('/api/sendText', {
    method: 'POST',
    body: JSON.stringify({
      session: WAHA_SESSION,
      chatId: jid,
      text: content.text,
      ...(content.mentions ? { mentions: content.mentions } : {}),
    }),
  });
}

async function groupUpdateSubject(jid, subject) {
  await wahaFetch(`/api/${WAHA_SESSION}/groups/${encodeURIComponent(jid)}/subject`, {
    method: 'PUT',
    body: JSON.stringify({ subject }),
  });
}

async function updateProfilePicture(jid, buffer) {
  await wahaFetch(`/api/${WAHA_SESSION}/groups/${encodeURIComponent(jid)}/picture`, {
    method: 'PUT',
    body: JSON.stringify({ file: { data: buffer.toString('base64') } }),
  });
}

// Fetches WAHA's full resolved-contacts list in one call. This is the
// data source webhookHandlers.js's periodic contact-sync poll uses to
// keep the local contacts cache fresh, since WAHA has no contact-update
// webhook event (confirmed against WAHA's docs during the migration
// spike) to push this instead.
async function getAllContacts() {
  const contacts = await wahaFetch(`/api/${WAHA_SESSION}/contacts/all`);
  return Array.isArray(contacts) ? contacts : [];
}

// Idempotently points this WAHA session's webhooks at this app's
// /webhooks/waha endpoint. WAHA's "update session" endpoint replaces the
// session's whole config, not just the webhooks list, so this is meant
// to run once at startup rather than on every request.
async function configureWebhook(url, hmacKey, events) {
  await wahaFetch(`/api/sessions/${WAHA_SESSION}`, {
    method: 'PUT',
    body: JSON.stringify({
      name: WAHA_SESSION,
      config: {
        webhooks: [{ url, events, hmac: { key: hmacKey } }],
      },
    }),
  });
}

// Mirrors what callers expect from the old Baileys connect(): resolves
// once WhatsApp is reachable, and throws if the session needs
// re-pairing so index.js's existing `main().catch() -> process.exit(1)`
// handling (which Docker's `restart: unless-stopped` policy then
// recovers from, same as before) keeps working unchanged.
//
// Unlike Baileys, WAHA manages its own reconnect to WhatsApp's servers
// independently of this Node process — there's no socket to hand back,
// no pairing-code UI to drive here (pairing/re-pairing is a one-off
// operation against WAHA's own API/dashboard, documented in the deploy
// notes), and no event emitter whose listeners need re-attaching after
// a reconnect, since WAHA's REST API stays a stable endpoint regardless
// of what's happening on the WhatsApp side underneath it.
async function connect(_botPhoneNumber, { webhookUrl, hmacKey, webhookEvents } = {}) {
  assertConfigured();

  const maxAttempts = 10;
  const retryDelayMs = 2000;
  let info = null;
  let lastErr = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      info = await wahaFetch(`/api/sessions/${WAHA_SESSION}`);
      lastErr = null;
      if (info.status === 'WORKING') break;
      if (info.status === 'FAILED') {
        throw new Error(
          `WAHA session "${WAHA_SESSION}" is in FAILED status. Re-pair it via WAHA's own ` +
          'API/dashboard (POST /api/sessions/{session}/restart, then request a fresh ' +
          'pairing code), then restart this app.'
        );
      }
    } catch (err) {
      lastErr = err;
    }
    if (attempt < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }

  if (lastErr) throw lastErr;
  if (!info || info.status !== 'WORKING') {
    throw new Error(
      `WAHA session "${WAHA_SESSION}" never reached WORKING status (last seen: ` +
      `${info ? info.status : 'unreachable'}). Check that WAHA is running and the session is paired.`
    );
  }

  console.log('WhatsApp connection established.');

  if (webhookUrl && hmacKey) {
    await configureWebhook(webhookUrl, hmacKey, webhookEvents || ['message', 'group.v2.participants']);
  }

  return {
    groupMetadata,
    sendMessage,
    groupUpdateSubject,
    updateProfilePicture,
    getAllContacts,
  };
}

module.exports = { connect };
