const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const basicAuth = require('express-basic-auth');
const multer = require('multer');

const {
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
  listScheduledPosts,
  getScheduledPostById,
  createScheduledPost,
  deleteScheduledPost,
  rescheduleScheduledPost,
  getIdleMembers,
  getActiveMembers,
  getMemberByJid,
  getKV,
  setKV,
} = require('./db');
const titleRotator = require('./features/titleRotator');
const dailyActivity = require('./features/dailyActivity');
const idleReport = require('./features/idleReport');

const BIRTHDAY_TEMPLATE_KV_KEY = 'birthday_message_template';
const IDLE_MESSAGE_KV_KEY = 'idle_nudge_message_template';
const DEFAULT_IDLE_MESSAGE =
  "Hey {name} 👋 haven't seen you in the group in a while — just checking in, everything okay?";

// Only understands the simple "M H * * D" shape the dashboard's day/time
// pickers produce. A cron expression hand-edited in config.json into
// something more exotic (ranges, steps, multiple days) won't match —
// callers should treat a null return as "can't be shown in the simple
// picker, display the raw cron string instead."
function parseSimpleCron(cronExpr) {
  const m = /^(\d{1,2}) (\d{1,2}) \* \* (\*|[0-6])$/.exec(String(cronExpr).trim());
  if (!m) return null;
  return {
    minute: Number(m[1]),
    hour: Number(m[2]),
    dayOfWeek: m[3] === '*' ? '*' : Number(m[3]),
  };
}

// Shared validation for the two "day of week + time" schedule endpoints
// (title rotation, idle report). Daily activity only needs hour/minute
// since it always runs every day, so it validates that inline.
function parseHourMinuteDayOfWeek(body) {
  const hour = Number(body.hour);
  const minute = Number(body.minute);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return { error: 'hour must be 0-23' };
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return { error: 'minute must be 0-59' };
  let dayOfWeek = body.dayOfWeek;
  if (dayOfWeek === undefined || dayOfWeek === null || dayOfWeek === '' || dayOfWeek === '*') {
    dayOfWeek = '*';
  } else {
    dayOfWeek = Number(dayOfWeek);
    if (!Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) {
      return { error: 'dayOfWeek must be 0-6 (Sun-Sat) or omitted for every day' };
    }
  }
  return { hour, minute, dayOfWeek };
}

const UPLOADS_DIR = path.join(__dirname, '..', 'data', 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

function removeUploadedFile(filename) {
  if (!filename) return;
  fs.unlink(path.join(UPLOADS_DIR, filename), (err) => {
    if (err && err.code !== 'ENOENT') {
      console.error(`[server] Failed to remove upload "${filename}":`, err.message);
    }
  });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || '';
    cb(null, `${crypto.randomUUID()}${ext}`);
  },
});
const upload = multer({ storage, limits: { fileSize: 15 * 1024 * 1024 } });

function start(sock, cfg) {
  const app = express();
  app.use(express.json({
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  }));

  // ---- WAHA inbound webhook ----
  // Registered before basicAuth below: WAHA calls this directly (no browser
  // session), so it's authenticated via HMAC signature instead of basic auth.
  // See https://waha.devlike.pro/docs/how-to/events for the webhook envelope.
  app.post('/webhooks/waha', (req, res) => {
    const secret = process.env.WAHA_WEBHOOK_HMAC_SECRET;
    if (!secret) {
      console.error('[waha-webhook] WAHA_WEBHOOK_HMAC_SECRET is not set; rejecting webhook.');
      return res.status(500).end();
    }
    const signature = req.headers['x-webhook-hmac'];
    if (!signature || !req.rawBody) {
      console.warn('[waha-webhook] Rejected webhook with missing signature or body.');
      return res.status(401).end();
    }
    const expected = crypto.createHmac('sha512', secret).update(req.rawBody).digest('hex');
    let valid = false;
    try {
      const sigBuf = Buffer.from(signature, 'hex');
      const expectedBuf = Buffer.from(expected, 'hex');
      valid = sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf);
    } catch (err) {
      valid = false;
    }
    if (!valid) {
      console.warn('[waha-webhook] Rejected webhook with invalid HMAC signature.');
      return res.status(401).end();
    }

    // TEMP DIAGNOSTIC (waha-migration): WAHA's docs don't document the
    // exact field names for a GROUP message's sender (payload.participant?
    // payload.author?) or push name, so log the full envelope once to
    // capture a real example before writing the real dispatch logic below.
    // Remove this block once that's confirmed and real dispatch is in.
    console.log(`[waha-webhook] Received event: ${req.body.event} (session: ${req.body.session})`);
    console.log(`[waha-webhook:diag] Full payload: ${JSON.stringify(req.body)}`);

    // TODO(waha-migration): dispatch req.body.event ('message',
    // 'group.v2.participants', ...) to the same feature handlers Baileys'
    // in-process listeners call today.
    res.status(200).end();
  });

  const adminUser = process.env.ADMIN_USER || 'admin';
  const adminPassword = process.env.ADMIN_PASSWORD;
  if (!adminPassword) {
    console.warn(
      '[server] ADMIN_PASSWORD is not set in .env — using a random one-time password ' +
      'printed once below, since the dashboard must not be left unauthenticated.'
    );
  }
  const effectivePassword = adminPassword || crypto.randomBytes(16).toString('hex');
  if (!adminPassword) {
    console.warn(`[server] One-time dashboard password: ${effectivePassword}`);
  }

  app.use(
    basicAuth({
      users: { [adminUser]: effectivePassword },
      challenge: true,
      realm: 'whatsapp-group-agent',
    })
  );

  app.use('/uploads', express.static(UPLOADS_DIR));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  // ---- Status ----
  app.get('/api/status', async (req, res) => {
    try {
      const metadata = await sock.groupMetadata(cfg.groupJid);
      const idle = getIdleMembers(cfg.idleReport.idleAfterDays);
      res.json({
        connected: true,
        groupJid: cfg.groupJid,
        groupName: metadata.subject,
        memberCount: metadata.participants.length,
        idleCount: idle.length,
      });
    } catch (err) {
      res.json({ connected: false, error: err.message });
    }
  });

  // ---- Titles ----
  app.get('/api/titles', (req, res) => res.json(listTitles()));

  app.post('/api/titles', (req, res) => {
    const { text, sortOrder } = req.body;
    if (!text) return res.status(400).json({ error: 'text is required' });
    const id = createTitle({ text, sortOrder: Number(sortOrder) || 0 });
    res.json({ id });
  });

  app.put('/api/titles/:id', (req, res) => {
    updateTitle(req.params.id, {
      text: req.body.text,
      sortOrder: req.body.sortOrder !== undefined ? Number(req.body.sortOrder) : undefined,
    });
    res.json({ ok: true });
  });

  app.delete('/api/titles/:id', (req, res) => {
    deleteTitle(req.params.id);
    res.json({ ok: true });
  });

  // ---- Activity prompts ----
  app.get('/api/prompts', (req, res) => res.json(listPrompts()));

  app.post('/api/prompts', upload.single('image'), (req, res) => {
    const { text, sortOrder } = req.body;
    if (!text) return res.status(400).json({ error: 'text is required' });
    const id = createPrompt({
      text,
      sortOrder: Number(sortOrder) || 0,
      imagePath: req.file ? req.file.filename : null,
    });
    res.json({ id });
  });

  app.put('/api/prompts/:id', upload.single('image'), (req, res) => {
    const existing = req.file ? getPromptById(req.params.id) : null;
    updatePrompt(req.params.id, {
      text: req.body.text,
      sortOrder: req.body.sortOrder !== undefined ? Number(req.body.sortOrder) : undefined,
      imagePath: req.file ? req.file.filename : undefined,
    });
    if (existing) removeUploadedFile(existing.image_path);
    res.json({ ok: true });
  });

  app.delete('/api/prompts/:id', (req, res) => {
    const existing = getPromptById(req.params.id);
    deletePrompt(req.params.id);
    if (existing) removeUploadedFile(existing.image_path);
    res.json({ ok: true });
  });

  // ---- Birthdays ----
  app.get('/api/birthdays', (req, res) => res.json(listBirthdays()));

  app.post('/api/birthdays', upload.single('photo'), (req, res) => {
    const { name, phone, month, day } = req.body;
    if (!name || !phone || !month || !day) {
      return res.status(400).json({ error: 'name, phone, month, and day are required' });
    }
    const id = createBirthday({
      name,
      phone,
      month: Number(month),
      day: Number(day),
      photoPath: req.file ? req.file.filename : null,
    });
    res.json({ id });
  });

  app.put('/api/birthdays/:id', upload.single('photo'), (req, res) => {
    const { name, phone, month, day } = req.body;
    const existing = req.file ? getBirthdayById(req.params.id) : null;
    updateBirthday(req.params.id, {
      name,
      phone,
      month: month !== undefined ? Number(month) : undefined,
      day: day !== undefined ? Number(day) : undefined,
      photoPath: req.file ? req.file.filename : undefined,
    });
    if (existing) removeUploadedFile(existing.photo_path);
    res.json({ ok: true });
  });

  app.delete('/api/birthdays/:id', (req, res) => {
    const existing = getBirthdayById(req.params.id);
    deleteBirthday(req.params.id);
    if (existing) removeUploadedFile(existing.photo_path);
    res.json({ ok: true });
  });

  // ---- Birthday message template ----
  app.get('/api/settings/birthday-template', (req, res) => {
    res.json({ template: getKV(BIRTHDAY_TEMPLATE_KV_KEY, cfg.birthdays.messageTemplate) });
  });

  app.post('/api/settings/birthday-template', (req, res) => {
    const { template } = req.body;
    if (!template || !template.trim()) {
      return res.status(400).json({ error: 'template is required' });
    }
    setKV(BIRTHDAY_TEMPLATE_KV_KEY, template);
    res.json({ ok: true });
  });

  // ---- Posting schedule (title rotation / daily activity) ----
  // These change WHEN the two recurring features fire. What they post
  // (titles, prompts) is managed by the sections above/below; this is
  // purely the cron timing, editable here instead of config.json + restart.
  app.get('/api/settings/schedules', (req, res) => {
    const titleCron = getKV(titleRotator.CRON_KV_KEY, cfg.titleRotation.cron);
    const activityCron = getKV(dailyActivity.CRON_KV_KEY, cfg.dailyActivity.cron);
    const idleCron = getKV(idleReport.CRON_KV_KEY, cfg.idleReport.cron);
    const titleParsed = parseSimpleCron(titleCron);
    const activityParsed = parseSimpleCron(activityCron);
    const idleParsed = parseSimpleCron(idleCron);

    res.json({
      titleRotation: {
        cron: titleCron,
        enabled: cfg.titleRotation.enabled,
        custom: !titleParsed,
        ...(titleParsed || {}),
      },
      dailyActivity: {
        cron: activityCron,
        enabled: cfg.dailyActivity.enabled,
        custom: !activityParsed,
        ...(activityParsed || {}),
      },
      idleReport: {
        cron: idleCron,
        enabled: cfg.idleReport.enabled,
        custom: !idleParsed,
        ...(idleParsed || {}),
      },
    });
  });

  app.post('/api/settings/schedules/title-rotation', (req, res) => {
    const parsed = parseHourMinuteDayOfWeek(req.body);
    if (parsed.error) return res.status(400).json({ error: parsed.error });

    const cronExpr = `${parsed.minute} ${parsed.hour} * * ${parsed.dayOfWeek}`;
    const applied = titleRotator.reschedule(cronExpr);
    if (!applied) {
      return res.status(400).json({ error: 'Title rotation is disabled (titleRotation.enabled is false in config.json)' });
    }
    res.json({ ok: true, cron: cronExpr });
  });

  app.post('/api/settings/schedules/daily-activity', (req, res) => {
    const hour = Number(req.body.hour);
    const minute = Number(req.body.minute);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
      return res.status(400).json({ error: 'hour must be 0-23' });
    }
    if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
      return res.status(400).json({ error: 'minute must be 0-59' });
    }

    const cronExpr = `${minute} ${hour} * * *`;
    const applied = dailyActivity.reschedule(cronExpr);
    if (!applied) {
      return res.status(400).json({ error: 'Daily activity posting is disabled (dailyActivity.enabled is false in config.json)' });
    }
    res.json({ ok: true, cron: cronExpr });
  });

  app.post('/api/settings/schedules/idle-report', (req, res) => {
    const parsed = parseHourMinuteDayOfWeek(req.body);
    if (parsed.error) return res.status(400).json({ error: parsed.error });

    const cronExpr = `${parsed.minute} ${parsed.hour} * * ${parsed.dayOfWeek}`;
    const applied = idleReport.reschedule(cronExpr);
    if (!applied) {
      return res.status(400).json({ error: 'Idle reporting is disabled (idleReport.enabled is false in config.json)' });
    }
    res.json({ ok: true, cron: cronExpr });
  });

  // ---- Member activity (inactive + active) ----
  // Refreshes membership from WhatsApp first so both lists reflect
  // who's actually still in the group (matches the same refresh the
  // weekly idle report itself does) — done once here rather than once
  // per list, since it's a live round-trip to WhatsApp.
  app.get('/api/member-activity', async (req, res) => {
    try {
      await idleReport.refreshMembership(sock, cfg.groupJid, cfg.botPhoneNumber);
    } catch (err) {
      console.error('[server] Failed to refresh membership before member-activity list:', err.message);
    }
    const now = Date.now();
    const idle = getIdleMembers(cfg.idleReport.idleAfterDays).map((m) => ({
      ...m,
      daysIdle: m.last_seen_at ? Math.floor((now - m.last_seen_at) / (24 * 60 * 60 * 1000)) : null,
    }));
    const active = getActiveMembers(cfg.idleReport.idleAfterDays).map((m) => ({
      ...m,
      daysAgo: Math.floor((now - m.last_seen_at) / (24 * 60 * 60 * 1000)),
    }));
    res.json({ idle, active });
  });

  app.get('/api/settings/idle-message', (req, res) => {
    res.json({ template: getKV(IDLE_MESSAGE_KV_KEY, DEFAULT_IDLE_MESSAGE) });
  });

  app.post('/api/settings/idle-message', (req, res) => {
    const { template } = req.body;
    if (!template || !template.trim()) {
      return res.status(400).json({ error: 'template is required' });
    }
    setKV(IDLE_MESSAGE_KV_KEY, template);
    res.json({ ok: true });
  });

  // Posts a check-up message IN THE GROUP that tags one idle member —
  // either the text the admin typed for that person, or (if left
  // blank) the saved default nudge template with {name} filled in.
  // Posts to the group with a visible @-mention rather than DMing the
  // member privately. The mention tag is prepended here rather than
  // left to the template, since WhatsApp only renders a mention as a
  // visible, tappable @tag when the message text itself contains the
  // literal "@<number>" for that JID — just passing `mentions` without
  // it resolves the tag internally but shows nothing highlighted.
  // Prepending it ourselves means it always renders regardless of how
  // the template is edited from the dashboard. This is separate from
  // the weekly automated group report, which posts one combined tagged
  // list for everyone idle at once instead of one at a time.
  app.post('/api/idle-members/:jid/message', async (req, res) => {
    try {
      const jid = req.params.jid;
      const member = getMemberByJid(jid);
      if (!member) return res.status(404).json({ error: 'member not found' });

      const customText = req.body.text && req.body.text.trim();
      let text = customText;
      if (!text) {
        const template = getKV(IDLE_MESSAGE_KV_KEY, DEFAULT_IDLE_MESSAGE);
        text = template.replace('{name}', member.name || 'there');
      }

      const mentionTag = `@${jid.split('@')[0]}`;
      await sock.sendMessage(cfg.groupJid, { text: `${mentionTag} ${text}`, mentions: [jid] });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ---- Scheduled one-off posts ----
  app.get('/api/scheduled-posts', (req, res) => res.json(listScheduledPosts()));

  app.post('/api/scheduled-posts', upload.single('image'), (req, res) => {
    const { runAt, text } = req.body;
    const type = ['message', 'rename', 'icon'].includes(req.body.type) ? req.body.type : 'message';
    const mentionAll = type === 'message' && ['true', 'on', '1'].includes(req.body.mentionAll);
    const mentionPhones = type === 'message' && req.body.mentionPhones ? req.body.mentionPhones.trim() : null;

    if (!runAt) return res.status(400).json({ error: 'runAt is required' });
    const runAtMs = new Date(runAt).getTime();
    if (Number.isNaN(runAtMs)) return res.status(400).json({ error: 'runAt is not a valid date/time' });

    if (type === 'rename' && !text) {
      return res.status(400).json({ error: 'A new group name is required to schedule a rename' });
    }
    if (type === 'icon' && !req.file) {
      return res.status(400).json({ error: 'An image is required to schedule an icon change' });
    }
    if (type === 'message' && !text && !req.file && !mentionAll && !mentionPhones) {
      return res.status(400).json({ error: 'Add text, an image, or someone to tag' });
    }

    const id = createScheduledPost({
      runAt: runAtMs,
      type,
      text: text || null,
      imagePath: req.file ? req.file.filename : null,
      mentionAll,
      mentionPhones,
    });
    res.json({ id });
  });

  app.delete('/api/scheduled-posts/:id', (req, res) => {
    const existing = getScheduledPostById(req.params.id);
    deleteScheduledPost(req.params.id);
    if (existing && existing.status === 'pending') removeUploadedFile(existing.image_path);
    res.json({ ok: true });
  });

  app.post('/api/scheduled-posts/:id/reschedule', (req, res) => {
    const existing = getScheduledPostById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'not found' });

    const { runAt } = req.body;
    if (!runAt) return res.status(400).json({ error: 'runAt is required' });
    const runAtMs = new Date(runAt).getTime();
    if (Number.isNaN(runAtMs)) return res.status(400).json({ error: 'runAt is not a valid date/time' });

    rescheduleScheduledPost(req.params.id, runAtMs);
    res.json({ ok: true });
  });

  // ---- Group controls ----
  app.post('/api/group/name', async (req, res) => {
    try {
      const { name } = req.body;
      if (!name) return res.status(400).json({ error: 'name is required' });
      await sock.groupUpdateSubject(cfg.groupJid, name);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/group/icon', upload.single('icon'), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'icon file is required' });
      const buffer = fs.readFileSync(req.file.path);
      await sock.updateProfilePicture(cfg.groupJid, buffer);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    } finally {
      // The icon isn't referenced by any DB row, so it doesn't need to
      // stick around in data/uploads/ once WhatsApp has it.
      if (req.file) removeUploadedFile(req.file.filename);
    }
  });

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, () => {
    console.log(`[server] Dashboard listening on port ${port} (only reachable via the reverse proxy).`);
  });
}

module.exports = { start };
