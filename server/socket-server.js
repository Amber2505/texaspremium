// socket-server.js

// Fix for Azure SDK: crypto must be global before any imports
const { webcrypto } = require('crypto');
if (!globalThis.crypto) globalThis.crypto = webcrypto;

const { createServer } = require('http');
const { Server } = require('socket.io');
const { MongoClient } = require('mongodb');
const express = require('express');
const { BlobServiceClient } = require('@azure/storage-blob');

const app = express();
app.use(express.json());

const httpServer = createServer(app);

const io = new Server(httpServer, {
  cors: {
    origin: [
      "http://localhost:3000",
      "https://www.texaspremiumins.com",
      "https://texaspremium-git-main-amber2505s-projects.vercel.app",
      "https://texaspremium-elczh28e2-amber2505s-projects.vercel.app",
      "https://texaspremium-production.up.railway.app"
    ],
    methods: ["GET", "POST"],
    credentials: true
  },
  pingTimeout: 120000,
  pingInterval: 25000,
  transports: ['websocket', 'polling'],
  allowEIO3: true
});

// ================================================
// CONSTANTS
// ================================================
const MY_PHONE_NUMBER = process.env.MY_PHONE_NUMBER || '+14697295185';
const RINGCENTRAL_SERVER = 'https://platform.ringcentral.com';
let scheduleCollection;

// ================================================
// HELPER: Normalize phone number
// ================================================
function normalizePhone(phone) {
  if (!phone) return '';
  const digits = phone.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  if (phone.startsWith('+')) return phone;
  return `+${digits}`;
}

// ================================================
// HELPER: Determine if message is group and build conversationId
// ================================================
function getConversationInfo(msg) {
  const myPhone = normalizePhone(MY_PHONE_NUMBER);
  const fromPhone = normalizePhone(msg.from?.phoneNumber || '');
  const toPhones = (msg.to || []).map(t => normalizePhone(t.phoneNumber || '')).filter(Boolean);

  const otherRecipients = toPhones.filter(p => p !== myPhone);

  const participants = new Set();

  if (msg.direction === 'Inbound') {
    participants.add(fromPhone);
    otherRecipients.forEach(p => participants.add(p));
  } else {
    otherRecipients.forEach(p => participants.add(p));
  }

  const participantsArray = Array.from(participants).filter(Boolean).sort();
  const isGroup = participantsArray.length > 1;
  const conversationId = participantsArray.join(',');
  const primaryPhone = msg.direction === 'Inbound' ? fromPhone : participantsArray[0] || '';

  return {
    conversationId,
    participants: participantsArray,
    isGroup,
    primaryPhone,
  };
}

// ================================================
// AZURE STORAGE HELPER
// ================================================
async function uploadToAzure(buffer, filename, contentType) {
  try {
    const connectionString = process.env.AZURE_STORAGE_CONNECTION_STRING;
    if (!connectionString) {
      console.error('❌ AZURE_STORAGE_CONNECTION_STRING not set');
      return null;
    }

    const blobServiceClient = BlobServiceClient.fromConnectionString(connectionString);
    const containerClient = blobServiceClient.getContainerClient('share-file');

    const blobName = `sms-uploads/${Date.now()}_${filename}`;
    const blockBlobClient = containerClient.getBlockBlobClient(blobName);

    await blockBlobClient.uploadData(buffer, {
      blobHTTPHeaders: { blobContentType: contentType }
    });

    console.log(`✅ Uploaded to Azure: ${blobName} (${buffer.length} bytes)`);
    return blockBlobClient.url;
  } catch (error) {
    console.error('❌ Azure upload error:', error.message);
    return null;
  }
}

async function downloadAndUploadAttachment(uri, filename, contentType, authToken) {
  try {
    console.log(`   📥 Downloading: ${filename}`);

    const response = await fetch(uri, {
      headers: { 'Authorization': `Bearer ${authToken}` }
    });

    if (response.status === 429) {
      console.error(`   🚫 Rate limited on attachment download`);
      return null;
    }

    if (!response.ok) {
      console.error(`   ❌ Download failed: ${response.status}`);
      return null;
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    console.log(`   📦 Downloaded ${buffer.length} bytes`);

    const azureUrl = await uploadToAzure(buffer, filename, contentType);
    return azureUrl;
  } catch (error) {
    console.error(`   ❌ Download/upload error:`, error.message);
    return null;
  }
}

// ================================================
// REAL-TIME RINGCENTRAL NOTIFICATION ENDPOINT
// ================================================
app.post('/notify/ringcentral', (req, res) => {
  try {
    const { phoneNumber, conversationId, messageId, timestamp, subject, isGroup } = req.body;

    const roomId = conversationId || phoneNumber;
    if (!roomId) {
      console.warn('Missing phoneNumber/conversationId in /notify/ringcentral');
      return res.status(400).json({ error: "Missing identifier" });
    }

    console.log(`📡 Broadcasting to conversation:${roomId} (group: ${isGroup})`);

    const payload = {
      conversationId: roomId,
      phoneNumber,
      messageId,
      timestamp,
      subject: subject || "New message",
      isGroup,
      direction: 'Inbound',
    };

    io.to(`conversation:${roomId}`).emit('newRingCentralMessage', payload);
    io.to('sms-admins').emit('newRingCentralMessage', payload);

    res.json({ success: true });
  } catch (error) {
    console.error('Error in /notify/ringcentral:', error);
    res.status(500).json({ error: "Internal error" });
  }
});

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    lastSync: lastSyncTime,
    nextSync: nextSyncTime
  });
});

// Payment link progress notification endpoint
app.post('/notify/payment-progress', (req, res) => {
  try {
    const { linkId } = req.body;
    console.log(`💳 Payment progress updated for link: ${linkId}`);
    io.to('payment-links-admin').emit('paymentLinkUpdated', { linkId });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Document request: customer chose "upload later" in the payment-link flow →
// text them the link right away (Next.js claims laterTextAt, so this runs once)
app.post('/notify/documents-later', async (req, res) => {
  try {
    const { ObjectId } = require('mongodb');
    const { requestId } = req.body || {};
    if (!documentRequestsCollection || !requestId || !ObjectId.isValid(requestId)) {
      return res.status(400).json({ error: 'requestId required' });
    }
    const doc = await documentRequestsCollection.findOne({ _id: new ObjectId(requestId) });
    if (!doc) return res.status(404).json({ error: 'not found' });
    const es = doc.language === 'es';
    const list = docMissingLines(doc);
    const link = docLink(doc);
    const text = es
      ? `Hola, le escribimos de Texas Premium Insurance Services. Aquí está su enlace para subir los documentos que faltan para su póliza. Por favor súbalos lo antes posible:\n${list}\nSúbalos aquí: ${link}\n¿Preguntas? (469) 729-5185`
      : `Hi from Texas Premium Insurance Services. Here's your link to upload the remaining documents for your policy. Please upload them as soon as possible:\n${list}\nUpload here: ${link}\nQuestions? (469) 729-5185`;
    const sent = await sendPaymentReminderSMS(normalizePhone(doc.customerPhone), null, text);
    console.log(`📄 "Upload later" text ${sent ? 'sent' : 'FAILED'} to ${doc.customerPhone}`);
    res.json({ success: true, sent });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Document request: everything uploaded → "received" text + admin notification
app.post('/notify/documents-received', async (req, res) => {
  try {
    const { ObjectId } = require('mongodb');
    const { requestId } = req.body || {};
    if (!requestId || !ObjectId.isValid(requestId)) {
      return res.status(400).json({ error: 'requestId required' });
    }
    const sent = await sendDocumentsReceivedSMS({ _id: new ObjectId(requestId) });
    processDocumentEmails().catch(e => console.error('❌ Document email sweep:', e.message)); // right away, don't wait 5 min
    res.json({ success: true, sent });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Manual sync trigger endpoint
app.post('/trigger-sync', async (req, res) => {
  try {
    console.log('📱 Sync requested via HTTP (debounced)');
    requestSync(3000);
    res.json({ success: true, queued: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Read status sync endpoint — called when agent opens a conversation
app.post('/sync-read-status', async (req, res) => {
  try {
    if (!conversationsCollection) {
      return res.status(500).json({ error: 'DB not connected' });
    }
    const platform = await getCachedRCPlatform();
    const result = await syncReadStatus(platform);
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
// ================================================
// MONGODB CONNECTION
// ================================================
let db;
let liveChatHistoryCollection;
let deletedChatsCollection;
let mongoClient = null;
let messagesDb;
let conversationsCollection;
let faxesCollection;

async function connectMongoDB() {
  try {
    if (!process.env.MONGODB_URI) {
      throw new Error("Missing MONGODB_URI environment variable");
    }

    console.log('Attempting to connect to MongoDB...');

    mongoClient = new MongoClient(process.env.MONGODB_URI, {
      serverSelectionTimeoutMS: 10000,
      socketTimeoutMS: 30000,
      connectTimeoutMS: 10000,
      maxPoolSize: 10,
    });

    await mongoClient.connect();
    await mongoClient.db().admin().ping();
    console.log('MongoDB ping successful');

    db = mongoClient.db('myFirstDatabase');
    liveChatHistoryCollection = db.collection('live_chat_history');
    deletedChatsCollection = db.collection('deleted_chats_history');

    messagesDb = mongoClient.db('db');
    conversationsCollection = messagesDb.collection('texas_premium_messages');
    scheduleCollection = messagesDb.collection('schedule_message_storage');
    await scheduleCollection.createIndex({ status: 1, scheduledAt: 1 }).catch(() => { });
    console.log('✅ Schedule collection connected');

    faxesCollection = messagesDb.collection('texas_premium_faxes');
    await faxesCollection.createIndex({ id: 1 }, { unique: true }).catch(() => { });
    await faxesCollection.createIndex({ creationTime: -1 }).catch(() => { });
    await faxesCollection.createIndex({ direction: 1, readStatus: 1 }).catch(() => { });
    console.log('✅ Fax collection connected');

    // Create index for faster message lookups
    await conversationsCollection.createIndex({ 'messages.id': 1 }).catch(() => { });
    await conversationsCollection.createIndex({ conversationId: 1 }).catch(() => { });
    await conversationsCollection.createIndex({ phoneNumber: 1 }).catch(() => { });

    const count = await liveChatHistoryCollection.countDocuments();
    console.log(`MongoDB connected successfully. Found ${count} existing chat records.`);

    return true;
  } catch (error) {
    console.error('MongoDB connection error:', error.message);
    console.error('Stack:', error.stack);
    db = null;
    liveChatHistoryCollection = null;
    deletedChatsCollection = null;
    messagesDb = null;
    conversationsCollection = null;
    return false;
  }
}

// ================================================
// PAYMENT LINK AUTO-DISABLE SYSTEM
// Disables all payment links created TODAY at 10 PM CST
// ================================================

let paymentLinksDb;
let paymentLinksCollection;
let lastDisableDate = null; // Track last disable date to prevent duplicate runs

async function connectPaymentLinksDB() {
  try {
    if (!process.env.MONGODB_URI) {
      console.error('❌ MONGODB_URI not found for payment links');
      return false;
    }
    paymentLinksDb = mongoClient.db('db');
    paymentLinksCollection = paymentLinksDb.collection('payment_link_generated');
    console.log('✅ Payment links database connected');
    return true;
  } catch (error) {
    console.error('❌ Payment links DB connection error:', error.message);
    return false;
  }
}

async function disableTodaysPaymentLinks() {
  try {
    if (!paymentLinksCollection) {
      return { success: false, error: 'Database not connected' };
    }

    const now = new Date();
    const cstTime = new Date(now.toLocaleString('en-US', { timeZone: 'America/Chicago' }));

    const startOfToday = new Date(cstTime);
    startOfToday.setHours(0, 0, 0, 0);

    const endOfToday = new Date(cstTime);
    endOfToday.setHours(23, 59, 59, 999);

    console.log(`🔍 Searching for payment links created today (CST)`);
    console.log(`   Today's date range: ${startOfToday.toISOString()} to ${endOfToday.toISOString()}`);

    const query = {
      linkType: 'payment',
      disabled: { $ne: true },
    };

    const linksToDisable = await paymentLinksCollection.find(query).toArray();

    if (linksToDisable.length === 0) {
      console.log('ℹ️  No payment links created today to disable');
      return { success: true, disabled: 0, message: 'No links to disable' };
    }

    const result = await paymentLinksCollection.updateMany(
      query,
      {
        $set: {
          disabled: true,
          disabledAt: new Date().toISOString(),
          disabledReason: 'Auto-disabled at 7 PM CST',
          autoDisabled: true
        }
      }
    );

    console.log(`✅ Disabled ${result.modifiedCount} payment links created today`);

    linksToDisable.forEach(link => {
      console.log(`   📌 Disabled: ${link.generatedLink}`);
    });

    return {
      success: true,
      disabled: result.modifiedCount,
      date: cstTime.toLocaleDateString(),
      time: cstTime.toLocaleTimeString()
    };

  } catch (error) {
    console.error('❌ Error disabling payment links:', error.message);
    return { success: false, error: error.message };
  }
}

function scheduleDailyDisable() {
  // ✅ IMPROVED: Check every 30 seconds (instead of 60) for better accuracy
  setInterval(async () => {
    const now = new Date();
    const cstTime = new Date(now.toLocaleString('en-US', { timeZone: 'America/Chicago' }));

    const hour = cstTime.getHours();
    const minute = cstTime.getMinutes();
    const todayDate = cstTime.toDateString(); // e.g., "Mon Feb 02 2026"

    // Run between 7:00 PM and 7:05 PM (5-minute window)
    // Only run once per day using lastDisableDate flag
    if (hour === 19 && minute >= 0 && minute < 5 && lastDisableDate !== todayDate) {
      console.log('🕖 7 PM CST window detected - Running payment link auto-disable...');
      console.log(`   Current CST time: ${cstTime.toLocaleTimeString()}`);

      const result = await disableTodaysPaymentLinks();

      if (result.success) {
        console.log(`✅ Auto-disable complete: ${result.disabled} links disabled`);
        lastDisableDate = todayDate; // ✅ Mark today as completed
        console.log(`   Next auto-disable: Tomorrow at 10:00 PM CST`);
      } else {
        console.error(`❌ Auto-disable failed: ${result.error}`);
        // Don't set lastDisableDate so it can retry in the next interval
      }
    }

    // ✅ Reset the flag at midnight to allow next day's disable
    if (hour === 0 && minute === 0 && lastDisableDate !== null) {
      console.log('🌙 Midnight detected - Resetting auto-disable flag for new day');
      lastDisableDate = null;
    }
  }, 30000); // ✅ Check every 30 seconds instead of 60

  console.log('⏰ Payment link auto-disable scheduled for 7:00-7:05 PM CST daily');
  console.log('   (Checking every 30 seconds for accuracy)');
}



// ================================================
// PAYMENT REMINDER SYSTEM
// Sends SMS reminders for unpaid, active payment links
// ================================================

function getCSTHour(date) {
  return parseInt(new Date(date).toLocaleString('en-US', {
    timeZone: 'America/Chicago', hour: 'numeric', hour12: false
  }));
}

function getCSTMinute(date) {
  return parseInt(new Date(date).toLocaleString('en-US', {
    timeZone: 'America/Chicago', minute: 'numeric'
  }));
}

function getCSTTimeDecimal(date) {
  const h = getCSTHour(date);
  const m = getCSTMinute(date);
  return h + m / 60;
}

let cachedRCPlatform = null;
let cachedRCPlatformExpiry = 0;
let cachedRCSdk = null;
let rcPlatformPromise = null;

function invalidateRCPlatform() {
  console.warn('♻️ Invalidating cached RingCentral platform — will re-login on next use');
  cachedRCPlatform = null;
  cachedRCSdk = null;
  cachedRCPlatformExpiry = 0;
  rcPlatformPromise = null;
}

async function getCachedRCPlatform() {
  // Reuse the platform, but verify the token is actually still there
  if (cachedRCPlatform && Date.now() < cachedRCPlatformExpiry) {
    try {
      const auth = await cachedRCPlatform.auth().data();
      if (auth && auth.access_token) return cachedRCPlatform;
    } catch (e) {
      // fall through to re-login
    }
    invalidateRCPlatform();
  }

  // Single-flight: don't let 3 callers trigger 3 logins at once
  if (rcPlatformPromise) return rcPlatformPromise;

  rcPlatformPromise = (async () => {
    const platform = await getRingCentralPlatform();
    cachedRCPlatform = platform;
    cachedRCPlatformExpiry = Date.now() + 30 * 60 * 1000; // 30 min, safely inside 60
    return platform;
  })();

  try {
    return await rcPlatformPromise;
  } catch (e) {
    invalidateRCPlatform();
    throw e;
  } finally {
    rcPlatformPromise = null;
  }
}

async function sendPaymentReminderSMS(phone, link, message) {
  try {
    const platform = await getCachedRCPlatform();
    const FormData = require('form-data');
    const formData = new FormData();
    const body = {
      from: { phoneNumber: MY_PHONE_NUMBER },
      to: [{ phoneNumber: phone }],
      text: message,
    };
    const jsonBuffer = Buffer.from(JSON.stringify(body), 'utf8');
    formData.append('json', jsonBuffer, {
      filename: 'request.json',
      contentType: 'application/json',
    });
    await platform.post('/restapi/v1.0/account/~/extension/~/sms', formData);
    console.log(`📱 Reminder sent to ${phone}`);
    return true;
  } catch (err) {
    console.error(`❌ Reminder SMS failed to ${phone}:`, err.message);
    return false;
  }
}

async function processPaymentReminders() {
  if (!paymentLinksCollection) return;

  try {
    const now = new Date();
    const nowDecimal = getCSTTimeDecimal(now); // e.g. 14.5 = 2:30pm

    // Only run between 6am and 7pm CST — no point outside business hours
    if (nowDecimal < 6 || nowDecimal >= 19) return;

    // Find unpaid, active payment links
    const unpaidLinks = await paymentLinksCollection.find({
      linkType: 'payment',
      disabled: { $ne: true },
      // Default ON — links created before this field existed have no
      // remindersEnabled and must keep getting reminders.
      remindersEnabled: { $ne: false },
      generatedLink: { $exists: true, $nin: [null, '', 'placeholder'] },
      $or: [
        { 'completedStages.payment': { $exists: false } },
        { 'completedStages.payment': false },
        { 'completedStages.payment': null },
        { completedStages: { $exists: false } },
      ],
    }).toArray();

    // Group by phone number — one set of reminders per customer
    // If multiple active links exist for same phone, use only the most recent one
    const byPhone = new Map();
    for (const link of unpaidLinks) {
      const phone = link.customerPhone;
      if (!phone) continue;
      const existing = byPhone.get(phone);
      const thisTimestamp = link.createdAtTimestamp || new Date(link.createdAt).getTime();
      const existingTimestamp = existing
        ? (existing.createdAtTimestamp || new Date(existing.createdAt).getTime())
        : 0;
      if (!existing || thisTimestamp > existingTimestamp) {
        byPhone.set(phone, link);
      }
    }

    for (const link of byPhone.values()) {
      const phone = link.customerPhone;

      // If link was re-enabled, base the schedule off re-enable time, not creation time
      const startTime = link.reEnabledAt
        ? new Date(link.reEnabledAt)
        : link.createdAtTimestamp
          ? new Date(link.createdAtTimestamp)
          : new Date(link.createdAt);

      const createdAt = startTime;
      const createdDecimal = getCSTTimeDecimal(startTime);// e.g. 10.0 = 10am
      const sentReminders = link.sentReminders || [];
      const generatedLink = link.generatedLink;

      // Never send a reminder with an unresolved link
      if (!generatedLink || !/^https?:\/\//i.test(generatedLink)) {
        continue;
      }

      const isSpanish = link.language === 'es';

      const MESSAGES = isSpanish ? {
        reminder1: `Hola, le escribimos de Texas Premium Insurance Services. Queriamos avisarle que su enlace de pago sigue disponible por si lo necesita:\n${generatedLink}\n\nSi tiene alguna pregunta, con gusto le ayudamos al (469) 729-5185.\n\nNota: Este es un mensaje automático de recordatorio de pago.`,
        reminder2: `Hola de nuevo, solo queríamos asegurarnos de que haya recibido su enlace de pago. Aquí lo tiene por si le es útil:\n${generatedLink}\n\nCualquier duda, estamos disponibles al (469) 729-5185.\n\nNota: Este es un mensaje automático de recordatorio de pago.`,
        preExpire: `Hola, le recordamos que su enlace de pago estará disponible hasta las 7 PM de hoy. Si gusta completarlo, aquí está:\n${generatedLink}\n\nSi necesita ayuda o tiene preguntas, llámenos al (469) 729-5185.\n\nNota: Este es un mensaje automático de recordatorio de pago.`,
        lastCall: `Hola, su enlace de pago vence esta noche a las 7 PM. Si desea completarlo antes de que expire, aquí lo tiene:\n${generatedLink}\n\nCualquier pregunta, estamos aquí al (469) 729-5185.\n\nNota: Este es un mensaje automático de recordatorio de pago.`,
      } : {
        reminder1: `Hi, this is Texas Premium Insurance Services. We just wanted to let you know your payment link is still available whenever you're ready:\n${generatedLink}\n\nIf you have any questions, feel free to give us a call at (469) 729-5185.\n\nNote: This is an automatic payment reminder message.`,
        reminder2: `Hi again from Texas Premium Insurance Services. Just checking in to make sure you received your payment link — here it is in case you need it:\n${generatedLink}\n\nDon't hesitate to call us at (469) 729-5185 if you need anything.\n\nNote: This is an automatic payment reminder message.`,
        preExpire: `Hi, just a heads up that your payment link will be available until 7 PM today. No rush, but here it is if you'd like to complete it:\n${generatedLink}\n\nIf you have any questions before then, we're happy to help at (469) 729-5185.\n\nNote: This is an automatic payment reminder message.`,
        lastCall: `Hi, your payment link expires tonight at 7 PM. If you'd like to complete it before it expires, here it is:\n${generatedLink}\n\nQuestions? Give us a call at (469) 729-5185.\n\nNote: This is an automatic payment reminder message.`,
      };

      const hoursElapsed = (now - createdAt) / (1000 * 60 * 60);

      // ── Reminder 1: 3 hrs after creation, only if result is before 6pm ──
      if (
        !sentReminders.includes('reminder1') &&
        createdDecimal < 15 && // created before 3pm (so +3hrs lands before 6pm)
        hoursElapsed >= 3 &&
        nowDecimal < 18
      ) {
        const sent = await sendPaymentReminderSMS(phone, generatedLink, MESSAGES.reminder1);
        if (sent) {
          await paymentLinksCollection.updateOne(
            { _id: link._id },
            { $push: { sentReminders: 'reminder1' } }
          );
          console.log(`✅ Reminder 1 sent to ${phone}`);
        }
        continue; // one reminder per cycle per link
      }

      // ── Reminder 2: 6 hrs after creation (or 3 hrs after reminder 1),
      //    only if result is before 6pm and link was created before noon ──
      if (
        !sentReminders.includes('reminder2') &&
        sentReminders.includes('reminder1') &&
        createdDecimal < 12 && // created before noon
        hoursElapsed >= 6 &&
        nowDecimal < 18
      ) {
        const sent = await sendPaymentReminderSMS(phone, generatedLink, MESSAGES.reminder2);
        if (sent) {
          await paymentLinksCollection.updateOne(
            { _id: link._id },
            { $push: { sentReminders: 'reminder2' } }
          );
          console.log(`✅ Reminder 2 sent to ${phone}`);
        }
        continue;
      }

      // ── Pre-expire: 6:30pm CST, for links created before 6:20pm ──
      if (
        !sentReminders.includes('preExpire') &&
        createdDecimal < 18.33 && // created before 6:20pm
        nowDecimal >= 18.5 &&     // now is 6:30pm or later
        nowDecimal < 18.83        // but before 6:50pm
      ) {
        const sent = await sendPaymentReminderSMS(phone, generatedLink, MESSAGES.preExpire);
        if (sent) {
          await paymentLinksCollection.updateOne(
            { _id: link._id },
            { $push: { sentReminders: 'preExpire' } }
          );
          console.log(`✅ Pre-expire reminder sent to ${phone}`);
        }
        continue;
      }

      // ── Last call: 6:50pm CST, for links created between 6:20pm and 6:50pm ──
      if (
        !sentReminders.includes('lastCall') &&
        createdDecimal >= 18.33 && // created at or after 6:20pm
        createdDecimal < 18.83 &&  // but before 6:50pm
        nowDecimal >= 18.83        // now is 6:50pm or later
      ) {
        const sent = await sendPaymentReminderSMS(phone, generatedLink, MESSAGES.lastCall);
        if (sent) {
          await paymentLinksCollection.updateOne(
            { _id: link._id },
            { $push: { sentReminders: 'lastCall' } }
          );
          console.log(`✅ Last call reminder sent to ${phone}`);
        }
        continue;
      }
    }
  } catch (err) {
    console.error('❌ Payment reminder processor error:', err.message);
  }
}

// ================================================
// PAID-BUT-NOT-PROCESSED ESCALATION
// A payment that came in but was never posted to the carrier is the costly
// miss. Nag in the admin after 15 min, text the manager after 45 — once each.
// The clock starts at office open for payments that arrived overnight.
// ================================================
const PROCESS_TRACK_SINCE = process.env.PROCESSING_TRACK_SINCE || '2026-10-27T00:00:00.000Z';
const PROCESS_ALERT_AFTER_MIN = parseInt(process.env.PROCESS_ALERT_AFTER_MIN || '15', 10);
const PROCESS_ESCALATE_AFTER_MIN = parseInt(process.env.PROCESS_ESCALATE_AFTER_MIN || '45', 10);
const PROCESS_ESCALATE_PHONE = process.env.PROCESS_ESCALATE_PHONE || '4697295185';

async function checkUnprocessedPayments() {
  if (!paymentLinksCollection) return;
  try {
    const now = new Date();
    const nowDec = getCSTTimeDecimal(now);
    const weekday = now.toLocaleString('en-US', { timeZone: 'America/Chicago', weekday: 'short' });
    if (weekday === 'Sun' || nowDec < 9 || nowDec >= 19) return; // office hours only

    const links = await paymentLinksCollection.find({
      'completedStages.payment': true,
      processedAt: { $exists: false },
      $or: [
        { 'timestamps.payment': { $gte: PROCESS_TRACK_SINCE } },
        { 'timestamps.payment': { $gte: new Date(PROCESS_TRACK_SINCE) } },
      ],
    }).toArray();

    for (const link of links) {
      const paidAt = new Date(link.timestamps?.payment).getTime();
      if (isNaN(paidAt)) continue;

      const alerts = link.processingAlerts || {};
      // Paid overnight? Count from the first check during office hours.
      let firstSeen = alerts.firstSeenOpenAt ? new Date(alerts.firstSeenOpenAt).getTime() : null;
      if (!firstSeen) {
        firstSeen = now.getTime();
        await paymentLinksCollection.updateOne(
          { _id: link._id },
          { $set: { 'processingAlerts.firstSeenOpenAt': now.toISOString() } },
        );
      }
      const mins = (now.getTime() - Math.max(paidAt, firstSeen)) / 60000;

      const amt = link.amount ? `$${(link.amount / 100).toFixed(2)}` : '';
      const summary = [link.customerPhone, amt, link.description].filter(Boolean).join(' · ');

      if (mins >= PROCESS_ALERT_AFTER_MIN && !alerts.reminded) {
        pushAdminNotification({
          section: 'payment-links',
          title: '💳 Paid — not processed yet',
          body: `${summary} · waiting ${Math.round(mins)} min`.slice(0, 120),
          eventId: `unprocessed-${link._id}`,
        });
        await paymentLinksCollection.updateOne(
          { _id: link._id },
          { $set: { 'processingAlerts.reminded': now.toISOString() } },
        );
        console.log(`💳 Unprocessed payment reminder: ${summary}`);
      }

      // 45 min: on-screen only (admin panel + extension notification) — no SMS cost
      if (mins >= PROCESS_ESCALATE_AFTER_MIN && !alerts.escalated) {
        pushAdminNotification({
          section: 'payment-links',
          title: '🚨 Payment NOT processed — 45+ min',
          body: `${summary} · waiting ${Math.round(mins)} min`.slice(0, 120),
          eventId: `unprocessed-escalated-${link._id}`,
        });
        await paymentLinksCollection.updateOne(
          { _id: link._id },
          { $set: { 'processingAlerts.escalated': now.toISOString() } },
        );
        console.log(`🚨 Unprocessed payment escalated on screen: ${summary}`);
      }
    }
  } catch (err) {
    console.error('❌ Unprocessed payment check error:', err.message);
  }
}

// ================================================
// DOCUMENT REQUEST REMINDERS
// Texts the customer what's still missing: next morning, then days 3, 6
// and 9 (Mon–Sat, 10 AM–7 PM). Stops as soon as every requested item has
// an upload. Also sends the single "received, an agent will review" text.
// ================================================
let documentRequestsCollection;

const DOC_REMINDERS = [
  { key: 'reminder1', day: 1 },
  { key: 'reminder2', day: 3 },
  { key: 'reminder3', day: 6 },
  { key: 'lastCall', day: 9 },
];

function cstDateKey(date) {
  return new Date(date).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
}
function cstDaysBetween(from, to) {
  return Math.round((Date.parse(cstDateKey(to)) - Date.parse(cstDateKey(from))) / 86400000);
}
const docItemUploaded = (item) => (item.slots || []).every(s => (s.files || []).length > 0);

function docLink(req) {
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.texaspremiumins.com';
  return `${appUrl}/${req.language === 'es' ? 'es' : 'en'}/docs/${req.token}`;
}

// Only what's still missing; 5+ items → first 3 and "+N more" to keep it ~2 SMS segments
function docMissingLines(req) {
  const es = req.language === 'es';
  const missing = (req.items || []).filter(i => !docItemUploaded(i)).map(i => (es ? i.labelEs : i.labelEn));
  const shown = missing.length > 4 ? missing.slice(0, 3) : missing;
  const lines = shown.map(l => `• ${l}`);
  if (missing.length > 4) lines.push(es ? `• +${missing.length - 3} más` : `• +${missing.length - 3} more`);
  return lines.join('\n');
}

function buildDocReminder(req, key) {
  const es = req.language === 'es';
  const list = docMissingLines(req);
  const link = docLink(req);
  if (key === 'lastCall') {
    return es
      ? `Hola, le escribimos de Texas Premium Insurance Services. Su enlace para subir documentos vence mañana. Todavía falta:\n${list}\nSúbalos aquí: ${link}\nSi necesita más tiempo, llámenos al (469) 729-5185.\nNota: Este es un mensaje automático de recordatorio.`
      : `Hi from Texas Premium Insurance Services. Your document upload link closes tomorrow. Still needed:\n${list}\nUpload here: ${link}\nIf you need more time, call us at (469) 729-5185.\nNote: This is an automatic reminder message.`;
  }
  return es
    ? `Hola, le escribimos de Texas Premium Insurance Services. Todavía nos faltan algunos documentos para su póliza:\n${list}\nSúbalos aquí: ${link}\n¿Preguntas? (469) 729-5185\nNota: Este es un mensaje automático de recordatorio.`
    : `Hi from Texas Premium Insurance Services. We're still missing a few documents for your policy:\n${list}\nUpload here: ${link}\nQuestions? (469) 729-5185\nNote: This is an automatic reminder message.`;
}

const DOC_RECEIVED_TEXT = {
  en: `Thank you! We've received your documents. An agent will review them and get back to you. – Texas Premium Insurance Services`,
  es: `¡Gracias! Recibimos sus documentos. Un agente los revisará y se comunicará con usted. – Texas Premium Insurance Services`,
};

// Claims the request first, so the upload trigger and the sweep can never both text
async function sendDocumentsReceivedSMS(filter) {
  if (!documentRequestsCollection) return false;
  const h = getCSTTimeDecimal(new Date());
  if (h < 8 || h >= 21) return false; // held until 8 AM; the sweep sends it
  const req = await documentRequestsCollection.findOneAndUpdate(
    { ...filter, allReceivedAt: { $ne: null }, allReceivedSmsAt: null },
    { $set: { allReceivedSmsAt: new Date() } },
    { returnDocument: 'after' },
  );
  if (!req) return false;
  const ok = await sendPaymentReminderSMS(
    normalizePhone(req.customerPhone),
    null,
    DOC_RECEIVED_TEXT[req.language === 'es' ? 'es' : 'en'],
  );
  if (!ok) {
    // Release so the next sweep retries
    await documentRequestsCollection.updateOne({ _id: req._id }, { $set: { allReceivedSmsAt: null } });
    return false;
  }
  console.log(`📄 "Documents received" text sent to ${req.customerPhone}`);
  pushAdminNotification({
    section: 'documents',
    title: '📄 All documents uploaded',
    body: `${req.customerName} uploaded everything requested`,
    eventId: `docs-all-${req._id}`,
  });
  return true;
}

// Office emails for document requests. Railway can't send email, so Vercel does it.
async function sendDocumentEmail(kind, req) {
  if (!process.env.CRON_SECRET) {
    console.warn('⚠️ CRON_SECRET not set — document email skipped');
    return false;
  }
  try {
    const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.texaspremiumins.com';
    const res = await fetch(`${appUrl}/api/documents-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.CRON_SECRET}` },
      body: JSON.stringify({
        kind, // 'received' | 'expired'
        id: String(req._id),
        customerName: req.customerName,
        customerPhone: req.customerPhone,
        language: req.language,
        createdBy: req.createdBy || null,
        createdAt: req.createdAt,
        expiresAt: req.expiresAt,
        link: docLink(req),
        items: (req.items || []).map(i => ({ label: i.labelEn || i.labelEs, uploaded: docItemUploaded(i) })),
      }),
    });
    if (!res.ok) {
      console.error(`❌ Document ${kind} email: HTTP ${res.status}`);
      return false;
    }
    console.log(`📧 Document ${kind} email sent for ${req.customerName}`);
    return true;
  } catch (err) {
    console.error(`❌ Document ${kind} email failed:`, err.message);
    return false;
  }
}

// Each email is claimed before it's sent (so the trigger and the sweep never both send),
// and released if the send fails, so the next sweep retries.
async function processDocumentEmails() {
  if (!documentRequestsCollection) return;
  const now = new Date();
  const recent = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
  const jobs = [
    {
      kind: 'received',
      field: 'allReceivedEmailFor',
      source: '$allReceivedAt',
      filter: { completedAt: null, allReceivedAt: { $gte: recent } },
    },
    {
      kind: 'expired',
      field: 'expiredEmailFor',
      source: '$expiresAt',
      filter: { completedAt: null, allReceivedAt: null, expiresAt: { $lte: now, $gte: recent } },
    },
  ];
  for (const job of jobs) {
    for (let n = 0; n < 20; n++) {
      const req = await documentRequestsCollection.findOneAndUpdate(
        { ...job.filter, $expr: { $ne: [`$${job.field}`, job.source] } },
        [{ $set: { [job.field]: job.source } }],
        { returnDocument: 'after' },
      );
      if (!req) break;
      if (job.kind === 'expired' && (req.items || []).every(docItemUploaded)) continue;
      const ok = await sendDocumentEmail(job.kind, req);
      if (!ok) {
        await documentRequestsCollection.updateOne({ _id: req._id }, { $unset: { [job.field]: '' } });
        break; // Vercel / Gmail is down: try again on the next sweep
      }
    }
  }
}

// Signed-forms email fallback (Vercel sends the email; Railway only knocks every 5 min)
async function runConsentEmailFallback() {
  if (!process.env.CRON_SECRET) return;
  try {
    const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.texaspremiumins.com';
    const res = await fetch(`${appUrl}/api/consent-email-fallback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` },
    });
    if (!res.ok) console.error(`❌ consent-email-fallback: HTTP ${res.status}`);
  } catch (err) {
    console.error('❌ consent-email-fallback failed:', err.message);
  }
}
setInterval(runConsentEmailFallback, 5 * 60 * 1000);

// Paid and signed the consent, but left before the autopay form: one text 10 minutes later
const AUTOPAY_NUDGE = {
  en: (url) => `Hi from Texas Premium Insurance Services! You're almost done. Please finish setting up autopay for your policy here: ${url}\nQuestions? (469) 729-5185\nNote: This is an automatic reminder message.`,
  es: (url) => `¡Hola, le escribimos de Texas Premium Insurance Services! Ya casi termina. Complete la configuración del pago automático de su póliza aquí: ${url}\n¿Preguntas? (469) 729-5185\nNota: Este es un mensaje automático de recordatorio.`,
};

async function processAutopayNudges() {
  if (!paymentLinksCollection) return;
  const h = getCSTTimeDecimal(new Date());
  if (h < 8 || h >= 21) return; // evenings: waits until 8 AM (still within 24 h)
  try {
    const consents = mongoClient.db('db').collection('consent_audit_log');
    const now = Date.now();
    const waiting = await consents
      .find(
        {
          emailHeldForAutopay: true,
          autopayNudgeAt: null,
          createdAt: { $lte: new Date(now - 10 * 60 * 1000), $gte: new Date(now - 24 * 60 * 60 * 1000) },
        },
        { projection: { linkId: 1 } },
      )
      .limit(20)
      .toArray();
    for (const c of waiting) {
      // Claim it first, so it's only ever texted once
      const claim = await consents.updateOne({ _id: c._id, autopayNudgeAt: null }, { $set: { autopayNudgeAt: new Date() } });
      if (!claim.modifiedCount || !/^[a-f0-9]{32}$/i.test(c.linkId || '')) continue;
      const link = await paymentLinksCollection.findOne({ publicLinkId: c.linkId });
      if (!link || link.disabled || link.completedStages?.autopaySetup === true) continue;
      const es = link.language === 'es';
      const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.texaspremiumins.com';
      const url = `${appUrl}/${es ? 'es' : 'en'}/pay/${link.publicLinkId}`;
      const ok = await sendPaymentReminderSMS(normalizePhone(link.customerPhone), null, AUTOPAY_NUDGE[es ? 'es' : 'en'](url));
      if (ok) console.log(`📱 Autopay reminder sent to ${link.customerPhone}`);
      else await consents.updateOne({ _id: c._id }, { $set: { autopayNudgeAt: null } }); // retry next round
      await new Promise((r) => setTimeout(r, 2000)); // pace RingCentral
    }
  } catch (err) {
    console.error('❌ Autopay nudge error:', err.message);
  }
}

async function processDocumentReminders() {
  if (!documentRequestsCollection) return;
  try {
    // "Received" texts held overnight or after a failed send
    const pendingReceived = await documentRequestsCollection
      .find({ allReceivedAt: { $ne: null }, allReceivedSmsAt: null }, { projection: { _id: 1 } })
      .limit(20)
      .toArray();
    for (const r of pendingReceived) await sendDocumentsReceivedSMS({ _id: r._id });

    // Office emails: all uploaded / link expired with items missing (any hour, any day)
    await processDocumentEmails();

    const now = new Date();
    const nowDec = getCSTTimeDecimal(now);
    const weekday = now.toLocaleString('en-US', { timeZone: 'America/Chicago', weekday: 'short' });
    if (weekday === 'Sun' || nowDec < 10 || nowDec >= 19) return; // Mon–Sat, 10 AM–7 PM

    const open = await documentRequestsCollection
      .find({ allReceivedAt: null, completedAt: null, expiresAt: { $gt: now } })
      .toArray();

    for (const req of open) {
      if ((req.items || []).every(docItemUploaded)) continue;
      const days = cstDaysBetween(req.reopenedAt || req.createdAt, now);
      const due = DOC_REMINDERS.filter(r => r.day <= days);
      if (!due.length) continue;
      // If one was missed (e.g. it fell on a Sunday), send the current one, not a backlog
      const latest = due[due.length - 1];
      if ((req.sentReminders || []).includes(latest.key)) continue;

      const ok = await sendPaymentReminderSMS(
        normalizePhone(req.customerPhone),
        null,
        buildDocReminder(req, latest.key),
      );
      if (ok) {
        await documentRequestsCollection.updateOne(
          { _id: req._id },
          { $addToSet: { sentReminders: latest.key } },
        );
        console.log(`📄 Document ${latest.key} sent to ${req.customerPhone}`);
      }
      await new Promise(r => setTimeout(r, 2000)); // pace RingCentral
    }
  } catch (err) {
    console.error('❌ Document reminder error:', err.message);
  }
}

// ================================================
// DAILY AUTOPAY SECURITY CODE SYSTEM
// Generates new 4-digit code daily at 7 AM CST
// ================================================

let securityCodeCollection;
let loginDataCollection;
let lastCodeDate = null;

async function connectSecurityCodeDB() {
  try {
    securityCodeCollection = mongoClient.db('db').collection('texas_autopay_security');
    loginDataCollection = mongoClient.db('db').collection('data_login');
    documentRequestsCollection = mongoClient.db('db').collection('document_requests');
    console.log('✅ Security code database connected');
    return true;
  } catch (error) {
    console.error('❌ Security code DB connection error:', error.message);
    return false;
  }
}

// Pulls every phone_N off the admin_code_daily doc. Stored as phone_1,
// phone_2, … rather than an array, so walk the keys and sort numerically —
// phone_10 must not land between phone_1 and phone_2.
async function getSecurityCodeRecipients() {
  const FALLBACK = ['9727486404'];
  if (!loginDataCollection) return FALLBACK;

  try {
    const doc = await loginDataCollection.findOne({
      admin_code_daily: 'send_text',
    });
    if (!doc) {
      console.warn('⚠️ No admin_code_daily doc found — using fallback number');
      return FALLBACK;
    }

    const numbers = Object.keys(doc)
      .filter(k => /^phone_\d+$/.test(k))
      .sort((a, b) => parseInt(a.slice(6), 10) - parseInt(b.slice(6), 10))
      .map(k => String(doc[k] || '').replace(/\D/g, ''))
      .filter(n => n.length === 10 || (n.length === 11 && n.startsWith('1')))
      .map(n => (n.length === 11 ? n.slice(1) : n));

    const unique = Array.from(new Set(numbers));

    if (unique.length === 0) {
      console.warn('⚠️ admin_code_daily has no valid phone_N values — using fallback');
      return FALLBACK;
    }
    return unique;
  } catch (err) {
    console.error('❌ Failed to load code recipients:', err.message);
    return FALLBACK;
  }
}

// Same doc as the phones: email_1, email_2, … sorted numerically.
async function getSecurityCodeEmailRecipients() {
  if (!loginDataCollection) return [];
  try {
    const doc = await loginDataCollection.findOne({ admin_code_daily: 'send_text' });
    if (!doc) return [];

    const emails = Object.keys(doc)
      .filter(k => /^email_\d+$/.test(k))
      .sort((a, b) => parseInt(a.slice(6), 10) - parseInt(b.slice(6), 10))
      .map(k => String(doc[k] || '').trim().toLowerCase())
      .filter(e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));

    return Array.from(new Set(emails));
  } catch (err) {
    console.error('❌ Failed to load code email recipients:', err.message);
    return [];
  }
}

// Railway blocks outbound SMTP, so Vercel does the actual Gmail send.
async function sendSecurityCodeEmails(code, emails) {
  if (emails.length === 0) return { sent: 0, failed: [] };

  if (!process.env.CRON_SECRET) {
    console.warn('⚠️ CRON_SECRET not set — cannot call email route');
    return { sent: 0, failed: emails };
  }

  try {
    const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.texaspremiumins.com';
    const res = await fetch(`${appUrl}/api/security-code-email`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.CRON_SECRET}`,
      },
      body: JSON.stringify({ code, emails }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { sent: 0, failed: emails.map(e => `${e} (HTTP ${res.status}: ${data.error || ''})`) };
    }
    return { sent: data.sent || 0, failed: data.failed || [] };
  } catch (err) {
    // Email is a second channel. It must never block the SMS path.
    return { sent: 0, failed: emails.map(e => `${e} (${err.message})`) };
  }
}

async function generateDailySecurityCode() {
  try {
    if (!securityCodeCollection) return;

    // Generate random 4-digit code (1000-9999)
    const code = Math.floor(1000 + Math.random() * 9000).toString();
    const now = new Date();
    const cstTime = new Date(now.toLocaleString('en-US', { timeZone: 'America/Chicago' }));
    const todayDate = cstTime.toDateString();

    // Save to MongoDB (upsert so there's always only one active code)
    await securityCodeCollection.updateOne(
      { type: 'daily_code' },
      {
        $set: {
          code: code,
          generatedAt: now.toISOString(),
          generatedDate: todayDate,
          expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString(),
        }
      },
      { upsert: true }
    );

    // console.log(`🔐 New daily security code generated for ${todayDate}`);

    // Send SMS to every admin listed in data_login.admin_code_daily
    const recipients = await getSecurityCodeRecipients();
    const message = encodeURIComponent(`Your admin security code for today is: ${code}`);

    let sent = 0;
    const failed = [];

    for (const phone of recipients) {
      try {
        const res = await fetch(
          `https://astraldbapi.herokuapp.com/message_send/?message=${message}&To=${phone}`,
        );
        if (res.ok) {
          sent++;
        } else {
          failed.push(`${phone} (HTTP ${res.status})`);
        }
      } catch (e) {
        // One bad number must not stop the rest — an admin who doesn't get
        // the code can't log in at all.
        failed.push(`${phone} (${e.message})`);
      }
      // Pace it so 15 numbers don't hit the SMS gateway all at once.
      if (recipients.length > 1) {
        await new Promise(r => setTimeout(r, 500));
      }
    }

    console.log(`📱 Security code sent to ${sent}/${recipients.length} admin(s)`);
    if (failed.length > 0) {
      console.error(`   ❌ Failed: ${failed.join(', ')}`);
    }

    const emailRecipients = await getSecurityCodeEmailRecipients();
    if (emailRecipients.length > 0) {
      const emailResult = await sendSecurityCodeEmails(code, emailRecipients);
      console.log(`📧 Security code emailed to ${emailResult.sent}/${emailRecipients.length} admin(s)`);
      if (emailResult.failed.length > 0) {
        console.error(`   ❌ Email failed: ${emailResult.failed.join(', ')}`);
      }
    }

    return code;
  } catch (error) {
    console.error('❌ Error generating security code:', error.message);
  }
}

function scheduleDailySecurityCode() {
  setInterval(async () => {
    const now = new Date();
    const cstTime = new Date(now.toLocaleString('en-US', { timeZone: 'America/Chicago' }));
    const hour = cstTime.getHours();
    const minute = cstTime.getMinutes();
    const todayDate = cstTime.toDateString();

    // Run at 7:00-7:05 AM CST, once per day
    if (hour === 7 && minute >= 0 && minute < 5 && lastCodeDate !== todayDate) {
      console.log('🔐 7 AM CST - Generating new security code...');
      await generateDailySecurityCode();
      lastCodeDate = todayDate;
    }

    // Reset at midnight
    if (hour === 0 && minute === 0 && lastCodeDate !== null) {
      lastCodeDate = null;
    }
  }, 30000); // Check every 30 seconds

  console.log('⏰ Daily security code scheduled for 7:00 AM CST');
}



// ================================================
// RINGCENTRAL WEBSOCKET SUBSCRIPTION
// Instant push instead of 60s polling
// ================================================
async function startRingCentralWebSocket() {
  try {
    const { Subscriptions } = require('@ringcentral/subscriptions');

    // Reuse the ONE shared RC session — a second JWT login revokes the first
    // session's refresh token ("Refresh token is missing")
    await getCachedRCPlatform();
    if (!cachedRCSdk) throw new Error('RC SDK not initialized');
    console.log('✅ RC WebSocket: Reusing shared RC session');

    const subscriptions = new Subscriptions({ sdk: cachedRCSdk });
    const subscription = subscriptions.createSubscription();

    subscription.on(subscription.events.notification, async (evt) => {
      console.log('⚡ RC WebSocket: Instant message notification received');
      console.log('⚡ Event data:', JSON.stringify(evt?.body || evt, null, 2));

      // Immediately broadcast to all open conversations so UI refreshes NOW
      // The full sync will save it to MongoDB
      try {
        const body = evt?.body || {};
        const from = body.from?.phoneNumber;
        const to = (body.to || []).map(t => t.phoneNumber).filter(Boolean);
        const subject = body.subject || '';
        const messageId = body.id?.toString();

        if (from) {
          // Build conversationId the same way getConversationInfo does
          const myPhone = normalizePhone(MY_PHONE_NUMBER);
          const fromNorm = normalizePhone(from);
          const toNorm = to.map(p => normalizePhone(p)).filter(p => p !== myPhone);
          
          const participants = body.direction === 'Inbound'
            ? [fromNorm, ...toNorm].filter(Boolean).sort()
            : toNorm.sort();
          
          const conversationId = participants.join(',');

          if (conversationId) {
            console.log(`⚡ Instant broadcast to conversation:${conversationId}`);
            const instantPayload = {
              conversationId,
              phoneNumber: body.direction === 'Inbound' ? fromNorm : participants[0],
              messageId,
              timestamp: body.creationTime || new Date().toISOString(),
              subject,
              direction: body.direction,
              isGroup: participants.length > 1,
              hasAttachments: (body.attachments || []).some(
                a => a.contentType && !a.contentType.startsWith('text/')
              ),
            };
            io.to(`conversation:${conversationId}`).emit('newRingCentralMessage', instantPayload);
            if (body.direction === 'Inbound') {
              io.to('sms-admins').emit('newRingCentralMessage', instantPayload);
              // This is the path virtually every inbound SMS actually takes —
              // the poll skips it later as a duplicate and never reaches its
              // own emit. eventId dedupes if both somehow fire.
              pushAdminNotification({
                section: 'messages',
                title: `SMS from ${fromNorm}`,
                body: (subject || '').slice(0, 60),
                eventId: `sms-${messageId}`,
              });
              requestClaimCheck();
            }
          }
        }
      } catch (broadcastErr) {
        console.error('⚡ Broadcast error:', broadcastErr.message);
      }

      // Save straight from the payload. Only fall back to a debounced sync
      // when we actually need the API (media attachments).
      try {
        const saved = await saveMessageFromNotification(evt?.body || {});
        if (saved) {
          // The instant broadcast fires BEFORE this write lands, so a client
          // that refetches on it races the save. This second event means
          // "it's in Mongo now — safe to refetch the list."
          const { conversationId: savedConvId } = getConversationInfo(evt?.body || {});
          if (savedConvId) {
            io.to('sms-admins').emit('conversationSaved', { conversationId: savedConvId });
            io.to(`conversation:${savedConvId}`).emit('conversationSaved', { conversationId: savedConvId });
          }
        } else {
          // Media attachments need the API — shorten the debounce so the row
          // isn't a minute behind the sound.
          requestSync(1500);
        }
      } catch (saveErr) {
        console.error('⚡ Direct save failed, falling back to sync:', saveErr.message);
        requestSync(1500);
      }
    });

    subscription.on(subscription.events.renewError, async () => {
      console.error('❌ RC WebSocket: Subscription renewal failed, reconnecting...');
      setTimeout(startRingCentralWebSocket, 60000); // wait 60s before retry
    });

    subscription.on(subscription.events.removeSuccess, () => {
      console.log('RC WebSocket: Subscription removed, reconnecting...');
      setTimeout(startRingCentralWebSocket, 60000); // wait 60s before retry
    });

    await subscription
      .setEventFilters([
        '/restapi/v1.0/account/~/extension/~/message-store/instant?type=SMS'
      ])
      .register();

    console.log('✅ RC WebSocket: Subscribed to instant SMS notifications');
  } catch (err) {
    console.error('❌ RC WebSocket setup failed:', err.message);
    setTimeout(startRingCentralWebSocket, 120000); // wait 2 min before retry
  }
}

// ================================================
// RINGCENTRAL SYNC FUNCTION (WITH FIXED DUPLICATE PREVENTION)
// ================================================
let lastSyncTime = null;
let nextSyncTime = null;
let rateLimitedUntil = null;
let consecutiveErrors = 0;
let isSyncing = false;
let pendingSyncQueued = false;
let lastMissedCallSync = null;
let lastReadStatusSync = null;
let syncDebounceTimer = null;

// Coalesce sync requests — many triggers in a burst collapse into one call
function requestSync(delayMs = 8000) {
  if (syncDebounceTimer) return;
  syncDebounceTimer = setTimeout(() => {
    syncDebounceTimer = null;
    syncRingCentralMessages();
  }, delayMs);
}

// The WebSocket payload already has the whole message. Save it straight to
// Mongo — zero RingCentral API calls. Returns false only when we genuinely
// need a sync (media attachments must be downloaded and pushed to Azure).
async function saveMessageFromNotification(body) {
  if (!conversationsCollection) return false;

  const messageId = body.id?.toString();
  if (!messageId) return false;

  const hasMedia = (body.attachments || []).some(
    a => a.contentType && !a.contentType.startsWith('text/')
  );
  if (hasMedia) return false;

  const { conversationId, participants, isGroup, primaryPhone } = getConversationInfo(body);
  if (!conversationId) return false;

  const exists = await conversationsCollection.findOne({ 'messages.id': messageId });
  if (exists) return true;

  const readStatus = body.readStatus || (body.direction === 'Inbound' ? 'Unread' : 'Read');

  const messageObj = {
    id: messageId,
    direction: body.direction,
    type: body.type || 'SMS',
    subject: body.subject || '',
    creationTime: body.creationTime,
    lastModifiedTime: body.lastModifiedTime || body.creationTime,
    readStatus,
    messageStatus: body.messageStatus,
    from: body.from,
    to: body.to,
    attachments: [],
  };

  const updateOperation = {
    $push: { messages: { $each: [messageObj], $sort: { creationTime: 1 } } },
    $set: {
      conversationId,
      participants,
      isGroup,
      phoneNumber: primaryPhone,
      lastMessageTime: body.creationTime,
      lastMessageId: messageId,
    },
  };

  if (body.direction === 'Inbound' && readStatus === 'Unread') {
    updateOperation.$inc = { unreadCount: 1 };
  }

  await conversationsCollection.updateOne(
    { conversationId },
    updateOperation,
    { upsert: true }
  );

  console.log(`⚡ Saved from WS payload (0 API calls): ${conversationId} - "${(body.subject || '').substring(0, 30)}"`);
  return true;
}

async function getRingCentralPlatform() {
  const SDK = require('@ringcentral/sdk').SDK;

  const rcsdk = new SDK({
    server: process.env.RINGCENTRAL_SERVER || RINGCENTRAL_SERVER,
    clientId: process.env.RINGCENTRAL_CLIENT_ID,
    clientSecret: process.env.RINGCENTRAL_CLIENT_SECRET,
  });

  const platform = rcsdk.platform();
  await platform.login({ jwt: process.env.RINGCENTRAL_JWT });
  cachedRCSdk = rcsdk;
  return platform;
}

async function syncRingCentralMessages() {
  // ✅ NEW: Emergency disable switch via environment variable
  if (process.env.SYNC_DISABLED === 'true') {
    console.log('⚠️ Sync disabled via SYNC_DISABLED environment variable');
    return { success: false, error: 'Sync disabled' };
  }

  if (isSyncing) {
    console.log('⏳ Sync already in progress, queuing follow-up...');
    pendingSyncQueued = true;
    return { success: false, error: 'Sync in progress, queued' };
  }

  isSyncing = true;
  const startTime = Date.now();

  if (rateLimitedUntil && Date.now() < rateLimitedUntil) {
    const waitSeconds = Math.ceil((rateLimitedUntil - Date.now()) / 1000);
    console.log(`⏳ Rate limited, waiting ${waitSeconds}s...`);
    isSyncing = false;
    return { success: false, error: 'Rate limited', waitSeconds };
  }

  if (!conversationsCollection) {
    isSyncing = false;
    return { success: false, error: 'Database not connected' };
  }

  const requiredVars = ['RINGCENTRAL_CLIENT_ID', 'RINGCENTRAL_CLIENT_SECRET', 'RINGCENTRAL_JWT'];
  const missingVars = requiredVars.filter(v => !process.env[v]);

  if (missingVars.length > 0) {
    console.error(`❌ Missing RingCentral env vars: ${missingVars.join(', ')}`);
    isSyncing = false;
    return { success: false, error: `Missing env vars: ${missingVars.join(', ')}` };
  }

  try {
    let platform = await getCachedRCPlatform();
    let authData = await platform.auth().data();
    let authToken = authData?.access_token;

    if (!authToken) {
      console.warn('⚠️ Cached platform has no token — forcing fresh login');
      invalidateRCPlatform();
      platform = await getCachedRCPlatform();
      authData = await platform.auth().data();
      authToken = authData?.access_token;
    }

    if (!authToken) {
      console.error('❌ No auth token available even after re-login');
      isSyncing = false;
      return { success: false, error: 'No auth token' };
    }

    const dateFrom = new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString();

    const response = await platform.get('/restapi/v1.0/account/~/extension/~/message-store', {
      messageType: 'SMS',
      dateFrom: dateFrom,
      perPage: 100,
    });

    const data = await response.json();
    const messages = data.records || [];

    let synced = 0;
    let skipped = 0;
    let attachmentsDownloaded = 0;
    let groupMessages = 0;
    let individualMessages = 0;
    let duplicatesPrevented = 0; // ✅ NEW: Track prevented duplicates
    let readStatusUpdated = 0; // ✅ NEW: Track read status updates

    for (const msg of messages) {
      const messageId = msg.id.toString();

      const convInfo = getConversationInfo(msg);
      const { conversationId, participants, isGroup, primaryPhone } = convInfo;

      if (!conversationId) {
        skipped++;
        continue;
      }

      // ════════════════════════════════════════════════════════════════
      // ✅ FIXED: Check if message exists in ANY conversation (by message ID)
      // This prevents duplicates AND handles moving messages to correct conversation
      // ════════════════════════════════════════════════════════════════
      const existingMsg = await conversationsCollection.findOne(
        { 'messages.id': messageId },
        { projection: { _id: 1, conversationId: 1, phoneNumber: 1, 'messages.$': 1 } }
      );

      if (existingMsg) {
        // Message already exists somewhere
        const existingMsgData = existingMsg.messages?.[0];
        const hasAzureUrls = existingMsgData?.attachments?.some(a => a.azureUrl);
        // Every inbound SMS carries a text/plain part holding its own body, so
        // this used to be true for every text and each saved message was
        // re-fetched from RingCentral on every sync. Only real media counts.
        const rcHasAttachments = (msg.attachments || []).some(
          a => a.contentType && (!a.contentType.startsWith('text/') || /vcard/i.test(a.contentType)),
        );

        // ✅ NEW: Check if read status changed
        const needsReadStatusUpdate = existingMsgData &&
          existingMsgData.readStatus !== msg.readStatus &&
          msg.direction === 'Inbound';

        if (needsReadStatusUpdate) {
          console.log(`   🔄 Updating read status for ${messageId}: ${existingMsgData.readStatus} → ${msg.readStatus}`);
          await conversationsCollection.updateOne(
            { 'messages.id': messageId },
            { $set: { 'messages.$.readStatus': msg.readStatus } }
          );
          readStatusUpdated++;
        }

        // Check if it's in the WRONG conversation (needs moving to group)
        const existingConvId = existingMsg.conversationId || existingMsg.phoneNumber;

        if (isGroup && existingConvId !== conversationId) {
          console.log(`   🔄 Moving message ${messageId} from ${existingConvId} to group ${conversationId}`);
          // Remove from wrong conversation
          await conversationsCollection.updateOne(
            { _id: existingMsg._id },
            { $pull: { messages: { id: messageId } } }
          );
          // Will be added to correct conversation below
        } else if (hasAzureUrls || !rcHasAttachments) {
          // Message exists in correct place with attachments handled
          duplicatesPrevented++; // ✅ Track that we prevented a duplicate
          skipped++;
          continue;
        }
        // Fall through to fix attachments or add to correct conversation
      }

      // For inbound messages, fetch full message details
      let fullMessage = msg;

      if (msg.direction === 'Inbound') {
        try {
          const fullMsgResponse = await fetch(
            `${RINGCENTRAL_SERVER}/restapi/v1.0/account/~/extension/~/message-store/${messageId}`,
            { headers: { 'Authorization': `Bearer ${authToken}` } }
          );

          if (fullMsgResponse.status === 429) {
            console.log('🚫 Rate limited on message fetch!');
            rateLimitedUntil = Date.now() + 60000;
            break;
          }

          if (fullMsgResponse.ok) {
            fullMessage = await fullMsgResponse.json();
          }
        } catch (e) {
          console.log(`⚠️ Could not fetch full message ${messageId}`);
        }
      }

      // Process attachments
      const processedAttachments = [];
      let extractedText = fullMessage.subject || '';

      if (msg.direction === 'Inbound') {
        console.log(
          `🔍 ${messageId} attachments:`,
          JSON.stringify(
            (fullMessage.attachments || []).map(a => ({
              id: a.id,
              contentType: a.contentType,
              hasUri: !!a.uri,
              filename: a.filename,
            })),
          ),
        );
      }

      if (fullMessage.attachments && fullMessage.attachments.length > 0) {
        for (const att of fullMessage.attachments) {
          if (!att.contentType) continue;

          // Extract text from text/plain attachments — INBOUND ONLY
          // Only use attachment text if subject is empty (RC sends both, don't double up)
          // A vCard is text/x-vcard but is NOT the message body — let it fall
          // through to the attachment handling below.
          const isVCardPart =
            /vcard/i.test(att.contentType) ||
            /\.vcf$|\.vcard$/i.test(att.filename || '');

          if (att.contentType.startsWith('text/') && !isVCardPart && att.uri) {
            if (msg.direction === 'Inbound' && !extractedText.trim()) {
              try {
                const textResponse = await fetch(att.uri, {
                  headers: { 'Authorization': `Bearer ${authToken}` }
                });
                if (textResponse.ok) {
                  const textContent = await textResponse.text();
                  if (textContent.trim()) {
                    extractedText = textContent.trim();
                  }
                }
              } catch (e) {
                console.log(`⚠️ Could not fetch text attachment: ${e.message}`);
              }
            }
            continue;
          }

          // vCards are text/*, so they fell through the text branch above and
          // then failed this media check — the attachment was dropped entirely
          // and the message rendered as an empty bubble.
          const isVCard =
            /vcard/i.test(att.contentType) ||
            /\.vcf$|\.vcard$/i.test(att.filename || '');

          const isMedia = att.contentType.startsWith('image/') ||
            att.contentType.startsWith('audio/') ||
            att.contentType.startsWith('video/') ||
            att.contentType === 'application/pdf';

          if ((!isMedia && !isVCard) || !att.uri) continue;

          try {
            const extension = isVCard
              ? 'vcf'
              : att.contentType.split('/')[1] || 'bin';
            const filename = `${messageId}_${att.id}.${extension}`;

            const azureUrl = await downloadAndUploadAttachment(
              att.uri,
              filename,
              att.contentType,
              authToken
            );

            if (azureUrl) {
              processedAttachments.push({
                id: att.id?.toString(),
                uri: att.uri,
                type: att.type,
                contentType: att.contentType,
                azureUrl: azureUrl,
                filename: filename,
              });
              attachmentsDownloaded++;
            }
          } catch (e) {
            console.error(`   ❌ Attachment error:`, e.message);
          }
        }
      }

      // Build message object
      const messageObj = {
        id: messageId,
        direction: fullMessage.direction,
        type: processedAttachments.length > 0 ? 'MMS' : (fullMessage.type || 'SMS'),
        subject: extractedText,
        creationTime: fullMessage.creationTime,
        lastModifiedTime: fullMessage.lastModifiedTime,
        readStatus: fullMessage.readStatus || (fullMessage.direction === 'Inbound' ? 'Unread' : 'Read'), // ✅ Use RingCentral's status
        messageStatus: fullMessage.messageStatus,
        from: fullMessage.from,
        to: fullMessage.to,
        attachments: processedAttachments,
      };

      // ════════════════════════════════════════════════════════════════
      // ✅ CRITICAL FIX: Double-check message doesn't exist before inserting
      // This prevents race conditions where message was added during processing
      // ════════════════════════════════════════════════════════════════
      const alreadyExists = await conversationsCollection.findOne({
        conversationId: conversationId,
        'messages.id': messageId
      });

      if (alreadyExists) {
        // We only get here after the first check decided this message needed
        // fixing (no azureUrls but RC has attachments). Skipping now throws
        // away the upload we just did — patch the stored message instead.
        if (processedAttachments.length > 0) {
          await conversationsCollection.updateOne(
            { conversationId, 'messages.id': messageId },
            {
              $set: {
                'messages.$.attachments': processedAttachments,
                'messages.$.type': 'MMS',
                ...(extractedText ? { 'messages.$.subject': extractedText } : {}),
              },
            },
          );
          console.log(
            `🔧 Backfilled ${processedAttachments.length} attachment(s) onto existing message ${messageId}`,
          );
          io.to(`conversation:${conversationId}`).emit('conversationSaved', { conversationId });
          io.to('sms-admins').emit('conversationSaved', { conversationId });
          attachmentsDownloaded += processedAttachments.length;
        } else {
          console.log(`   ⚠️ Message ${messageId} already exists in ${conversationId} - duplicate prevented!`);
          duplicatesPrevented++;
        }
        skipped++;
        continue;
      }

      // Safe to insert - message doesn't exist in this conversation
      const updateOperation = {
        $push: {
          messages: {
            $each: [messageObj],
            $sort: { creationTime: 1 },
          },
        },
        $set: {
          conversationId: conversationId,
          participants: participants,
          isGroup: isGroup,
          phoneNumber: primaryPhone,
          lastMessageTime: fullMessage.creationTime,
          lastMessageId: messageId,
        },
      };

      // ✅ FIXED: Only increment unread if message is actually unread
      if (fullMessage.direction === 'Inbound' && fullMessage.readStatus === 'Unread') {
        updateOperation.$inc = { unreadCount: 1 };
      }

      await conversationsCollection.updateOne(
        { conversationId: conversationId },
        updateOperation,
        { upsert: true }
      );

      synced++;
      if (isGroup) {
        groupMessages++;
        console.log(`📨 GROUP: ${conversationId} - "${fullMessage.subject?.substring(0, 30) || 'No text'}"`);
      } else {
        individualMessages++;
        console.log(`📨 INDIVIDUAL: ${conversationId} - "${fullMessage.subject?.substring(0, 30) || 'No text'}"`);
      }

      // Broadcast new message
      const syncBroadcastPayload = {
        conversationId: conversationId,
        phoneNumber: primaryPhone,
        messageId: messageId,
        timestamp: fullMessage.creationTime,
        subject: fullMessage.subject || '',
        direction: fullMessage.direction,
        hasAttachments: processedAttachments.length > 0,
        isGroup: isGroup,
      };
      io.to(`conversation:${conversationId}`).emit('newRingCentralMessage', syncBroadcastPayload);
      if (fullMessage.direction === 'Inbound') {
        io.to('sms-admins').emit('newRingCentralMessage', syncBroadcastPayload);
        pushAdminNotification({
          section: 'messages',
          title: `SMS from ${primaryPhone}`,
          body: (fullMessage.subject || '').slice(0, 60),
          eventId: `sms-${messageId}`,
        });
        requestClaimCheck();
      }
    }

    // ════════════════════════════════════════════════════════════════
    // OPTIMIZED: Two-way read status sync with timeout
    // ════════════════════════════════════════════════════════════════
    let readStatusSynced = 0;
    let unreadStatusSynced = 0;

    const readSyncDue = !lastReadStatusSync || Date.now() - lastReadStatusSync > 5 * 60 * 1000;

    if (readSyncDue && !(rateLimitedUntil && Date.now() < rateLimitedUntil)) {
      lastReadStatusSync = Date.now();
      try {
        // Set a timeout for read status sync (15 seconds max)
        const readSyncPromise = syncReadStatus(platform);
        const timeoutPromise = new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Read sync timeout')), 15000)
        );

        const readSyncResult = await Promise.race([readSyncPromise, timeoutPromise]);
        readStatusSynced = readSyncResult.readSynced || 0;
        unreadStatusSynced = readSyncResult.unreadSynced || 0;
      } catch (readSyncError) {
        console.error('❌ Read status sync error:', readSyncError.message);
        if (/refresh token|access token|401|unauthor|invalid_grant/i.test(readSyncError.message || '')) {
          invalidateRCPlatform();
        }
      }
    }

    const duration = Date.now() - startTime;
    lastSyncTime = new Date().toISOString();
    // Only sync missed calls every 10 minutes, not every sync cycle
    // Calls now run on their own cadence (see startServer) so they aren't
    // gated behind the message sync's 10-minute window.
    consecutiveErrors = 0;
    rateLimitedUntil = null;

    const shouldLog = synced > 0 || attachmentsDownloaded > 0 ||
      readStatusSynced > 0 || unreadStatusSynced > 0 ||
      duplicatesPrevented > 0 || readStatusUpdated > 0 ||
      duration > 5000;

    if (shouldLog) {
      console.log(`✅ Sync completed in ${duration}ms:`);
      console.log(`   - New messages: ${synced} (${groupMessages} group, ${individualMessages} individual)`);
      console.log(`   - Skipped: ${skipped}`);
      console.log(`   - Duplicates prevented: ${duplicatesPrevented}`); // ✅ NEW
      console.log(`   - Read status updated: ${readStatusUpdated}`); // ✅ NEW
      console.log(`   - Attachments: ${attachmentsDownloaded}`);
      console.log(`   - Read synced: ${readStatusSynced}, Unread synced: ${unreadStatusSynced}`);
    }

    isSyncing = false;

    // Run queued sync if one came in while we were syncing
    if (pendingSyncQueued) {
      pendingSyncQueued = false;
      console.log('🔄 Running queued sync...');
      setTimeout(() => syncRingCentralMessages(), 1000);
    }

    return {
      success: true,
      synced,
      groupMessages,
      individualMessages,
      skipped,
      duplicatesPrevented, // ✅ NEW
      readStatusUpdated, // ✅ NEW
      attachmentsDownloaded,
      readStatusSynced,
      unreadStatusSynced,
      durationMs: duration
    };

  } catch (error) {
    console.error(`❌ Sync error:`, error.message);
    isSyncing = false;

    if (/429|rate limit|rate exceeded|too many requests/i.test(error.message || '')) {
      consecutiveErrors++;
      const backoffSeconds = Math.min(60 * Math.pow(2, consecutiveErrors - 1), 300);
      rateLimitedUntil = Date.now() + (backoffSeconds * 1000);
      console.log(`🚫 Rate limited! Backing off for ${backoffSeconds}s`);
      return { success: false, error: 'Rate limited', backoffSeconds };
    }

    if (pendingSyncQueued) {
      pendingSyncQueued = false;
      setTimeout(() => syncRingCentralMessages(), 2000);
    }

    return { success: false, error: error.message };
  }
}

// ================================================
// MISSED CALLS SYNC
// ================================================
const ANSWERED_RESULTS = new Set(['Accepted', 'Call connected', 'Received']);
// Compared case-insensitively below — RC is inconsistent about
// "Voicemail" vs "VoiceMail" across account configurations.
const MISSED_RESULTS = new Set([
  'missed', 'voicemail', 'no answer', 'hang up',
  'rejected', 'busy', 'abandoned', 'declined', 'blocked',
  'stopped', 'call failed', 'unknown',
]);


// Pulls a call recording to Azure so the browser can play it without an RC
// token. Returns null when the call wasn't recorded or RC hasn't finished
// processing the audio yet — both are normal, not errors.
// RC puts `recording` on the top-level record for calls the extension
// placed, but for inbound calls it hangs off whichever leg actually
// answered. Checking only the top level silently drops every inbound
// recording.
function findRecordingObject(call) {
  if (call.recording?.contentUri) return call.recording;
  for (const leg of call.legs || []) {
    if (leg.recording?.contentUri) return leg.recording;
  }
  return null;
}

// Transfers produce one recording per segment (101's part, 104's part), on
// different legs or sibling records of the same session. Collect them all.
function findAllRecordings(call) {
  const seen = new Map();
  const add = r => {
    if (r?.contentUri) seen.set(String(r.id || r.contentUri), r);
  };
  for (const c of call._siblings || [call]) {
    add(c.recording);
    for (const leg of c.legs || []) add(leg.recording);
  }
  return Array.from(seen.values());
}

async function fetchCallRecordings(call, callId, authToken, skipIds = new Set()) {
  const recordings = [];
  let failed = false;
  if (!authToken) return { recordings, failed: true };

  for (const r of findAllRecordings(call)) {
    const rid = String(r.id || '');
    if (rid && skipIds.has(rid)) continue;

    const azureUrl = await downloadAndUploadAttachment(
      r.contentUri,
      `call_${callId}_${rid || recordings.length}.mp3`,
      'audio/mpeg',
      authToken,
    );
    if (!azureUrl) {
      failed = true;
      console.error(`🚨 RECORDING COPY FAILED for call ${callId} (rec ${rid}) — RC still has it at ${r.contentUri}`);
      continue;
    }
    recordings.push({
      id: rid || undefined,
      uri: r.contentUri,
      type: 'CallRecording',
      contentType: 'audio/mpeg',
      azureUrl,
      filename: `call-recording-${callId}-${rid || recordings.length + 1}.mp3`,
    });
  }
  if (recordings.length) console.log(`[rec] call ${callId}: ${recordings.length} recording(s) copied to Azure`);
  return { recordings, failed };
}

async function fetchCallRecording(call, callId, authToken) {
  const recording = findRecordingObject(call);
  const contentUri = recording?.contentUri;

  if (!contentUri) {
    console.log(
      `[rec] call ${callId} (${call.direction}/${call.result}) — no contentUri. ` +
      `top=${!!call.recording} legs=${(call.legs || []).length} ` +
      `legRecs=${(call.legs || []).filter(l => l.recording).length}`,
    );
    return null;
  }
  if (!authToken) return null;

    const azureUrl = await downloadAndUploadAttachment(
    contentUri,
    `call_${callId}.mp3`,
    'audio/mpeg',
    authToken,
  );

  // A failed copy must be loud: RC eventually purges their side, and a silent
  // null here is indistinguishable from "this call wasn't recorded."
  if (!azureUrl) {
    console.error(
      `🚨 RECORDING COPY FAILED for call ${callId} — RC still has it at ${contentUri}, but we do not.`,
    );
    return null;
  }

  console.log(`[rec] call ${callId} recording copied to Azure`);
  return {
    id: recording.id?.toString(),
    uri: contentUri,
    type: 'CallRecording',
    contentType: 'audio/mpeg',
    azureUrl,
    filename: `call-recording-${callId}.mp3`,
  };
}

// Ring-all: the account log can return one record per extension the call
// touched. Keep one per phone call — answered beats missed, recorded beats not.
function callRank(call) {
  let r = 0;
  if (ANSWERED_RESULTS.has(call.result)) r += 2;
  if (findRecordingObject(call)) r += 1;
  return r;
}

function pickOnePerSession(calls) {
  const groups = new Map();
  for (const c of calls) {
    const key = c.telephonySessionId || c.sessionId || c.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  const out = [];
  for (const group of groups.values()) {
    const best = group.reduce((a, b) => (callRank(b) > callRank(a) ? b : a));
    // Keep the whole group so every recording / transfer leg is visible
    out.push({ ...best, _siblings: group });
  }
  return out;
}

// RC often identifies an extension on a call leg only by its internal id —
// no extensionNumber — so those calls showed no ext. Map id → number/name
// from the account's extension list, refreshed hourly.
let extDirectory = { map: new Map(), at: 0 };
async function getExtensionDirectory(platform) {
  if (extDirectory.map.size && Date.now() - extDirectory.at < 60 * 60 * 1000) {
    return extDirectory.map;
  }
  try {
    const r = await platform.get('/restapi/v1.0/account/~/extension', { perPage: 100 });
    const d = await r.json();
    const map = new Map();
    for (const e of d.records || []) {
      map.set(String(e.id), { number: e.extensionNumber, name: e.name });
    }
    extDirectory = { map, at: Date.now() };
    console.log(`[ext] directory loaded: ${map.size} extensions`);
  } catch (e) {
    console.error('[ext] directory load failed:', e.message);
  }
  return extDirectory.map;
}

// Every extension that handled the call, in order: "101 → 104" for a transfer
function getHandledBy(call, extMap = new Map()) {
  const records = call._siblings || [call];
  const legs = records.flatMap(c => c.legs || []);
  const exts = [];
  const names = [];
  const push = (ext, name) => {
    if (ext && !exts.includes(ext)) exts.push(ext);
    if (name && !names.includes(name)) names.push(name);
  };

  // A party may carry extensionNumber directly, or only an extensionId; a
  // leg may carry neither but have extension.id. Resolve whichever exists.
  const resolve = (party, legExt) => {
    const id = party?.extensionId || legExt?.id;
    const fromDir = id ? extMap.get(String(id)) : null;
    return {
      ext: party?.extensionNumber || fromDir?.number || null,
      name: party?.name || fromDir?.name || null,
    };
  };

  if (call.direction === 'Outbound') {
    const top = resolve(call.from, call.extension);
    if (top.ext) {
      push(top.ext, top.name);
    } else {
      for (const l of legs) {
        const r = resolve(l.from, l.extension);
        if (r.ext) { push(r.ext, r.name); break; }
      }
    }
  }

  for (const l of legs) {
    if (!ANSWERED_RESULTS.has(l.result)) continue;
    const r = resolve(l.to, l.extension);
    push(r.ext, r.name);
  }

  // Legs gave nothing: fall back to the answered record(s) themselves
  if (!exts.length && call.direction !== 'Outbound') {
    for (const c of records) {
      if (!ANSWERED_RESULTS.has(c.result)) continue;
      const r = resolve(c.to, c.extension);
      push(r.ext, r.name);
    }
  }

  if (!exts.length && ANSWERED_RESULTS.has(call.result)) {
    console.log(
      `[ext] none found for call ${call.id}:`,
      JSON.stringify(legs.map(l => ({ result: l.result, to: l.to, extension: l.extension }))).slice(0, 600),
    );
  }

  return {
    ext: exts.join(' → ') || null,
    name: names.join(' → ') || null,
  };
}

async function recountUnread(conversationId) {
  if (!conversationId) return;
  const conv = await conversationsCollection.findOne(
    { conversationId },
    { projection: { messages: 1 } },
  );
  if (!conv) return;
  const unreadCount = (conv.messages || []).filter(
    m => m.direction === 'Inbound' && m.readStatus === 'Unread',
  ).length;
  await conversationsCollection.updateOne({ _id: conv._id }, { $set: { unreadCount } });
  io.to(`conversation:${conversationId}`).emit('readStatusChanged', { conversationId, unreadCount });
  io.to('sms-admins').emit('readStatusChanged', { conversationId, unreadCount });
}

// The voicemail a caller left, linked from the call-log record or one of its
// legs. Missing when they hung up at the greeting.
function findVoicemailUri(call) {
  for (const c of call._siblings || [call]) {
    if (/voicemail/i.test(c.message?.type || '') && c.message?.uri) return c.message.uri;
    for (const leg of c.legs || []) {
      if (/voicemail/i.test(leg.message?.type || '') && leg.message?.uri) return leg.message.uri;
    }
  }
  return null;
}
const pendingVoicemailUris = new Map(); // uri → first seen (ms)

async function syncMissedCalls(platform) {
  if (!conversationsCollection) return;

  try {
    // Must be the CACHED platform — a bare getRingCentralPlatform() does a
    // second JWT login, which revokes the shared session's refresh token.
    if (!platform) platform = await getCachedRCPlatform();
    const callAuth = await platform.auth().data();
    const authToken = callAuth?.access_token;
    const extMap = await getExtensionDirectory(platform);
    // 24h normally. Set CALL_SYNC_HOURS (e.g. 168) temporarily to backfill
    // the ext on older calls, then remove it.
    const callLookbackHours = parseInt(process.env.CALL_SYNC_HOURS || '24', 10);
    const dateFrom = new Date(Date.now() - callLookbackHours * 60 * 60 * 1000).toISOString();

    // Account-level: every extension (101–104), not just the JWT user's.
    const response = await platform.get('/restapi/v1.0/account/~/call-log', {
      type: 'Voice',
      // No direction filter — outbound calls carry recordings too, and those
      // are exactly the ones worth keeping for chargeback defense.
      dateFrom,
      perPage: 250,
      view: 'Detailed', // the `recording` object only comes back in Detailed
    });

    const data = await response.json();
    const calls = pickOnePerSession(data.records || []);
    let synced = 0;

    console.log(
      `[calls] fetched ${calls.length} from call-log:`,
      calls.slice(0, 10).map(c => `${c.direction}/${c.result}`).join(', '),
    );

    for (const call of calls) {
      const callId = call.id.toString();
      const isOutboundCall = call.direction === 'Outbound';

      // The customer is whoever isn't us — `from` on inbound, `to` on outbound.
      const customerPhone = normalizePhone(
        (isOutboundCall ? call.to?.phoneNumber : call.from?.phoneNumber) || '',
      );
      if (!customerPhone || customerPhone === normalizePhone(MY_PHONE_NUMBER)) {
        continue;
      }

      const callerPhone = customerPhone;
      const conversationId = customerPhone;

      // A voicemail the caller actually left is linked from the call log,
      // even when it sits in another extension's mailbox. Queue it for
      // syncVoicemails (no extra API call here).
      const vmUri = !isOutboundCall ? findVoicemailUri(call) : null;
      if (vmUri && !pendingVoicemailUris.has(vmUri)) {
        pendingVoicemailUris.set(vmUri, Date.parse(call.startTime) || Date.now());
      }

      const sessionId = call.telephonySessionId || null;
      let existingCall = await conversationsCollection.findOne(
        { 'messages.id': `call_${callId}` },
        { projection: { conversationId: 1, 'messages.$': 1 } },
      );
      // Same call stored under another extension's record id
      if (!existingCall && sessionId) {
        existingCall = await conversationsCollection.findOne(
          { 'messages.telephonySessionId': sessionId },
          { projection: { conversationId: 1, 'messages.$': 1 } },
        );
      }

      if (existingCall) {
        const stored = existingCall.messages?.[0];
        const storedId = stored?.id || `call_${callId}`;
        const $set = {};
        const $unset = {};

        // The old 101-only sync saw ring-all calls another extension picked
        // up as "Missed". Correct them now that we can see the answering leg.
        const nowAnswered = !isOutboundCall && ANSWERED_RESULTS.has(call.result);
        if (stored?.type === 'MissedCall' && nowAnswered) {
          $set['messages.$.type'] = 'AnsweredCall';
          $set['messages.$.readStatus'] = 'Read';
          $set['messages.$.callResult'] = call.result;
          $set['messages.$.callDuration'] = call.duration || 0;
          $set['messages.$.hasVoicemail'] = false;
        }

        if (nowAnswered || isOutboundCall) {
          const h = getHandledBy(call, extMap);
          if (h.ext && h.ext !== stored?.handledBy) $set['messages.$.handledBy'] = h.ext;
          if (h.name && h.name !== stored?.handledByName) $set['messages.$.handledByName'] = h.name;
        }

        if (!stored?.telephonySessionId && sessionId) {
          $set['messages.$.telephonySessionId'] = sessionId;
        }

        // The recording usually isn't ready on the first pass — attach it on
        // a later cycle instead of leaving the call without audio forever.
        // A transfer's second recording often appears a cycle or two later —
        // add any recording we don't have yet instead of stopping at one.
        const storedRecIds = new Set(
          (stored?.attachments || [])
            .filter(a => a.type === 'CallRecording')
            .map(a => String(a.id || ''))
            .filter(Boolean),
        );
        const missing = findAllRecordings(call).filter(
          r => !storedRecIds.has(String(r.id || '')),
        );
        if (missing.length) {
          const { recordings, failed } = await fetchCallRecordings(call, callId, authToken, storedRecIds);
          if (recordings.length) {
            $set['messages.$.attachments'] = [...(stored?.attachments || []), ...recordings];
            console.log(`🎙️ Backfilled ${recordings.length} recording(s) for call ${callId}`);
          }
          if (failed) $set['messages.$.recordingCopyFailed'] = true;
          else $unset['messages.$.recordingCopyFailed'] = '';
        }

        if (Object.keys($set).length || Object.keys($unset).length) {
          await conversationsCollection.updateOne(
            { 'messages.id': storedId },
            {
              ...(Object.keys($set).length ? { $set } : {}),
              ...(Object.keys($unset).length ? { $unset } : {}),
            },
          );
          if ($set['messages.$.type'] === 'AnsweredCall') {
            console.log(`🔁 ${storedId} was answered by another extension — Missed → Answered`);
            await recountUnread(existingCall.conversationId);
          }
        }
        continue;
      }

      // RC does NOT report an after-hours call as "Missed" — a call that rings
      // out to the greeting comes back as "Voicemail", and the old filter threw
      // it away. As far as staff are concerned, anything nobody picked up is a
      // missed call. ("Call connected" has a space — plain "Connected" never
      // matched, so those answered calls were being dropped too.)
      // An outbound call we placed is never a "missed call" from the office's
      // point of view — no answer just means they didn't pick up.
      const resultLower = (call.result || '').toLowerCase();
      const isAnswered = ANSWERED_RESULTS.has(call.result);
      const isMissed = !isOutboundCall && MISSED_RESULTS.has(resultLower);
      const wentToVoicemail = !isOutboundCall && resultLower === 'voicemail';

      if (!isMissed && !isAnswered) {
        console.log(`   ⏭️ Skipping call with result "${call.result}"`);
        continue;
      }

      const { recordings } = await fetchCallRecordings(call, callId, authToken);
      const handled = isAnswered || isOutboundCall ? getHandledBy(call, extMap) : { ext: null, name: null };

      const messageObj = {
        id: `call_${callId}`,
        direction: isOutboundCall ? 'Outbound' : 'Inbound',
        type: isMissed ? 'MissedCall' : 'AnsweredCall',
        subject: '',
        creationTime: call.startTime,
        lastModifiedTime: call.startTime,
        // Must match what syncReadStatus recomputes from, or the badge
        // gets zeroed out the next time that conversation is recounted.
        readStatus: isMissed ? 'Unread' : 'Read',
        messageStatus: 'Received',
        from: {
          phoneNumber: isOutboundCall ? MY_PHONE_NUMBER : customerPhone,
        },
        to: [
          { phoneNumber: isOutboundCall ? customerPhone : MY_PHONE_NUMBER },
        ],
        attachments: recordings,
        callDuration: call.duration || 0,
        callResult: call.result,        // raw RC result, useful when triaging
        hasVoicemail: wentToVoicemail,  // the voicemail itself syncs separately
        telephonySessionId: call.telephonySessionId || null,
        handledBy: handled.ext,
        handledByName: handled.name,
      };

      await conversationsCollection.updateOne(
        { conversationId },
        {
          $push: { messages: { $each: [messageObj], $sort: { creationTime: 1 } } },
          $set: {
            conversationId,
            phoneNumber: callerPhone,
            participants: [callerPhone],
            isGroup: false,
            lastMessageTime: call.startTime,
          },
          // Only increment unread for missed calls
          ...(isMissed ? { $inc: { unreadCount: 1 } } : {}),
        },
        { upsert: true }
      );

      io.to(`conversation:${conversationId}`).emit('newRingCentralMessage', {
        conversationId,
        phoneNumber: callerPhone,
        messageId: `call_${callId}`,
        timestamp: call.startTime,
                subject: isAnswered
          ? '📞 Call received'
          : wentToVoicemail
            ? '📼 Missed call — voicemail'
            : '📵 Missed call',
        direction: 'Inbound',
        type: isMissed ? 'MissedCall' : 'AnsweredCall',
      });

      synced++;
      console.log(
        `${isAnswered ? '📞' : '📵'} ${call.result} ${isOutboundCall ? 'to' : 'from'} ${callerPhone} at ${call.startTime} (ext ${handled.ext || '?'})`,
      );
    }

    if (synced > 0) console.log(`✅ Synced ${synced} missed calls`);
    return { synced };
  } catch (error) {
    console.error('❌ Missed call sync error:', error.message);
    if (/403|permission|InsufficientPermissions/i.test(error.message || '')) {
      console.error(
        '   ⚠️ Account call log needs: JWT user (ext 101) with a role that includes Company Call Log + Call Recordings, and the app scopes ReadCallLog + ReadCallRecording.',
      );
    }
    // RC SDK errors carry the real reason on the response, not the message
    try {
      if (error.response) {
        const body = await error.response.text();
        console.error('   RC said:', body.slice(0, 500));
      }
    } catch {
      /* nothing more to report */
    }
    return { synced: 0 };
  }
}

// ================================================
// VOICEMAIL SYNC
// Call Log knows a call *went* to voicemail; only Message Store has the
// recording. One extra API call per cycle, plus a download per new voicemail.
// ================================================
// Voicemail-to-text: RingCentral's own text when it has it (free), OpenAI
// when it doesn't. Statuses we store: pending → done | none.
const VM_PENDING_MAX_MIN = 30; // stop waiting on RingCentral after this

async function transcribeWithOpenAI(audioUrl, contentType) {
  if (!process.env.OPENAI_API_KEY || !audioUrl) return null;
  try {
    const audio = await fetch(audioUrl);
    if (!audio.ok) return null;
    const buf = Buffer.from(await audio.arrayBuffer());
    const ext = /wav/i.test(contentType || '') ? 'wav' : /mp4|m4a/i.test(contentType || '') ? 'm4a' : 'mp3';
    const form = new globalThis.FormData();
    form.append('file', new Blob([buf], { type: contentType || 'audio/mpeg' }), `voicemail.${ext}`);
    form.append('model', process.env.VM_TRANSCRIBE_MODEL || 'gpt-4o-mini-transcribe');
    const r = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
      body: form,
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      console.error(`   ❌ Voicemail transcription (OpenAI): HTTP ${r.status} ${d.error?.message || ''}`);
      return null;
    }
    return (d.text || '').trim() || null;
  } catch (e) {
    console.error(`   ❌ Voicemail transcription (OpenAI): ${e.message}`);
    return null;
  }
}

async function readVoicemailTranscript(vm, authToken, audioUrl, audioType) {
  const rcStatus = vm.vmTranscriptionStatus || '';

  if (/^Completed/i.test(rcStatus)) {
    const att = (vm.attachments || []).find(
      a => a.uri && (a.type === 'AudioTranscription' || a.contentType?.startsWith('text/')),
    );
    if (att) {
      try {
        const r = await fetch(att.uri, { headers: { Authorization: `Bearer ${authToken}` } });
        if (r.status === 429) return { status: 'pending' };
        if (r.ok) {
          const text = (await r.text()).trim();
          if (text) return { status: 'done', text, source: 'ringcentral' };
        }
      } catch (e) {
        console.log(`   ⚠️ Voicemail transcript fetch failed: ${e.message}`);
      }
    }
  }

  // RingCentral is still working on it — check again next cycle
  const ageMin = (Date.now() - Date.parse(vm.creationTime || '')) / 60000;
  if (/InProgress/i.test(rcStatus) && ageMin < VM_PENDING_MAX_MIN) return { status: 'pending' };

  // RingCentral has no text (off, failed, timed out): OpenAI
  const text = await transcribeWithOpenAI(audioUrl, audioType);
  if (text) return { status: 'done', text, source: 'openai' };
  return { status: 'none', rcStatus };
}

async function saveVoicemail(vm, authToken) {
  if (vm.type && !/voicemail/i.test(vm.type)) return false;
  const vmId = `vm_${vm.id}`;
  const callerPhone = normalizePhone(vm.from?.phoneNumber || '');
  if (!callerPhone) return false;

  const existing = await conversationsCollection.findOne(
    { 'messages.id': vmId },
    { projection: { conversationId: 1, 'messages.$': 1 } },
  );
  const stored = existing?.messages?.[0];

  // Already saved: only work on ones still waiting for text
  if (stored) {
    const waiting =
      stored.transcriptionStatus === 'pending' ||
      (stored.transcriptionStatus === undefined && !stored.transcription);
    if (!waiting) return false;

    // Saved before this change with RingCentral's text in subject
    let t;
    if (stored.transcriptionStatus === undefined && stored.subject) {
      t = { status: 'done', text: stored.subject, source: 'ringcentral' };
    } else {
      const audio = (stored.attachments || []).find(a => a.contentType?.startsWith('audio/'));
      t = await readVoicemailTranscript(vm, authToken, audio?.azureUrl, audio?.contentType);
    }
    if (t.status === 'pending') return false;

    await conversationsCollection.updateOne(
      { 'messages.id': vmId },
      {
        $set: {
          'messages.$.transcription': t.text || '',
          'messages.$.transcriptionStatus': t.status,
          'messages.$.transcriptionSource': t.source || null,
          ...(t.text ? { 'messages.$.subject': t.text } : {}),
        },
      },
    );
    const convId = existing.conversationId || callerPhone;
    io.to(`conversation:${convId}`).emit('conversationSaved', { conversationId: convId });
    io.to('sms-admins').emit('conversationSaved', { conversationId: convId });
    console.log(
      `📝 Voicemail ${vmId}: ${t.text ? `text from ${t.source}` : `no text (RingCentral: ${t.rcStatus || 'none'})`}`,
    );
    return false;
  }

  // New voicemail: audio → Azure so the browser can play it without an RC token
  const conversationId = callerPhone;
  const attachments = [];
  for (const att of (vm.attachments || [])) {
    if (!att.uri || !att.contentType?.startsWith('audio/')) continue;
    const ext = /wav/i.test(att.contentType) ? 'wav' : att.contentType.split('/')[1] || 'mp3';
    const azureUrl = await downloadAndUploadAttachment(
      att.uri, `${vmId}_${att.id}.${ext}`, att.contentType, authToken,
    );
    if (azureUrl) {
      attachments.push({
        id: att.id?.toString(),
        uri: att.uri,
        type: att.type,
        contentType: att.contentType,
        azureUrl,
        filename: `voicemail.${ext}`,
      });
    }
  }

  const audio = attachments[0];
  const t = await readVoicemailTranscript(vm, authToken, audio?.azureUrl, audio?.contentType);
  const transcript = t.text || '';

  const messageObj = {
    id: vmId,
    direction: 'Inbound',
    type: 'Voicemail',
    subject: transcript,
    creationTime: vm.creationTime,
    lastModifiedTime: vm.lastModifiedTime || vm.creationTime,
    readStatus: 'Unread',
    messageStatus: 'Received',
    from: { phoneNumber: callerPhone },
    to: [{ phoneNumber: MY_PHONE_NUMBER }],
    attachments,
    callDuration: vm.vmDuration || vm.duration || audio?.vmDuration || 0,
    isVoicemail: true,
    transcription: transcript,
    transcriptionStatus: t.status,
    transcriptionSource: t.source || null,
  };

  await conversationsCollection.updateOne(
    { conversationId },
    {
      $push: { messages: { $each: [messageObj], $sort: { creationTime: 1 } } },
      $set: {
        conversationId,
        phoneNumber: callerPhone,
        participants: [callerPhone],
        isGroup: false,
        lastMessageTime: vm.creationTime,
      },
      $inc: { unreadCount: 1 },
    },
    { upsert: true },
  );

  const payload = {
    conversationId,
    phoneNumber: callerPhone,
    messageId: vmId,
    timestamp: vm.creationTime,
    subject: transcript || '📼 Voicemail',
    direction: 'Inbound',
    type: 'Voicemail',
  };
  io.to(`conversation:${conversationId}`).emit('newRingCentralMessage', payload);
  io.to('sms-admins').emit('newRingCentralMessage', payload);
  pushAdminNotification({
    section: 'messages',
    title: `Voicemail from ${callerPhone}`,
    body: transcript.slice(0, 60) || 'New voicemail',
    eventId: `vm-${vmId}`,
  });

  console.log(
    `📼 Voicemail from ${callerPhone} — text: ${t.status === 'done' ? t.source : t.status}` +
      ` (RingCentral: ${vm.vmTranscriptionStatus || 'none'})`,
  );
  return true;
}

async function syncVoicemails(platform) {
  if (!conversationsCollection) return { synced: 0 };

  try {
    if (!platform) platform = await getCachedRCPlatform();
    const authData = await platform.auth().data();
    const authToken = authData?.access_token;
    if (!authToken) return { synced: 0 };

    // 1) This extension's own mailbox
    const dateFrom = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const response = await platform.get('/restapi/v1.0/account/~/extension/~/message-store', {
      messageType: 'VoiceMail',
      direction: 'Inbound',
      dateFrom,
      perPage: 50,
    });
    const records = (await response.json()).records || [];
    const seen = new Set(records.map(r => String(r.id)));

    // 2) Voicemails the call log points to in other mailboxes (other
    //    extensions, the company greeting). One request each, only until
    //    the voicemail is saved with its final text.
    for (const [uri, firstSeen] of pendingVoicemailUris) {
      if (Date.now() - firstSeen > 24 * 60 * 60 * 1000) {
        pendingVoicemailUris.delete(uri);
        continue;
      }
      const id = (uri.match(/message-store\/(\d+)/) || [])[1];
      if (!id || seen.has(id)) continue;

      const finished = await conversationsCollection.findOne(
        { messages: { $elemMatch: { id: `vm_${id}`, transcriptionStatus: { $in: ['done', 'none'] } } } },
        { projection: { _id: 1 } },
      );
      if (finished) {
        pendingVoicemailUris.delete(uri);
        continue;
      }

      const r = await fetch(uri, { headers: { Authorization: `Bearer ${authToken}` } });
      if (r.status === 429) {
        rateLimitedUntil = Date.now() + 60000;
        console.log('🚫 Rate limited on voicemail fetch');
        break;
      }
      if (r.status === 403 || r.status === 404) {
        console.log(
          `   ⚠️ Can't open voicemail ${id} (HTTP ${r.status})` +
            (r.status === 403 ? ' — the JWT user needs permission to read other mailboxes' : ''),
        );
        pendingVoicemailUris.delete(uri);
        continue;
      }
      if (!r.ok) continue;
      records.push(await r.json());
      seen.add(id);
    }

    let synced = 0;
    for (const vm of records) {
      if (await saveVoicemail(vm, authToken)) synced++;
    }

    if (synced > 0) console.log(`✅ Synced ${synced} voicemails`);
    return { synced };
  } catch (error) {
    console.error('❌ Voicemail sync error:', error.message);
    if (/429|rate limit|rate exceeded|too many requests/i.test(error.message || '')) {
      rateLimitedUntil = Date.now() + 60000;
    }
    return { synced: 0 };
  }
}

// ================================================
// FAX SYNC
// Faxes live in the same message-store as SMS but on a different DID, with
// the document as a PDF/TIFF attachment. Outbound faxes also need status
// tracking — RC moves them Queued → Sent → Delivered over several minutes,
// so existing records get updated, not skipped.
// ================================================
const MY_FAX_NUMBER = process.env.RINGCENTRAL_FAX_NUMBER || '+14697541187';

async function syncFaxes(platform) {
  if (!faxesCollection) return { synced: 0 };
  if (rateLimitedUntil && Date.now() < rateLimitedUntil) {
    console.log('⏳ Fax sync skipped — rate limited');
    return { synced: 0 };
  }

  try {
    if (!platform) platform = await getCachedRCPlatform();
    const authData = await platform.auth().data();
    const authToken = authData?.access_token;
    if (!authToken) return { synced: 0 };

    // 48h by default. After an outage longer than that, faxes fall outside
    // the window and are never seen — set FAX_SYNC_HOURS temporarily to
    // backfill, then remove it.
    const lookbackHours = parseInt(process.env.FAX_SYNC_HOURS || '48', 10);
    const dateFrom = new Date(Date.now() - lookbackHours * 60 * 60 * 1000).toISOString();

    const response = await platform.get('/restapi/v1.0/account/~/extension/~/message-store', {
      messageType: 'Fax',
      dateFrom,
      perPage: 100,
    });

    const data = await response.json();
    const records = data.records || [];
    let synced = 0;
    let statusUpdated = 0;

    for (const fx of records) {
      const faxId = `fax_${fx.id}`;
      const isInbound = fx.direction === 'Inbound';
      const status = fx.messageStatus || (isInbound ? 'Received' : 'Queued');

      const existing = await faxesCollection.findOne({ id: faxId });

      // Already stored — just keep the status fresh. An outbound fax we sent
      // through /api/fax/send lands here as Queued and only becomes
      // Delivered minutes later.
      if (existing) {
        // A fax whose document never made it to Azure is stuck with an empty
        // attachments array and would otherwise be skipped forever. Retry it.
        const needsDocument =
          (existing.attachments || []).length === 0 &&
          (fx.attachments || []).some(
            a => a.uri && (a.contentType === 'application/pdf' || a.contentType?.startsWith('image/')),
          );

        if (needsDocument) {
          console.log(`🔧 Retrying document copy for ${faxId}`);
          const retried = [];
          for (const att of (fx.attachments || [])) {
            if (!att.uri) continue;
            const isDoc =
              att.contentType === 'application/pdf' ||
              att.contentType?.startsWith('image/');
            if (!isDoc) continue;
            const ext = att.contentType === 'application/pdf' ? 'pdf' : 'tiff';
            const azureUrl = await downloadAndUploadAttachment(
              att.uri, `${faxId}_${att.id}.${ext}`, att.contentType, authToken,
            );
            if (azureUrl) {
              retried.push({
                id: att.id?.toString(),
                uri: att.uri,
                filename: `fax_${fx.id}.${ext}`,
                contentType: att.contentType,
                azureUrl,
                pageCount: fx.faxPageCount || 0,
              });
            }
          }
          if (retried.length > 0) {
            await faxesCollection.updateOne(
              { id: faxId },
              { $set: { attachments: retried } },
            );
            console.log(`✅ Recovered document for ${faxId}`);
            io.to('fax-admins').emit('faxUpdated', { faxId, status });
          } else {
            console.error(
              `🚨 DOCUMENT COPY FAILED for ${faxId} — RC still has it, we do not.`,
            );
          }
        }

        if (existing.status !== status) {
          await faxesCollection.updateOne(
            { id: faxId },
            {
              $set: {
                status,
                lastModifiedTime: fx.lastModifiedTime || fx.creationTime,
                pageCount: fx.faxPageCount || existing.pageCount || 0,
                ...(fx.messageStatus === 'SendingFailed' ||
                fx.messageStatus === 'DeliveryFailed'
                  ? { errorMessage: fx.to?.[0]?.messageStatus || 'Delivery failed' }
                  : {}),
              },
            },
          );
          statusUpdated++;
          console.log(`📠 Fax ${faxId}: ${existing.status} → ${status}`);

          io.to('fax-admins').emit('faxUpdated', { faxId, status });
        }
        continue;
      }

      // New fax — pull the document to Azure so the browser can render it
      // without an RC bearer token.
      const attachments = [];
      for (const att of (fx.attachments || [])) {
        if (!att.uri) continue;
        // RC includes a text/plain part on some faxes; only the document matters.
        const isDoc =
          att.contentType === 'application/pdf' ||
          att.contentType?.startsWith('image/');
        if (!isDoc) continue;

        const ext = att.contentType === 'application/pdf' ? 'pdf' : 'tiff';
        const azureUrl = await downloadAndUploadAttachment(
          att.uri,
          `${faxId}_${att.id}.${ext}`,
          att.contentType,
          authToken,
        );
        if (azureUrl) {
          attachments.push({
            id: att.id?.toString(),
            uri: att.uri,
            filename: `fax_${fx.id}.${ext}`,
            contentType: att.contentType,
            azureUrl,
            pageCount: fx.faxPageCount || 0,
          });
        }
      }

      const fromNumber = normalizePhone(fx.from?.phoneNumber || '');
      const toNumbers = (fx.to || [])
        .map(t => normalizePhone(t.phoneNumber || ''))
        .filter(Boolean);

      await faxesCollection.updateOne(
        { id: faxId },
        {
          $set: {
            id: faxId,
            rcMessageId: fx.id.toString(),
            direction: fx.direction,
            status,
            from: fromNumber,
            to: toNumbers,
            creationTime: fx.creationTime,
            lastModifiedTime: fx.lastModifiedTime || fx.creationTime,
            pageCount: fx.faxPageCount || 0,
            coverPageText: fx.coverPageText || null,
            attachments,
            errorMessage: null,
          },
          $setOnInsert: {
            createdAt: new Date(),
            // Read state is ours, not RC's — an agent reading a fax here
            // doesn't mark it read in RingCentral, so re-syncing must never
            // reset it. Only set on first insert.
            readStatus: isInbound ? 'Unread' : 'Read',
          },
        },
        { upsert: true },
      );

      synced++;
      console.log(
        `📠 ${fx.direction} fax ${faxId} — ${fx.faxPageCount || 0}pg from ${fromNumber}`,
      );

      io.to('fax-admins').emit('newFax', { faxId, direction: fx.direction });

      if (isInbound) {
        pushAdminNotification({
          section: 'fax',
          title: `Fax from ${fromNumber}`,
          body: `${fx.faxPageCount || 0} page${fx.faxPageCount === 1 ? '' : 's'}`,
          eventId: `fax-${faxId}`,
        });
      }
    }

    lastFaxSyncTime = new Date().toISOString();
    if (synced > 0 || statusUpdated > 0) {
      console.log(`✅ Fax sync: ${synced} new, ${statusUpdated} status updates`);
    }
    return { synced, statusUpdated };
  } catch (error) {
    console.error('❌ Fax sync error:', error.message);
    // Share the global backoff — otherwise this keeps hammering RC during a
    // block and inbound faxes silently never arrive.
    if (/429|rate limit|rate exceeded|too many requests/i.test(error.message || '')) {
      rateLimitedUntil = Date.now() + 90 * 1000;
      console.log('🚫 Fax sync rate limited — backing off 90s');
    }
    try {
      if (error.response) {
        const body = await error.response.text();
        console.error('   RC said:', body.slice(0, 500));
      }
    } catch {
      /* nothing more to report */
    }
    return { synced: 0 };
  }
}

// Separate function for read status sync with better error handling
async function syncReadStatus(platform) {
  let readSynced = 0;
  let unreadSynced = 0;

  const conversationsWithInbound = await conversationsCollection.find(
    { 'messages.direction': 'Inbound' },
    { projection: { conversationId: 1, phoneNumber: 1, 'messages.id': 1, 'messages.direction': 1, 'messages.readStatus': 1 } }
  ).limit(50).toArray();

  const localUnreadIds = new Set();
  const localReadIds = new Set();
  const messageConvMap = new Map();

  for (const conv of conversationsWithInbound) {
    const convId = conv.conversationId || conv.phoneNumber;
    for (const msg of (conv.messages || [])) {
      if (msg.direction === 'Inbound' && msg.id) {
        messageConvMap.set(msg.id, convId);
        if (msg.readStatus === 'Unread') {
          localUnreadIds.add(msg.id);
        } else {
          localReadIds.add(msg.id);
        }
      }
    }
  }

  if (localUnreadIds.size === 0 && localReadIds.size === 0) {
    return { readSynced: 0, unreadSynced: 0 };
  }

  // ── Sync Read: RC says Read, we have Unread ──
  if (localUnreadIds.size > 0) {
    const rcReadMessages = (await (await platform.get(
      '/restapi/v1.0/account/~/extension/~/message-store',
      { messageType: 'SMS', readStatus: 'Read', perPage: 500 }
    )).json()).records || [];

    const rcReadIds = new Set(rcReadMessages.map(m => m.id.toString()));
    const toMarkRead = [];
    for (const msgId of localUnreadIds) {
      if (rcReadIds.has(msgId)) {
        toMarkRead.push({ msgId, convId: messageConvMap.get(msgId) });
      }
    }

    for (const { msgId, convId } of toMarkRead) {
      await conversationsCollection.updateOne(
        { $or: [{ conversationId: convId }, { phoneNumber: convId }], 'messages.id': msgId },
        { $set: { 'messages.$.readStatus': 'Read' } }
      );
      readSynced++;
    }

    const affectedConvs = new Set(toMarkRead.map(t => t.convId));
    for (const convId of affectedConvs) {
      const conv = await conversationsCollection.findOne({
        $or: [{ conversationId: convId }, { phoneNumber: convId }]
      });
      if (conv) {
        const newUnreadCount = (conv.messages || [])
          .filter(m => m.direction === 'Inbound' && m.readStatus === 'Unread').length;
        await conversationsCollection.updateOne(
          { _id: conv._id },
          { $set: { unreadCount: newUnreadCount } }
        );
        io.to(`conversation:${convId}`).emit('readStatusChanged', {
          conversationId: convId,
          unreadCount: newUnreadCount,
        });
        console.log(`📡 Broadcast readStatusChanged for ${convId} → unread: ${newUnreadCount}`);
      }
    }
  }

  // ── Sync Unread: RC says Unread, we have Read ──
  if (localReadIds.size > 0) {
    const rcUnreadMessages = (await (await platform.get(
      '/restapi/v1.0/account/~/extension/~/message-store',
      { messageType: 'SMS', readStatus: 'Unread', perPage: 500 }
    )).json()).records || [];

    const rcUnreadIds = new Set(rcUnreadMessages.map(m => m.id.toString()));
    const toMarkUnread = [];
    for (const msgId of localReadIds) {
      if (rcUnreadIds.has(msgId)) {
        toMarkUnread.push({ msgId, convId: messageConvMap.get(msgId) });
      }
    }

    for (const { msgId, convId } of toMarkUnread) {
      await conversationsCollection.updateOne(
        { $or: [{ conversationId: convId }, { phoneNumber: convId }], 'messages.id': msgId },
        { $set: { 'messages.$.readStatus': 'Unread' } }
      );
      unreadSynced++;
    }

    const affectedUnreadConvs = new Set(toMarkUnread.map(t => t.convId));
    for (const convId of affectedUnreadConvs) {
      const conv = await conversationsCollection.findOne({
        $or: [{ conversationId: convId }, { phoneNumber: convId }]
      });
      if (conv) {
        const newUnreadCount = (conv.messages || [])
          .filter(m => m.direction === 'Inbound' && m.readStatus === 'Unread').length;
        await conversationsCollection.updateOne(
          { _id: conv._id },
          { $set: { unreadCount: newUnreadCount } }
        );
        io.to(`conversation:${convId}`).emit('readStatusChanged', {
          conversationId: convId,
          unreadCount: newUnreadCount,
        });
        console.log(`📡 Broadcast readStatusChanged for ${convId} → unread: ${newUnreadCount}`);
      }
    }
  }

  return { readSynced, unreadSynced };
}

// ================================================
// SCHEDULED MESSAGES PROCESSOR
// ================================================
let isProcessingScheduled = false;

async function processScheduledMessages() {
  if (!scheduleCollection) return;
  if (isProcessingScheduled) {
    console.log('⏳ Scheduled processor already running, skipping...');
    return;
  }

  if (rateLimitedUntil && Date.now() < rateLimitedUntil) {
    const wait = Math.ceil((rateLimitedUntil - Date.now()) / 1000);
    console.log(`⏳ Scheduled processor skipping - rate limited for ${wait}s`);
    return;
  }

  isProcessingScheduled = true;
  const now = new Date();

  // 90 second lookahead so messages at exact boundary are never skipped
  const cutoff = new Date(now.getTime() + 90 * 1000);

  try {
    // Reset jobs stuck in "processing" for more than 5 minutes
    const stuckCutoff = new Date(now.getTime() - 5 * 60 * 1000);
    const stuckResult = await scheduleCollection.updateMany(
      { status: 'processing', processingStartedAt: { $lt: stuckCutoff } },
      { $set: { status: 'pending', processingStartedAt: null } }
    );
    if (stuckResult.modifiedCount > 0) {
      console.log(`♻️ Reset ${stuckResult.modifiedCount} stuck scheduled job(s)`);
    }

    // Authenticate ONCE before the loop
    let platform;
    try {
      platform = await getCachedRCPlatform();
    } catch (authError) {
      console.error('❌ Failed to authenticate with RingCentral:', authError.message);
      isProcessingScheduled = false;
      return;
    }

    while (true) {
      const job = await scheduleCollection.findOneAndUpdate(
        {
          status: 'pending',
          scheduledAt: { $lte: cutoff },
          // Respect the backoff set by a previous failure.
          $or: [
            { nextAttemptAt: { $exists: false } },
            { nextAttemptAt: { $lte: new Date() } },
          ],
        },
        {
          $set: {
            status: 'processing',
            processingStartedAt: new Date(),
          },
        },
        {
          sort: { scheduledAt: 1 },
          returnDocument: 'after',
        }
      );

      if (!job) break;

      const jobId = job._id.toString();
      const scheduledAt = new Date(job.scheduledAt);
      const msUntilDue = scheduledAt.getTime() - Date.now();

      // If we grabbed a message in our 90s lookahead that isn't due yet, wait
      if (msUntilDue > 1000) {
        console.log(`⏳ Job ${jobId} due in ${Math.round(msUntilDue / 1000)}s, waiting...`);
        await new Promise(resolve => setTimeout(resolve, msUntilDue));
      }

      // A malformed job must not escape to the outer catch — that exits the
      // whole while loop, abandons every job behind it, and leaves this one
      // in 'processing' with no attempts/lastError. The stuck-reset then
      // re-queues it, it sorts oldest-first, and it poisons every cycle.
      const phones = Array.isArray(job.phoneNumbers) ? job.phoneNumbers : [];
      if (phones.length === 0 || typeof job.message !== 'string' || !job.message.trim()) {
        console.error(
          `❌ Job ${jobId} malformed (phones=${phones.length}, message=${typeof job.message}) — failing it and moving on`,
        );
        await scheduleCollection.updateOne(
          { _id: job._id },
          {
            $set: {
              status: 'failed',
              failedAt: new Date(),
              lastError: 'Malformed job: missing phoneNumbers or message',
              processingStartedAt: null,
            },
          },
        );
        continue;
      }

      console.log(`📤 Sending scheduled message ${jobId}`);
      console.log(`   To: [${phones.join(', ')}]`);
      console.log(`   Scheduled: ${isNaN(scheduledAt.getTime()) ? 'INVALID DATE' : scheduledAt.toISOString()}`);
      const alreadyHasFooter =
        job.message.includes('Note: This is a scheduled reminder') ||
        job.message.includes('Nota: Este es un recordatorio programado');
      const messageText = alreadyHasFooter ? job.message : job.message + `\n\nNote: This is a scheduled reminder. If this has already been taken care of, please disregard — or reply to update your status.`;


      try {
        const FormData = require('form-data');
        const formData = new FormData();

        const body = {
          from: { phoneNumber: MY_PHONE_NUMBER },
          to: job.phoneNumbers.map(p => ({ phoneNumber: p })),
          text: messageText,
        };

        const jsonBuffer = Buffer.from(JSON.stringify(body), 'utf8');
        formData.append('json', jsonBuffer, {
          filename: 'request.json',
          contentType: 'application/json',
        });

        const response = await platform.post(
          '/restapi/v1.0/account/~/extension/~/sms',
          formData
        );
        const result = await response.json();

        // Save sent message to the conversation in MongoDB
        const conversationId = job.phoneNumbers
          .map(p => normalizePhone(p))
          .filter(p => p !== normalizePhone(MY_PHONE_NUMBER))
          .sort()
          .join(',');

        const messageObj = {
          id: result.id?.toString() || Date.now().toString(),
          direction: 'Outbound',
          type: 'SMS',
          subject: messageText,
          creationTime: new Date(result.creationTime || Date.now()).toISOString(),
          lastModifiedTime: new Date(result.lastModifiedTime || Date.now()).toISOString(),
          readStatus: 'Read',
          messageStatus: 'Sent',
          from: { phoneNumber: MY_PHONE_NUMBER },
          to: job.phoneNumbers.map(p => ({ phoneNumber: p })),
          attachments: [],
          scheduledMessageId: jobId,
        };

        await conversationsCollection.updateOne(
          { conversationId },
          {
            $push: {
              messages: { $each: [messageObj], $sort: { creationTime: 1 } },
            },
            $set: {
              lastMessageTime: messageObj.creationTime,
              lastMessageId: messageObj.id,
            },
            $setOnInsert: {
              conversationId,
              phoneNumber: job.phoneNumbers[0],
              participants: conversationId.split(','),
              isGroup: job.phoneNumbers.length > 1,
            },
          },
          { upsert: true }
        );

        // Mark job as sent
        await scheduleCollection.updateOne(
          { _id: job._id },
          {
            $set: {
              status: 'sent',
              sentAt: new Date(),
              messageId: result.id?.toString() || null,
              processingStartedAt: null,
            },
          }
        );

        // Broadcast to any open chat windows
        io.to(`conversation:${conversationId}`).emit('newRingCentralMessage', {
          conversationId,
          phoneNumber: job.phoneNumbers[0],
          messageId: messageObj.id,
          timestamp: messageObj.creationTime,
          subject: messageText,
          direction: 'Outbound',
        });

        console.log(`✅ Scheduled job ${jobId} sent (RC ID: ${result.id})`);

        // Pace the loop — a batch of reminders all due at the same minute
        // will trip RC's rate limit if fired back to back.
        await new Promise((r) => setTimeout(r, 2000));

      } catch (sendError) {
        console.error(`❌ Scheduled job ${jobId} failed:`, sendError.message);

        // RC returns "Request rate exceeded" — capital R. A lowercase
        // .includes('rate') missed it, so every rate-limited job was being
        // marked permanently failed instead of retried.
        if (/429|rate limit|rate exceeded|too many requests/i.test(sendError.message || '')) {
          rateLimitedUntil = Date.now() + 60000;
          console.log('🚫 Rate limited during scheduled send - stopping processor');
          await scheduleCollection.updateOne(
            { _id: job._id },
            { $set: { status: 'pending', processingStartedAt: null } }
          );
          break;
        }

        // 3 attempts inside 2 minutes means any RC blip longer than that
        // permanently kills a reminder. Back off instead.
        const attempts = (job.attempts || 0) + 1;
        const MAX_ATTEMPTS = 8;
        const giveUp = attempts >= MAX_ATTEMPTS;
        const backoffMs = Math.min(60 * 1000 * Math.pow(2, attempts - 1), 30 * 60 * 1000);

        await scheduleCollection.updateOne(
          { _id: job._id },
          {
            $set: {
              status: giveUp ? 'failed' : 'pending',
              attempts,
              lastError: sendError.message || 'Unknown error',
              nextAttemptAt: new Date(Date.now() + backoffMs),
              ...(giveUp ? { failedAt: new Date() } : {}),
              processingStartedAt: null,
            },
          }
        );
        console.error(
          `   Job ${jobId} attempt ${attempts}/${MAX_ATTEMPTS} — ${giveUp ? 'giving up' : `retry in ${Math.round(backoffMs / 1000)}s`}`,
        );

        // A dead reminder is invisible otherwise.
        if (giveUp) {
          pushAdminNotification({
            section: 'messages',
            title: 'Scheduled message failed',
            body: `To ${phones.join(', ')} — ${sendError.message || 'unknown error'}`,
            eventId: `sched-fail-${jobId}`,
          });
        }
      }
    }

  } catch (error) {
    console.error('❌ Scheduled processor error:', error.message);
    console.error('   Stack:', error.stack);
    // Anything reaching here left a job claimed as 'processing'. Release it
    // now rather than waiting out the 5-minute stuck window.
    try {
      await scheduleCollection.updateMany(
        { status: 'processing' },
        { $set: { status: 'pending', processingStartedAt: null } },
      );
    } catch {
      /* stuck-reset next cycle will catch it */
    }
  } finally {
    isProcessingScheduled = false;
  }
}

// ================================================
// START SERVER & CRON
// ================================================
async function startServer() {
  const dbConnected = await connectMongoDB();

  if (dbConnected) {
    await connectPaymentLinksDB();
    scheduleDailyDisable();
    await connectSecurityCodeDB();
    scheduleDailySecurityCode();

    // Payment reminders — check every 2 minutes
    setInterval(processPaymentReminders, 2 * 60 * 1000);
    setTimeout(processPaymentReminders, 10000); // run once on startup too

    // Paid-but-not-processed nag + escalation, every 5 min in office hours
    setInterval(checkUnprocessedPayments, 5 * 60 * 1000);
    setTimeout(checkUnprocessedPayments, 15000);

    // Document request reminders + "received" texts, every 5 min
    setInterval(processDocumentReminders, 5 * 60 * 1000);
    setTimeout(processDocumentReminders, 25000);

    // "Finish your autopay" text, 10 min after the consent, every 5 min
    setInterval(processAutopayNudges, 5 * 60 * 1000);
    setTimeout(processAutopayNudges, 35000);
    console.log('⏰ Payment reminder system started');
    // Scheduled messages — run every 60 seconds
    setInterval(processScheduledMessages, 60 * 1000);
    // Run once on startup to catch anything missed during downtime/redeploy
    setTimeout(processScheduledMessages, 8000);
    console.log('⏰ Scheduled messages processor started (every 60s)');

    // ================================================
    // PLAID BANK TRANSACTION SYNC
    // Runs daily at 2 AM CST
    // ================================================
    let lastPlaidSyncDate = null;
    setInterval(async () => {
      const now = new Date();
      const cstTime = new Date(now.toLocaleString('en-US', { timeZone: 'America/Chicago' }));
      const hour = cstTime.getHours();
      const minute = cstTime.getMinutes();
      const todayDate = cstTime.toDateString();

      if (hour === 2 && minute >= 0 && minute < 5 && lastPlaidSyncDate !== todayDate) {
        console.log('🏦 2 AM CST - Syncing Plaid bank transactions...');
        try {
          const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.texaspremiumins.com';
          const res = await fetch(`${appUrl}/api/plaid/sync-transactions`, { method: 'POST' });
          const data = await res.json();
          console.log(`✅ Plaid sync complete: ${data.synced} transactions`);
          lastPlaidSyncDate = todayDate;
        } catch (err) {
          console.error('❌ Plaid sync failed:', err.message);
        }
      }

      if (hour === 0 && minute === 0 && lastPlaidSyncDate !== null) {
        lastPlaidSyncDate = null;
      }
    }, 30000);
    console.log('⏰ Plaid bank sync scheduled for 2:00 AM CST daily');

    // After-hours claim auto-reply: instant trigger on inbound SMS (see
    // requestClaimCheck), plus this sweep as a safety net.
    setInterval(runClaimAutoReplyCheck, 3 * 60 * 1000);
    console.log('⏰ After-hours claim auto-reply: ~20s after inbound SMS + 3-min backup sweep');

    // Generate code on startup if none exists for today
    if (securityCodeCollection) {
      const now = new Date();
      const cstTime = new Date(now.toLocaleString('en-US', { timeZone: 'America/Chicago' }));
      const existing = await securityCodeCollection.findOne({ type: 'daily_code', generatedDate: cstTime.toDateString() });
      if (!existing) {
        console.log('🔐 No code for today, generating on startup...');
        await generateDailySecurityCode();
        lastCodeDate = cstTime.toDateString();
      } else {
        lastCodeDate = cstTime.toDateString();
        console.log('🔐 Today\'s security code already exists');
      }
    }
  }

  if (!dbConnected) {
    console.error('Server starting WITHOUT database connection');
    console.error('Chat history and sync features will not work');
  }

  const rcConfigured = process.env.RINGCENTRAL_CLIENT_ID &&
    process.env.RINGCENTRAL_CLIENT_SECRET &&
    process.env.RINGCENTRAL_JWT;

  const azureConfigured = !!process.env.AZURE_STORAGE_CONNECTION_STRING;
  console.log(`☁️  Azure Storage: ${azureConfigured ? 'Configured' : 'NOT configured - attachments will not be saved'}`);

  if (rcConfigured) {
    const syncIntervalMs = parseInt(process.env.SYNC_INTERVAL_MS || '120000', 10); // 2 min while WS stabilizes

    console.log(`\n📅 RingCentral Sync Interval: ${syncIntervalMs}ms (${syncIntervalMs / 1000}s)`);

    setTimeout(() => {
      console.log('🚀 Running initial RingCentral sync...');
      syncRingCentralMessages();
    }, 5000);

    // ⚡ Start instant push notifications — delay to avoid rate limit on startup
    setTimeout(startRingCentralWebSocket, 15000);

      setInterval(async () => {
      await syncRingCentralMessages();
    }, syncIntervalMs);

    // Calls have no instant-push equivalent to the SMS WebSocket filter, so
    // polling is the only option. 60s keeps missed calls near RC's own ~30s
    // call-log write delay. Voicemails stay slower — they land after the
    // call anyway and each new one costs an audio download.
    let callSyncRunning = false;
    setInterval(async () => {
      if (callSyncRunning) return;
      if (rateLimitedUntil && Date.now() < rateLimitedUntil) return;
      callSyncRunning = true;
      try {
        await syncMissedCalls();
      } catch (e) {
        console.error('❌ Missed call timer error:', e.message);
      } finally {
        callSyncRunning = false;
      }
    }, 60 * 1000);

    // Faxes poll on their own cadence. 2 minutes keeps outbound status
    // (Queued → Delivered) reasonably live without another audio-sized
    // download on every cycle.
    let faxSyncRunning = false;
    setInterval(async () => {
      if (faxSyncRunning) return;
      if (rateLimitedUntil && Date.now() < rateLimitedUntil) return;
      faxSyncRunning = true;
      try {
        await syncFaxes();
      } catch (e) {
        console.error('❌ Fax timer error:', e.message);
      } finally {
        faxSyncRunning = false;
      }
    }, 2 * 60 * 1000);
    setTimeout(() => syncFaxes().catch(() => {}), 20000);

    let vmSyncRunning = false;
    setInterval(async () => {
      if (vmSyncRunning) return;
      if (rateLimitedUntil && Date.now() < rateLimitedUntil) return;
      vmSyncRunning = true;
      try {
        await syncVoicemails();
      } catch (e) {
        console.error('❌ Voicemail timer error:', e.message);
      } finally {
        vmSyncRunning = false;
      }
    }, 5 * 60 * 1000);

    const updateNextSyncTime = () => {
      nextSyncTime = new Date(Date.now() + syncIntervalMs).toISOString();
    };
    updateNextSyncTime();
    setInterval(updateNextSyncTime, syncIntervalMs);

    console.log('✅ RingCentral sync scheduled\n');
  } else {
    console.log('\n⚠️  RingCentral not configured - sync disabled');
    console.log('   Set RINGCENTRAL_CLIENT_ID, RINGCENTRAL_CLIENT_SECRET, RINGCENTRAL_JWT to enable\n');
  }
}

startServer();


// ================================================
// SOCKET.IO HANDLERS (ALL ORIGINAL HANDLERS PRESERVED)
// ================================================
const activeSessions = new Map();
const adminSockets = new Set();
const agentWaitTimers = new Map();
// An agent refreshing or navigating gets a new socket.id. Hold their claim
// open briefly instead of unclaiming the chat the moment the socket drops.
const adminReconnectTimers = new Map();
const ADMIN_RECONNECT_GRACE_MS = 90 * 1000;

// Send SMS notification when no agent connects
async function sendNoAgentNotification(session) {
  try {
    const message = `URGENT: Customer ${session.userName} (${session.userPhone}) has been waiting for 5 minutes without an agent response. Live chat needs attention!`;
    const encodedMessage = encodeURIComponent(message);
    const toNumber = '+19727486404';
    const smsUrl = `https://astraldbapi.herokuapp.com/message_send_link/?message=${encodedMessage}&To=${toNumber}`;

    await fetch(smsUrl);
    console.log('Sent no-agent notification SMS for:', session.userName);
  } catch (error) {
    console.error('Failed to send SMS notification:', error);
  }
}

// Save chat history to MongoDB
async function saveChatHistory(session) {
  if (!liveChatHistoryCollection) return;

  try {
    await liveChatHistoryCollection.updateOne(
      { userId: session.userId },
      {
        $set: {
          userId: session.userId,
          userName: session.userName,
          userPhone: session.userPhone,
          conversationHistory: session.conversationHistory,
          hasAgent: session.hasAgent,
          agentName: session.agentName,
          joinedAt: session.joinedAt,
          lastSeen: session.lastSeen,
          isActive: session.isActive,
          customerEnded: session.customerEnded || false,
          adminEnded: session.adminEnded || false,
          endedAt: session.endedAt || null,
          notes: session.notes || null,
          updatedAt: new Date().toISOString()
        }
      },
      { upsert: true }
    );
  } catch (error) {
    console.error('Error saving to MongoDB:', error);
  }
}

// Load chat history from MongoDB
async function loadChatHistory(userId) {
  if (!liveChatHistoryCollection) return null;

  try {
    return await liveChatHistoryCollection.findOne({ userId });
  } catch (error) {
    console.error('Error loading from MongoDB:', error);
    return null;
  }
}

app.post('/disable-todays-links', async (req, res) => {
  try {
    console.log('📱 Manual disable triggered');
    const result = await disableTodaysPaymentLinks();
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/check-links-to-disable', async (req, res) => {
  try {
    if (!paymentLinksCollection) {
      return res.status(500).json({ error: 'Database not connected' });
    }

    const now = new Date();
    const cstTime = new Date(now.toLocaleString('en-US', { timeZone: 'America/Chicago' }));

    const startOfToday = new Date(cstTime);
    startOfToday.setHours(0, 0, 0, 0);

    const endOfToday = new Date(cstTime);
    endOfToday.setHours(23, 59, 59, 999);

    const linksToDisable = await paymentLinksCollection.find({
      linkType: 'payment',
      disabled: { $ne: true }
    }).toArray();

    res.json({
      count: linksToDisable.length,
      date: cstTime.toLocaleDateString(),
      time: cstTime.toLocaleTimeString(),
      links: linksToDisable.map(l => ({
        id: l._id.toString(),
        amount: (l.amount / 100).toFixed(2),
        phone: l.customerPhone,
        description: l.description,
        link: l.generatedLink,
        createdAt: l.createdAt
      }))
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/verify-security-code', async (req, res) => {
  try {
    if (!securityCodeCollection) {
      return res.status(500).json({ error: 'Database not connected' });
    }

    const { code } = req.body;
    if (!code) {
      return res.json({ valid: false, error: 'No code provided' });
    }

    const activeCode = await securityCodeCollection.findOne({ type: 'daily_code' });

    if (!activeCode) {
      return res.json({ valid: false, error: 'No active code found' });
    }

    const isValid = activeCode.code === code;
    return res.json({ valid: isValid });
  } catch (error) {
    return res.status(500).json({ valid: false, error: error.message });
  }
});


// Test hook: emails today's existing code to the email_N recipients.
// Does NOT generate a new code and does NOT send SMS.
app.get('/test-security-email', async (req, res) => {
  try {
    if (!securityCodeCollection) {
      return res.status(500).json({ error: 'Database not connected' });
    }

    const activeCode = await securityCodeCollection.findOne({ type: 'daily_code' });
    if (!activeCode?.code) {
      return res.status(404).json({ error: 'No active code found' });
    }

    const emails = await getSecurityCodeEmailRecipients();
    if (emails.length === 0) {
      return res.json({ sent: 0, recipients: [], note: 'No email_N fields on the admin_code_daily doc' });
    }

    const result = await sendSecurityCodeEmails(activeCode.code, emails);
    console.log(`📧 TEST security email: ${result.sent}/${emails.length} sent`);
    res.json({ recipients: emails, ...result });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/trigger-scheduled', async (req, res) => {
  console.log('📅 Manual scheduled messages trigger');
  processScheduledMessages();
  res.json({ success: true });
});

app.get('/fax-status', async (req, res) => {
  try {
    if (!faxesCollection) return res.status(500).json({ error: 'DB not connected' });
    const [total, inbound, unread, newest] = await Promise.all([
      faxesCollection.countDocuments(),
      faxesCollection.countDocuments({ direction: 'Inbound' }),
      faxesCollection.countDocuments({ direction: 'Inbound', readStatus: 'Unread' }),
      faxesCollection.find().sort({ creationTime: -1 }).limit(1).toArray(),
    ]);
    const missingDocs = await faxesCollection.countDocuments({ attachments: { $size: 0 } });
    res.json({
      total, inbound, unread, missingDocs,
      newest: newest[0]?.creationTime || null,
      lastSync: lastFaxSyncTime || null,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/scheduled-status', async (req, res) => {
  try {
    if (!scheduleCollection) return res.status(500).json({ error: 'DB not connected' });
    const [pending, sent, failed, processing] = await Promise.all([
      scheduleCollection.countDocuments({ status: 'pending' }),
      scheduleCollection.countDocuments({ status: 'sent' }),
      scheduleCollection.countDocuments({ status: 'failed' }),
      scheduleCollection.countDocuments({ status: 'processing' }),
    ]);
    res.json({ pending, sent, failed, processing, isProcessing: isProcessingScheduled });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ================================================
// AFTER-HOURS CLAIM AUTO-REPLY TRIGGER
// The Next.js route owns all the logic (hours, AI, sending). This just
// decides WHEN to call it: ~20s after an inbound SMS, plus a 3-min sweep.
// The lock guarantees two runs never overlap, so nothing is sent twice.
// ================================================
let claimCheckRunning = false;
let claimCheckQueued = false;
let claimCheckTimer = null;

async function runClaimAutoReplyCheck() {
  if (claimCheckRunning) {
    claimCheckQueued = true; // run once more when the current one finishes
    return;
  }
  claimCheckRunning = true;
  try {
    const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.texaspremiumins.com';
    const res = await fetch(`${appUrl}/api/messages/claim-autoreply`, {
      headers: process.env.CRON_SECRET
        ? { Authorization: `Bearer ${process.env.CRON_SECRET}` }
        : {},
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error(`❌ Claim auto-reply: HTTP ${res.status}`, data.error || '');
    } else if (data.checked > 0) {
      console.log(
        `🚨 Claim auto-reply: checked ${data.checked}, sent ${data.sent}${data.dryRun ? ' (DRY RUN)' : ''}`,
      );
    }
  } catch (err) {
    console.error('❌ Claim auto-reply trigger failed:', err.message);
  } finally {
    claimCheckRunning = false;
    if (claimCheckQueued) {
      claimCheckQueued = false;
      setTimeout(runClaimAutoReplyCheck, 2000);
    }
  }
}

// Called on every inbound SMS. Each new text restarts the wait, so
// "Hey" / "had an accident" / "call me" is judged as one conversation.
function requestClaimCheck(delayMs = 20000) {
  if (claimCheckTimer) clearTimeout(claimCheckTimer);
  claimCheckTimer = setTimeout(() => {
    claimCheckTimer = null;
    runClaimAutoReplyCheck();
  }, delayMs);
}

// ================================================
// ADMIN NOTIFICATION FAN-OUT
// One room, one event shape. `section` maps to an admin route so the
// sidebar can put the dot on the right item.
// ================================================
function pushAdminNotification({ section, title, body, eventId }) {
  if (!section) return null;
  const payload = {
    section,
    title: title || 'New activity',
    body: body || '',
    eventId:
      eventId ||
      `${section}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: new Date().toISOString(),
  };
  io.to('admin-notifications').emit('admin-notification', payload);
  return payload;
}

// Called by /api/fax/send so an open fax page updates without waiting 2 min
app.post('/notify/fax', (req, res) => {
  try {
    const { faxId } = req.body || {};
    io.to('fax-admins').emit('newFax', { faxId, direction: 'Outbound' });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/notify/admin', (req, res) => {
  try {
    const { section, title, body, eventId } = req.body || {};
    if (!section) return res.status(400).json({ error: 'section required' });
    pushAdminNotification({ section, title, body, eventId });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

io.on('connection', (socket) => {
  console.log('Client connected:', socket.id, 'at', new Date().toISOString());

  // Allow clients to join RingCentral conversation rooms
  socket.on('join-conversation', ({ phoneNumber, conversationId }) => {
    const roomId = conversationId || phoneNumber;
    if (roomId) {
      socket.join(`conversation:${roomId}`);
      console.log(`Socket ${socket.id} joined conversation:${roomId}`);
    }
  });

  socket.on('leave-conversation', ({ phoneNumber, conversationId }) => {
    const roomId = conversationId || phoneNumber;
    if (roomId) {
      socket.leave(`conversation:${roomId}`);
      console.log(`Socket ${socket.id} left conversation:${roomId}`);
    }
  });

  // Global room for SMS notifications — independent of which conversation
  // is currently open, so agents get notified no matter what they're doing
  socket.on('join-sms-admin-room', () => {
    socket.join('sms-admins');
    console.log(`Socket ${socket.id} joined sms-admins room`);
  });

  // Global notification feed — independent of which admin page is open
  socket.on('join-admin-notifications', () => {
    socket.join('admin-notifications');
  });

  socket.on('join-fax-admin-room', () => {
    socket.join('fax-admins');
  });

  socket.on('admin-join', async ({ adminName } = {}) => {
    adminSockets.add(socket.id);
    socket.join('admins');
    socket.data.adminName = adminName || null;
    console.log('Admin joined:', socket.id, adminName || '(unnamed)');

    if (adminName) {
      const pending = adminReconnectTimers.get(adminName);
      if (pending) {
        clearTimeout(pending);
        adminReconnectTimers.delete(adminName);
        console.log(`♻️ ${adminName} reconnected in time — claims preserved`);
      }
      // Re-attach this admin to every chat they still hold
      for (const [userId, session] of activeSessions.entries()) {
        if (session.hasAgent && session.agentName === adminName) {
          session.agentSocketId = socket.id;
          socket.join(`customer-${userId}`);
        }
      }
    }

    const activeSessionsArray = Array.from(activeSessions.values());

    let recentChats = [];
    if (liveChatHistoryCollection) {
      try {
        recentChats = await liveChatHistoryCollection
          .find()
          .sort({ lastSeen: -1 })
          .limit(20)
          .toArray();
      } catch (error) {
        console.error('Error loading recent chats:', error);
      }
    }

    const activeUserIds = new Set(activeSessionsArray.map(s => s.userId));
    const historicalChats = recentChats.filter(chat => !activeUserIds.has(chat.userId));

    const allSessions = [...activeSessionsArray, ...historicalChats];

    let totalChats = allSessions.length;
    if (liveChatHistoryCollection) {
      try {
        totalChats = await liveChatHistoryCollection.countDocuments();
      } catch {
        /* fall back to what we loaded */
      }
    }

    socket.emit('active-sessions', allSessions);
    socket.emit('chats-total', {
      total: totalChats,
      hasMore: recentChats.length >= 20,
    });
    socket.emit('admin-connected', { success: true });
  });

  socket.on('load-more-chats', async ({ skip = 0, limit = 20 }) => {
    if (!liveChatHistoryCollection) {
      socket.emit('more-chats', { chats: [], hasMore: false });
      return;
    }

    try {
      const chats = await liveChatHistoryCollection
        .find()
        .sort({ lastSeen: -1 })
        .skip(skip)
        .limit(limit)
        .toArray();

      const totalCount = await liveChatHistoryCollection.countDocuments();
      const hasMore = (skip + limit) < totalCount;

      socket.emit('more-chats', { chats, hasMore, total: totalCount });
      console.log(`Loaded ${chats.length} more chats (skip: ${skip})`);
    } catch (error) {
      console.error('Error loading more chats:', error);
      socket.emit('more-chats', { chats: [], hasMore: false });
    }
  });

  socket.on('admin-delete-chat', async ({ userId, adminName }) => {
    try {
      console.log(`Admin ${adminName} requesting deletion of chat ${userId}`);

      if (!db || !liveChatHistoryCollection) {
        console.error('Database not available');
        socket.emit('delete-error', {
          message: 'Database connection not available. Please try again.'
        });
        return;
      }

      const chatToDelete = await liveChatHistoryCollection.findOne({ userId: userId });

      if (!chatToDelete) {
        console.log(`No chat found in database for user ${userId}`);
        socket.emit('delete-error', {
          message: 'Chat not found in database.'
        });
        return;
      }

      if (deletedChatsCollection) {
        const deletedRecord = {
          ...chatToDelete,
          deletedBy: adminName,
          deletedAt: new Date().toISOString(),
          originalChatId: chatToDelete._id,
          messageCount: chatToDelete.conversationHistory?.length || 0,
          chatDuration: calculateChatDuration(chatToDelete.joinedAt, chatToDelete.lastSeen),
        };

        await deletedChatsCollection.insertOne(deletedRecord);
        console.log(`Saved deleted chat to history: ${userId}`);
      }

      const result = await liveChatHistoryCollection.deleteOne({ userId: userId });

      if (result.deletedCount > 0) {
        console.log(`Chat deleted from active chats for user ${userId}`);

        activeSessions.delete(userId);

        const timer = agentWaitTimers.get(userId);
        if (timer) {
          clearTimeout(timer);
          agentWaitTimers.delete(userId);
        }

        io.to('admins').emit('chat-deleted', {
          userId,
          deletedBy: adminName
        });

        io.to(`customer-${userId}`).emit('session-ended', {
          message: 'This chat session has been closed by an administrator.'
        });

        console.log(`All deletion notifications sent for ${userId}`);
      }
    } catch (error) {
      console.error('Error during chat deletion:', error);
      socket.emit('delete-error', {
        message: `Failed to delete chat: ${error.message}`,
        error: error.message
      });
    }
  });

  function calculateChatDuration(joinedAt, lastSeen) {
    try {
      const start = new Date(joinedAt);
      const end = new Date(lastSeen || new Date());
      const durationMs = end.getTime() - start.getTime();
      const minutes = Math.floor(durationMs / 60000);

      if (minutes < 1) return "< 1 min";
      if (minutes >= 60) {
        const hours = Math.floor(minutes / 60);
        const remainingMins = minutes % 60;
        return remainingMins > 0 ? `${hours}h ${remainingMins}m` : `${hours}h`;
      }
      return `${minutes} min`;
    } catch (error) {
      return "Unknown";
    }
  }

  socket.on('get-deleted-chats', async ({ skip = 0, limit = 20 }) => {
    if (!deletedChatsCollection) {
      socket.emit('deleted-chats-response', { chats: [], hasMore: false, total: 0 });
      return;
    }

    try {
      const deletedChats = await deletedChatsCollection
        .find()
        .sort({ deletedAt: -1 })
        .skip(skip)
        .limit(limit)
        .toArray();

      const totalCount = await deletedChatsCollection.countDocuments();
      const hasMore = (skip + limit) < totalCount;

      socket.emit('deleted-chats-response', {
        chats: deletedChats,
        hasMore,
        total: totalCount
      });

      console.log(`Sent ${deletedChats.length} deleted chats to admin`);
    } catch (error) {
      console.error('Error loading deleted chats:', error);
      socket.emit('deleted-chats-response', { chats: [], hasMore: false, total: 0 });
    }
  });

  socket.on('restore-deleted-chat', async ({ deletedChatId, adminName }) => {
    if (!deletedChatsCollection || !liveChatHistoryCollection) {
      socket.emit('restore-error', { message: 'Database not available' });
      return;
    }

    try {
      const { ObjectId } = require('mongodb');

      let objectId;
      try {
        objectId = new ObjectId(deletedChatId);
      } catch (err) {
        socket.emit('restore-error', { message: 'Invalid chat ID format' });
        return;
      }

      const deletedChat = await deletedChatsCollection.findOne({ _id: objectId });

      if (!deletedChat) {
        console.log(`Deleted chat not found with ID: ${deletedChatId}`);
        socket.emit('restore-error', { message: 'Deleted chat not found' });
        return;
      }

      const { deletedBy, deletedAt, originalChatId, messageCount, chatDuration, _id, ...chatToRestore } = deletedChat;

      await liveChatHistoryCollection.insertOne({
        ...chatToRestore,
        restoredBy: adminName,
        restoredAt: new Date().toISOString(),
        isActive: false,
        customerEnded: false,
        adminEnded: false,
      });

      await deletedChatsCollection.deleteOne({ _id: objectId });

      socket.emit('restore-success', {
        message: 'Chat restored successfully',
        userId: chatToRestore.userId
      });

      io.to('admins').emit('chat-restored', { userId: chatToRestore.userId });

    } catch (error) {
      console.error('Error restoring chat:', error);
      socket.emit('restore-error', {
        message: `Failed to restore chat: ${error.message}`
      });
    }
  });

  socket.on('delete-message', async ({ messageId, userId }) => {
    try {
      if (!db || !liveChatHistoryCollection) {
        console.error('Database not available');
        socket.emit('delete-error', {
          message: 'Database connection not available. Please try again.'
        });
        return;
      }

      const result = await liveChatHistoryCollection.updateOne(
        { userId: userId },
        { $pull: { conversationHistory: { id: messageId } } }
      );

      if (result.modifiedCount > 0) {
        const session = activeSessions.get(userId);
        if (session) {
          session.conversationHistory = session.conversationHistory.filter(
            msg => msg.id !== messageId
          );
        }

        io.to(`customer-${userId}`).emit('message-deleted', { messageId });
        io.to('admins').emit('message-deleted', { messageId });

      } else {
        socket.emit('delete-error', {
          message: 'Message not found. It may have already been deleted.'
        });
      }
    } catch (err) {
      console.error('Error deleting message:', err);
      socket.emit('delete-error', {
        message: `Failed to delete message: ${err.message}`,
        error: err.message
      });
    }
  });

  socket.on('customer-join', async ({ userId, userName, userPhone, conversationHistory }) => {
    let sessionData = activeSessions.get(userId);

    if (sessionData) {
      sessionData.socketId = socket.id;
      sessionData.isActive = true;
      sessionData.lastSeen = new Date().toISOString();

      socket.emit('chat-history', sessionData.conversationHistory);
      io.to('admins').emit('customer-reconnected', sessionData);
    } else {
      const savedSession = await loadChatHistory(userId);

      if (savedSession && !savedSession.customerEnded && !savedSession.adminEnded) {
        sessionData = {
          ...savedSession,
          socketId: socket.id,
          isActive: true,
          lastSeen: new Date().toISOString()
        };
        socket.emit('chat-history', sessionData.conversationHistory);
      } else {
        sessionData = {
          userId,
          userName,
          userPhone,
          socketId: socket.id,
          joinedAt: new Date().toISOString(),
          lastSeen: new Date().toISOString(),
          isActive: true,
          hasAgent: false,
          conversationHistory: conversationHistory || []
        };
      }

      activeSessions.set(userId, sessionData);
      io.to('admins').emit('customer-joined', sessionData);
      pushAdminNotification({
        section: 'live-chat',
        title: 'New live chat',
        body: `${userName || 'A customer'} started a chat`,
        eventId: `chat-join-${userId}`,
      });

      const timer = setTimeout(() => {
        const session = activeSessions.get(userId);
        if (session && !session.hasAgent && session.isActive) {
          sendNoAgentNotification(session);
        }
      }, 5 * 60 * 1000);

      agentWaitTimers.set(userId, timer);
    }

    socket.join(`customer-${userId}`);
    await saveChatHistory(sessionData);
  });

  socket.on('admin-claim-customer', async ({ userId, adminName }) => {
    if (!adminName) {
      console.error(`❌ admin-claim-customer for ${userId} with no adminName — ignoring`);
      socket.emit('claim-error', { message: 'Missing admin name. Please log in again.' });
      return;
    }
    const session = activeSessions.get(userId);
    if (session && !session.hasAgent) {
      // Same agent coming back after a refresh — reattach quietly.
      const isReclaim = session.lastAgentName === adminName;
      const timer = agentWaitTimers.get(userId);
      if (timer) {
        clearTimeout(timer);
        agentWaitTimers.delete(userId);
      }

      session.hasAgent = true;
      session.agentName = adminName;
      session.agentSocketId = socket.id;
      session.claimedAt = new Date().toISOString();

      socket.join(`customer-${userId}`);

      session.lastAgentName = adminName;

      if (!isReclaim) {
        io.to(`customer-${userId}`).emit('agent-joined', {
          agentName: adminName,
          message: `${adminName} has joined the chat`
        });
      } else {
        // Update the customer's header without a new system bubble
        io.to(`customer-${userId}`).emit('agent-reattached', {
          agentName: adminName,
        });
        console.log(`♻️ ${adminName} reattached to ${userId} (no join notice)`);
      }

      io.to('admins').emit('session-updated', session);
      await saveChatHistory(session);
    }
  });

  socket.on('customer-message', async ({ userId, userName, content, fileUrl, fileName }) => {
    const session = activeSessions.get(userId);
    if (session) {
      session.lastSeen = new Date().toISOString();

      const message = {
        id: `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
        userId,
        userName,
        content,
        fileUrl: fileUrl || null,
        fileName: fileName || null,
        isAdmin: false,
        timestamp: new Date().toISOString()
      };

      session.conversationHistory.push(message);

      io.to(`customer-${userId}`).emit('new-message', message);
      io.to('admins').emit('customer-message-notification', { userId, userName, message });
      pushAdminNotification({
        section: 'live-chat',
        title: `Message from ${userName || 'customer'}`,
        body: (content || '').slice(0, 60),
        eventId: `chat-msg-${message.id}`,
      });

      await saveChatHistory(session);
    }
  });

  socket.on('admin-message', async ({ userId, agentName, content, fileUrl, fileName }) => {
    const session = activeSessions.get(userId);
    if (session) {
      const message = {
        id: `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
        userId,
        userName: agentName,
        content,
        fileUrl: fileUrl || null,
        fileName: fileName || null,
        isAdmin: true,
        timestamp: new Date().toISOString(),
        read: false
      };

      session.conversationHistory.push(message);

      io.to(`customer-${userId}`).emit('new-message', message);
      io.to('admins').emit('admin-message-sent', { userId, message });

      await saveChatHistory(session);
    }
  });

    socket.on('save-session-notes', async ({ userId, notes, adminName }) => {
    try {
      if (!liveChatHistoryCollection) {
        socket.emit('notes-error', { message: 'Database not available' });
        return;
      }

      const session = activeSessions.get(userId);
      if (session) {
        // In memory + upsert the whole session (saveChatHistory now writes notes)
        session.notes = notes;
        await saveChatHistory(session);
      } else {
        // Historical chat — no live session to update
        await liveChatHistoryCollection.updateOne(
          { userId },
          {
            $set: {
              notes,
              notesUpdatedBy: adminName,
              notesUpdatedAt: new Date().toISOString(),
            },
          },
        );
      }

      io.to('admins').emit('session-notes-saved', { userId, notes });
      console.log(`📝 Notes saved for ${userId} by ${adminName}`);
    } catch (error) {
      console.error('Error saving session notes:', error);
      socket.emit('notes-error', { message: error.message });
    }
  });

  socket.on('admin-typing', ({ userId, isTyping, agentName }) => {
    io.to(`customer-${userId}`).emit('admin-typing-indicator', { isTyping, agentName });
  });

  socket.on('customer-typing', ({ userId, isTyping }) => {
    if (!userId) {
      console.error('❌ customer-typing with no userId — indicator dropped');
      return;
    }
    io.to('admins').emit('customer-typing-indicator', { userId, isTyping });
  });

  socket.on('end-session', async ({ userId }) => {
    const session = activeSessions.get(userId);
    if (session) {
      session.isActive = false;
      session.adminEnded = true;
      session.endedAt = new Date().toISOString();

      io.to(`customer-${userId}`).emit('session-ended', {
        message: `${session.agentName} has ended the chat session. Thank you for contacting us!`
      });

      io.to('admins').emit('session-ended', { userId });

      const timer = agentWaitTimers.get(userId);
      if (timer) {
        clearTimeout(timer);
        agentWaitTimers.delete(userId);
      }

      await saveChatHistory(session);
      setTimeout(() => activeSessions.delete(userId), 30 * 60 * 1000);
    }
  });

  socket.on('customer-end-session', async ({ userId }) => {
    const session = activeSessions.get(userId);
    if (session) {
      session.isActive = false;
      session.customerEnded = true;
      session.endedAt = new Date().toISOString();

      const endNotice = {
        id: `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
        userId,
        userName: session.userName,
        content: `${session.userName} has ended the chat session.`,
        isAdmin: false,
        system: true,
        timestamp: new Date().toISOString(),
      };
      // Into history so it survives a refresh, same as any other message.
      session.conversationHistory.push(endNotice);

      io.to('admins').emit('customer-ended-session', {
        userId,
        userName: session.userName,
        message: endNotice.content,
        endNotice,
      });

      // Deliberately NOT emitting 'session-ended' here — the admin dashboard
      // treats that as "admin ended it" and clears the open transcript, which
      // wiped the notice we just sent.

      const timer = agentWaitTimers.get(userId);
      if (timer) {
        clearTimeout(timer);
        agentWaitTimers.delete(userId);
      }

      await saveChatHistory(session);
      setTimeout(() => activeSessions.delete(userId), 30 * 60 * 1000);

      socket.emit('session-end-confirmed');
    }
  });

  socket.on('disconnect', async (reason) => {
    console.log('Client disconnected:', socket.id, 'Reason:', reason);

    if (adminSockets.has(socket.id)) {
      adminSockets.delete(socket.id);
      const adminName = socket.data?.adminName || null;
      const orphaned = [];

      for (const [userId, session] of activeSessions.entries()) {
        if (session.agentSocketId === socket.id) {
          session.agentSocketId = null; // claim held, socket gone
          orphaned.push(userId);
        }
      }

      if (orphaned.length > 0) {
        const timer = setTimeout(async () => {
          if (adminName) adminReconnectTimers.delete(adminName);
          for (const userId of orphaned) {
            const session = activeSessions.get(userId);
            if (!session || session.agentSocketId) continue; // they came back
            session.hasAgent = false;
            delete session.agentName;
            delete session.agentSocketId;

            io.to('admins').emit('session-updated', session);
            io.to(`customer-${userId}`).emit('agent-left', {
              message: 'Agent has disconnected',
            });
            await saveChatHistory(session);
          }
        }, ADMIN_RECONNECT_GRACE_MS);

        if (adminName) {
          const existing = adminReconnectTimers.get(adminName);
          if (existing) clearTimeout(existing);
          adminReconnectTimers.set(adminName, timer);
        }
      }
    }

    for (const [userId, session] of activeSessions.entries()) {
      if (session.socketId === socket.id) {
        session.isActive = false;
        session.lastSeen = new Date().toISOString();
        io.to('admins').emit('customer-disconnected', { userId, session });
        await saveChatHistory(session);
      }
    }
  });

  socket.on('error', (error) => {
    console.error('Socket error:', error);
  });
});

// Cleanup inactive sessions every 5 minutes
setInterval(async () => {
  const now = new Date();
  for (const [userId, session] of activeSessions.entries()) {
    const lastSeen = new Date(session.lastSeen);
    const minutesInactive = (now - lastSeen) / (1000 * 60);

    if (minutesInactive > 120) {
      await saveChatHistory(session);
      activeSessions.delete(userId);

      const timer = agentWaitTimers.get(userId);
      if (timer) {
        clearTimeout(timer);
        agentWaitTimers.delete(userId);
      }
    }
  }
}, 5 * 60 * 1000);

io.engine.on('connection_error', (err) => {
  console.error('Connection error:', err);
});

const PORT = process.env.PORT || 3001;
httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`WebSocket server running on port ${PORT}`);
  console.log(`RingCentral real-time endpoint: POST /notify/ringcentral`);
  console.log(`Health check: GET /health`);
  console.log(`Manual sync trigger: POST /trigger-sync`);
  console.log(`🧹 Cleanup endpoint: POST /cleanup-duplicates`);
  console.log(`Server ready at ${new Date().toISOString()}`);
  console.log(`Manual disable links: POST /disable-todays-links`);
  console.log(`Check links status: GET /check-links-to-disable`);
});