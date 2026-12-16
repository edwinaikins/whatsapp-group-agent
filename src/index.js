const { loadConfig } = require('./config');
const { connect } = require('./whatsapp');
const server = require('./server');
const titleRotator = require('./features/titleRotator');
const dailyActivity = require('./features/dailyActivity');
const idleReport = require('./features/idleReport');
const birthday = require('./features/birthday');
const scheduledPosts = require('./features/scheduledPosts');
const connectionWatchdog = require('./features/connectionWatchdog');

async function main() {
  const cfg = loadConfig();

  // Make sure all Date-based day/month math in features runs in the
  // configured timezone regardless of the host server's default TZ.
  process.env.TZ = cfg.timezone;

  if (!cfg.groupJid) {
    console.warn(
      '[startup] GROUP_JID is not set in .env yet. The bot will still connect, but ' +
      'features that post to the group need it set.'
    );
  }

  // Unlike Baileys, WAHA's REST API stays a stable endpoint regardless of
  // what's happening on the WhatsApp side underneath it, and WAHA
  // delivers incoming messages/membership changes via the HTTP webhook
  // configured below (see server.js's /webhooks/waha route and
  // webhookHandlers.js) rather than an in-process event emitter -- so
  // there's no "re-attach listeners to every fresh socket" dance needed
  // here any more.
  const sock = await connect(cfg.botPhoneNumber, {
    webhookUrl: process.env.WAHA_WEBHOOK_URL,
    hmacKey: process.env.WAHA_WEBHOOK_HMAC_SECRET,
  });
  console.log('[startup] Connected. Bot is live.');

  if (cfg.groupJid) {
    try {
      const metadata = await sock.groupMetadata(cfg.groupJid);
      console.log(`[startup] Connected to group "${metadata.subject}" (${metadata.participants.length} members).`);
    } catch (err) {
      console.error('[startup] Could not fetch group metadata. Is GROUP_JID correct and is the bot a member?', err.message);
    }
  }

  titleRotator.register(sock, cfg);
  dailyActivity.register(sock, cfg);
  idleReport.register(sock, cfg);
  birthday.register(sock, cfg);
  scheduledPosts.register(sock, cfg);
  connectionWatchdog.register(sock, cfg);

  console.log('[startup] All scheduled features registered. Waiting for cron ticks...');

  server.start(sock, cfg);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
