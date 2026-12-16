const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DATA_DIR = path.join(__dirname, '..', 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'agent.sqlite'));
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS members (
    jid TEXT PRIMARY KEY,
    name TEXT,
    last_seen_at INTEGER,
    joined_at INTEGER,
    is_admin INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS kv (
    key TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE IF NOT EXISTS contacts (
    jid TEXT PRIMARY KEY,
    name TEXT,
    phone TEXT,
    updated_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS titles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    text TEXT NOT NULL,
    sort_order INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS activity_prompts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    text TEXT NOT NULL,
    image_path TEXT,
    sort_order INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS birthdays (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    month INTEGER NOT NULL,
    day INTEGER NOT NULL,
    photo_path TEXT
  );

  CREATE TABLE IF NOT EXISTS scheduled_posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_at INTEGER NOT NULL,
    type TEXT NOT NULL DEFAULT 'message',
    text TEXT,
    image_path TEXT,
    mention_all INTEGER NOT NULL DEFAULT 0,
    mention_phones TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    sent_at INTEGER,
    error TEXT
  );
`);

// Migrations: older databases were created before scheduled_posts could
// represent anything other than a plain message post — add columns
// that were introduced later so existing installs don't need to
// delete their DB.
const scheduledPostsColumns = db.prepare("PRAGMA table_info(scheduled_posts)").all().map((c) => c.name);
if (!scheduledPostsColumns.includes('type')) {
  db.exec("ALTER TABLE scheduled_posts ADD COLUMN type TEXT NOT NULL DEFAULT 'message'");
}
if (!scheduledPostsColumns.includes('mention_all')) {
  db.exec('ALTER TABLE scheduled_posts ADD COLUMN mention_all INTEGER NOT NULL DEFAULT 0');
}
if (!scheduledPostsColumns.includes('mention_phones')) {
  db.exec('ALTER TABLE scheduled_posts ADD COLUMN mention_phones TEXT');
}

const membersColumns = db.prepare('PRAGMA table_info(members)').all().map((c) => c.name);
if (!membersColumns.includes('phone')) {
  db.exec('ALTER TABLE members ADD COLUMN phone TEXT');
}

// ---- Member / idle tracking ----

// A real phone-based JID (@s.whatsapp.net) has the dialable number right
// in it. An @lid JID's `id` is an opaque WhatsApp-privacy identifier, NOT
// a phone number — there's no reliable way to derive one from it alone
// (see the phoneNumber-from-metadata handling in idleReport.js for the
// one place a real number can sometimes still be recovered for @lid
// participants). Returns null rather than guessing.
function phoneFromJid(jid) {
  // WAHA/whatsmeow JIDs sometimes carry a ":<deviceId>" suffix even for
  // other people's JIDs (e.g. "233546867491:57@s.whatsapp.net") -- strip
  // it so callers get a clean dialable number, not "<number>:<device>".
  if (jid && jid.endsWith('@s.whatsapp.net')) return jid.split('@')[0].split(':')[0];
  return null;
}

function upsertMemberSeen(jid, name, whenMs) {
  const phone = phoneFromJid(jid);
  const existing = db.prepare('SELECT jid FROM members WHERE jid = ?').get(jid);
  if (existing) {
    db.prepare(
      'UPDATE members SET last_seen_at = ?, name = COALESCE(?, name), phone = COALESCE(?, phone) WHERE jid = ?'
    ).run(whenMs, name || null, phone, jid);
  } else {
    db.prepare(
      'INSERT INTO members (jid, name, phone, last_seen_at, joined_at) VALUES (?, ?, ?, ?, ?)'
    ).run(jid, name || null, phone, whenMs, whenMs);
  }
}

function syncMembershipList(participants) {
  // participants: [{ jid, name, phone, admin }] — name/phone may be null
  // when WhatsApp didn't give us anything better for this participant
  // right now (most commonly an @lid participant Baileys hasn't resolved
  // to a phone number or push name). COALESCE on conflict means a sync
  // with nothing new never overwrites a name/phone we already learned
  // some other way (e.g. from a message they sent) — only real data
  // replaces real data.
  const now = Date.now();
  const upsert = db.prepare(`
    INSERT INTO members (jid, name, phone, joined_at, is_admin)
    VALUES (@jid, @name, @phone, @now, @admin)
    ON CONFLICT(jid) DO UPDATE SET
      name = COALESCE(excluded.name, members.name),
      phone = COALESCE(excluded.phone, members.phone),
      is_admin = excluded.is_admin
  `);
  const tx = db.transaction((rows) => {
    for (const p of rows) {
      upsert.run({ jid: p.jid, name: p.name ?? null, phone: p.phone ?? null, now, admin: p.admin ? 1 : 0 });
    }
  });
  tx(participants);

  // Remove members who left the group
  const currentJids = new Set(participants.map((p) => p.jid));
  const existing = db.prepare('SELECT jid FROM members').all();
  const del = db.prepare('DELETE FROM members WHERE jid = ?');
  for (const row of existing) {
    if (!currentJids.has(row.jid)) del.run(row.jid);
  }
}

function getMemberByJid(jid) {
  return db.prepare('SELECT * FROM members WHERE jid = ?').get(jid);
}

// Fed by the bot's `contacts.upsert` / `contacts.update` listeners in
// index.js — these fire whenever WhatsApp's own account-level contact
// sync learns (or updates) something about a JID, independent of
// whether that person has ever posted in the group or whether a
// groupMetadata() call resolved anything for them. Deliberately an
// UPDATE-only, not an upsert: contact events cover the bot's whole
// address book, not just this group's members, so a JID that isn't
// already a tracked member (an existing row) is simply not relevant
// here and shouldn't create one. COALESCE-safe for the same reason as
// everywhere else — a contact event with nothing new never overwrites
// something already known.
function updateMemberContactInfo(jid, { name, phone }) {
  if (!name && !phone) return;
  db.prepare(
    'UPDATE members SET name = COALESCE(?, name), phone = COALESCE(?, phone) WHERE jid = ?'
  ).run(name || null, phone || null, jid);
}

// Companion to updateMemberContactInfo, but always upserts (unlike that
// UPDATE-only function) into a table that isn't scoped to group
// membership at all. This exists because contacts.upsert/update can —
// and in practice does — fire for a JID before that person's members
// row is ever created (e.g. a group member who hasn't posted yet, so
// syncMembershipList() hasn't inserted them). Without somewhere
// membership-independent to land, that contact info is just lost:
// updateMemberContactInfo() is a no-op against a row that doesn't
// exist yet, and by the time the row does get created (next
// refreshMembership() call), the one-time contact event that knew
// their real name has already come and gone. Storing it here means
// refreshMembership() can still look it up whenever it eventually
// runs, regardless of which happened first.
function upsertContactInfo(jid, { name, phone }) {
  if (!name && !phone) return;
  db.prepare(
    `INSERT INTO contacts (jid, name, phone, updated_at) VALUES (@jid, @name, @phone, @now)
     ON CONFLICT(jid) DO UPDATE SET
       name = COALESCE(excluded.name, contacts.name),
       phone = COALESCE(excluded.phone, contacts.phone),
       updated_at = excluded.updated_at`
  ).run({ jid, name: name || null, phone: phone || null, now: Date.now() });
}

function getContactInfo(jid) {
  return db.prepare('SELECT name, phone FROM contacts WHERE jid = ?').get(jid);
}

// Admins are included here deliberately (as of this query) — earlier
// versions excluded them on the assumption you wouldn't want to nudge
// an admin about going quiet, but that also meant they never showed up
// on the Active list either. Now everyone in the group, admin or not,
// is covered by exactly one of getIdleMembers/getActiveMembers —
// including being tagged in the automated weekly idle-report post if
// an admin goes quiet too.
function getIdleMembers(idleAfterDays) {
  const cutoff = Date.now() - idleAfterDays * 24 * 60 * 60 * 1000;
  return db
    .prepare(
      'SELECT jid, name, phone, last_seen_at, joined_at, is_admin FROM members WHERE (last_seen_at IS NULL OR last_seen_at < ?) ORDER BY COALESCE(last_seen_at, joined_at) ASC'
    )
    .all(cutoff);
}

// The mirror image of getIdleMembers — everyone who HAS posted within
// the idle window, most-recently-active first. Together the two
// functions partition every tracked member into exactly one list.
function getActiveMembers(idleAfterDays) {
  const cutoff = Date.now() - idleAfterDays * 24 * 60 * 60 * 1000;
  return db
    .prepare(
      'SELECT jid, name, phone, last_seen_at, joined_at, is_admin FROM members WHERE last_seen_at IS NOT NULL AND last_seen_at >= ? ORDER BY last_seen_at DESC'
    )
    .all(cutoff);
}

function getKV(key, fallback = null) {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

function setKV(key, value) {
  db.prepare(
    'INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, String(value));
}

// ---- Titles ----

function listTitles() {
  return db.prepare('SELECT * FROM titles ORDER BY sort_order ASC, id ASC').all();
}

function createTitle({ text, sortOrder = 0 }) {
  const info = db.prepare('INSERT INTO titles (text, sort_order) VALUES (?, ?)').run(text, sortOrder);
  return info.lastInsertRowid;
}

function updateTitle(id, { text, sortOrder }) {
  db.prepare('UPDATE titles SET text = COALESCE(?, text), sort_order = COALESCE(?, sort_order) WHERE id = ?')
    .run(text ?? null, sortOrder ?? null, id);
}

function deleteTitle(id) {
  db.prepare('DELETE FROM titles WHERE id = ?').run(id);
}

// ---- Activity prompts ----

function listPrompts() {
  return db.prepare('SELECT * FROM activity_prompts ORDER BY sort_order ASC, id ASC').all();
}

function getPromptById(id) {
  return db.prepare('SELECT * FROM activity_prompts WHERE id = ?').get(id);
}

function createPrompt({ text, imagePath = null, sortOrder = 0 }) {
  const info = db
    .prepare('INSERT INTO activity_prompts (text, image_path, sort_order) VALUES (?, ?, ?)')
    .run(text, imagePath, sortOrder);
  return info.lastInsertRowid;
}

function updatePrompt(id, { text, imagePath, sortOrder }) {
  db.prepare(
    'UPDATE activity_prompts SET text = COALESCE(?, text), image_path = COALESCE(?, image_path), sort_order = COALESCE(?, sort_order) WHERE id = ?'
  ).run(text ?? null, imagePath ?? null, sortOrder ?? null, id);
}

function deletePrompt(id) {
  db.prepare('DELETE FROM activity_prompts WHERE id = ?').run(id);
}

// ---- Birthdays ----

function listBirthdays() {
  return db.prepare('SELECT * FROM birthdays ORDER BY month ASC, day ASC, id ASC').all();
}

function getBirthdayById(id) {
  return db.prepare('SELECT * FROM birthdays WHERE id = ?').get(id);
}

function createBirthday({ name, phone, month, day, photoPath = null }) {
  const info = db
    .prepare('INSERT INTO birthdays (name, phone, month, day, photo_path) VALUES (?, ?, ?, ?, ?)')
    .run(name, phone, month, day, photoPath);
  return info.lastInsertRowid;
}

function updateBirthday(id, { name, phone, month, day, photoPath }) {
  db.prepare(
    `UPDATE birthdays SET
      name = COALESCE(?, name),
      phone = COALESCE(?, phone),
      month = COALESCE(?, month),
      day = COALESCE(?, day),
      photo_path = COALESCE(?, photo_path)
     WHERE id = ?`
  ).run(name ?? null, phone ?? null, month ?? null, day ?? null, photoPath ?? null, id);
}

function deleteBirthday(id) {
  db.prepare('DELETE FROM birthdays WHERE id = ?').run(id);
}

function getTodaysBirthdays(now = new Date()) {
  return db
    .prepare('SELECT * FROM birthdays WHERE month = ? AND day = ?')
    .all(now.getMonth() + 1, now.getDate());
}

// ---- Scheduled (one-off) posts ----

function listScheduledPosts() {
  return db.prepare('SELECT * FROM scheduled_posts ORDER BY run_at ASC').all();
}

function getScheduledPostById(id) {
  return db.prepare('SELECT * FROM scheduled_posts WHERE id = ?').get(id);
}

function createScheduledPost({
  runAt,
  type = 'message',
  text = null,
  imagePath = null,
  mentionAll = false,
  mentionPhones = null,
}) {
  const info = db
    .prepare(
      `INSERT INTO scheduled_posts
        (run_at, type, text, image_path, mention_all, mention_phones, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(runAt, type, text, imagePath, mentionAll ? 1 : 0, mentionPhones, 'pending', Date.now());
  return info.lastInsertRowid;
}

function deleteScheduledPost(id) {
  db.prepare("DELETE FROM scheduled_posts WHERE id = ? AND status = 'pending'").run(id);
}

// Puts an already-sent or failed post back in the queue at a new time,
// reusing its existing type/text/image/mentions rather than making the
// user redo all of that (and re-upload any image) from scratch.
function rescheduleScheduledPost(id, runAtMs) {
  db.prepare(
    "UPDATE scheduled_posts SET run_at = ?, status = 'pending', sent_at = NULL, error = NULL WHERE id = ?"
  ).run(runAtMs, id);
}

function getDuePosts(nowMs) {
  return db
    .prepare("SELECT * FROM scheduled_posts WHERE status = 'pending' AND run_at <= ? ORDER BY run_at ASC")
    .all(nowMs);
}

function markPostSent(id) {
  db.prepare("UPDATE scheduled_posts SET status = 'sent', sent_at = ? WHERE id = ?").run(Date.now(), id);
}

function markPostFailed(id, errorMessage) {
  db.prepare("UPDATE scheduled_posts SET status = 'failed', error = ?, sent_at = ? WHERE id = ?")
    .run(errorMessage, Date.now(), id);
}

module.exports = {
  db,
  upsertMemberSeen,
  syncMembershipList,
  phoneFromJid,
  getIdleMembers,
  getActiveMembers,
  getMemberByJid,
  updateMemberContactInfo,
  upsertContactInfo,
  getContactInfo,
  getKV,
  setKV,
  listTitles,
  createTitle,
  updateTitle,
  deleteTitle,
  listPrompts,
  getPromptById,
  createPrompt,
  updatePrompt,
  deletePrompt,
  listBirthdays,
  getBirthdayById,
  createBirthday,
  updateBirthday,
  deleteBirthday,
  getTodaysBirthdays,
  listScheduledPosts,
  getScheduledPostById,
  createScheduledPost,
  deleteScheduledPost,
  rescheduleScheduledPost,
  getDuePosts,
  markPostSent,
  markPostFailed,
};
