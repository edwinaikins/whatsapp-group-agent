// Dispatches WAHA webhook events into the same local state (member-seen
// tracking, contact-name caching) the old Baileys in-process event
// listeners in index.js used to maintain -- just driven by WAHA's HTTP
// webhook payloads instead of Baileys' own event emitter. Called from
// server.js's /webhooks/waha route, after HMAC verification.

const { upsertMemberSeen, upsertContactInfo, updateMemberContactInfo } = require('./db');

// WAHA/whatsmeow JIDs sometimes carry a ":<deviceId>" suffix even on
// OTHER people's alt-JIDs -- confirmed via a live webhook capture during
// the migration (e.g. "233546867491:57@s.whatsapp.net" for a message
// sender who isn't the bot itself) -- which isn't part of the actual
// phone number. Strip it before treating the local part as digits.
function digitsFromAltJid(altJid) {
  if (!altJid) return null;
  const digits = altJid.split('@')[0].split(':')[0];
  return /^\d+$/.test(digits) ? digits : null;
}

// WAHA's own contacts endpoints use the "@c.us" suffix for phone-based
// ids, where the rest of this codebase (and Baileys before it) uses
// "@s.whatsapp.net". idleReport.js's existing contacts-cache lookup
// (unchanged by this migration) builds its fallback key as
// "<phone>@s.whatsapp.net" -- normalize to that convention on the way
// in so that lookup keeps matching, rather than touching every reader.
function normalizeContactId(id) {
  if (id && id.endsWith('@c.us')) return `${id.split('@')[0]}@s.whatsapp.net`;
  return id;
}

function handleMessage(payload) {
  if (!payload || payload.fromMe) return; // only track messages from real members

  const chatJid = payload.from;
  if (!chatJid || !chatJid.endsWith('@g.us')) return; // not a group message, nothing to track

  // In WAHA's group message shape, `participant` is the actual sender
  // within the group (the group chat's own JID is `from`); falling back
  // to `from` covers any message shape where that isn't populated.
  const senderJid = payload.participant || chatJid;
  const info = (payload._data && payload._data.Info) || {};
  const pushName = info.PushName || null;
  const resolvedPhone = digitsFromAltJid(info.SenderAlt);
  const whenMs = (payload.timestamp || Date.now() / 1000) * 1000;

  upsertMemberSeen(senderJid, pushName, whenMs);
  if (pushName || resolvedPhone) {
    upsertContactInfo(senderJid, { name: pushName, phone: resolvedPhone });
    updateMemberContactInfo(senderJid, { name: pushName, phone: resolvedPhone });
  }
}

// Mirrors the old group-participants.update listener, which only ever
// logged -- membership itself is reconciled by refreshMembership()
// (idleReport.js), not by this event.
function handleGroupParticipants(payload) {
  if (!payload) return;
  const groupId = payload.group && payload.group.id;
  const ids = (payload.participants || []).map((p) => p.id).join(', ') || '(none)';
  console.log(`[group] participants update in ${groupId || '(unknown group)'}:`, ids);
}

function dispatch(event, payload) {
  switch (event) {
    case 'message':
      handleMessage(payload);
      break;
    case 'group.v2.participants':
      handleGroupParticipants(payload);
      break;
    default:
      // Nothing else is wired up yet -- ignore silently.
      break;
  }
}

// Periodically polls WAHA's resolved-contacts list and feeds it into the
// same local contacts cache the old contacts.upsert/contacts.update
// Baileys listeners used to keep fresh. WAHA has no contact-update
// webhook event (confirmed against its docs during the migration
// spike), so this poll is the only way new/changed contact names reach
// the cache going forward.
function startContactSyncPoll(sock, intervalMs = 15 * 60 * 1000) {
  async function poll() {
    try {
      const contacts = await sock.getAllContacts();
      let updated = 0;
      for (const c of contacts) {
        if (!c || !c.id) continue;
        const name = c.name || c.pushname || null;
        if (!name) continue;
        const id = normalizeContactId(c.id);
        upsertContactInfo(id, { name, phone: null });
        updateMemberContactInfo(id, { name, phone: null });
        updated += 1;
      }
      console.log(`[contactSync] Polled ${contacts.length} WAHA contacts, ${updated} had a usable name.`);
    } catch (err) {
      console.error('[contactSync] Failed to poll WAHA contacts:', err.message);
    }
  }
  poll();
  return setInterval(poll, intervalMs);
}

module.exports = { dispatch, startContactSyncPoll };
