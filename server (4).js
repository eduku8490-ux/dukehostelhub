const express = require('express');
const path = require('path');
const crypto = require('crypto');
const admin = require('firebase-admin');

const app = express();
app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 10000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const PAYSTACK_PUBLIC_KEY = process.env.PAYSTACK_PUBLIC_KEY || '';
const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY || '';
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || '';
const FIREBASE_CONFIG = process.env.FIREBASE_CONFIG || '';
const FIREBASE_SERVICE_ACCOUNT = process.env.FIREBASE_SERVICE_ACCOUNT || '';

let db = null;
let firebaseReady = false;
let firebaseError = null;

function initFirebase() {
  if (!FIREBASE_SERVICE_ACCOUNT) {
    firebaseError = 'FIREBASE_SERVICE_ACCOUNT environment variable is not set.';
    console.warn('[Firebase]', firebaseError);
    return;
  }
  try {
    const serviceAccount = JSON.parse(FIREBASE_SERVICE_ACCOUNT);
    if (!admin.apps.length) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount)
      });
    }
    db = admin.firestore();
    firebaseReady = true;
    console.log('[Firebase] Initialized Firestore successfully.');
  } catch (err) {
    firebaseError = err.message;
    console.error('[Firebase] Initialization error:', err.message);
  }
}
initFirebase();

function hashPin(pin) {
  return crypto.createHash('sha256').update(String(pin).trim()).digest('hex');
}

function safePrice(val) {
  const n = Number(String(val ?? '').replace(/[^0-9.]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

function normalizePhone(raw) {
  return String(raw || '').replace(/\D/g, '');
}

function stripCaretaker(docData, id) {
  const { caretakerPhone, managerPhone, managerPinHash, ...safe } = docData || {};
  return {
    id,
    ...safe,
    price: safePrice(safe.price),
    unlockCount: Number(safe.unlockCount) || 0,
    available: safe.available !== false,
    amenities: Array.isArray(safe.amenities) ? safe.amenities : [],
    photos: Array.isArray(safe.photos) ? safe.photos : []
  };
}

async function cleanListingWithAI(rawTitle, existingAmenities) {
  const fallback = {
    title: String(rawTitle || 'Verified Hostel').trim().slice(0, 60),
    amenities: Array.isArray(existingAmenities) ? existingAmenities : []
  };
  if (!OPENROUTER_API_KEY) return fallback;

  try {
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${OPENROUTER_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: 'openai/gpt-4o-mini',
        temperature: 0.2,
        messages: [
          {
            role: 'system',
            content: 'Clean up messy student hostel titles in Ghana into a concise hostel name (2-5 words, no trailing descriptions or typos like 2/47). Extract amenity tags into a short JSON array. Respond strictly with valid JSON: {"title":"...","amenities":["..."]}'
          },
          {
            role: 'user',
            content: JSON.stringify({ rawTitle, existingAmenities: fallback.amenities })
          }
        ]
      })
    });
    if (!res.ok) return fallback;
    const data = await res.json();
    const text = data.choices?.[0]?.message?.content || '';
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return fallback;
    const parsed = JSON.parse(match[0]);
    const mergedAmenities = Array.from(new Set([
      ...fallback.amenities,
      ...(Array.isArray(parsed.amenities) ? parsed.amenities.map(a => String(a).trim()).filter(Boolean) : [])
    ])).slice(0, 8);
    return {
      title: String(parsed.title || fallback.title).trim().slice(0, 60),
      amenities: mergedAmenities
    };
  } catch {
    return fallback;
  }
}

app.get('/api/health', async (req, res) => {
  if (!firebaseReady || !db) {
    return res.status(503).json({
      ok: false,
      firebase: false,
      error: firebaseError || 'Firestore not initialized'
    });
  }
  try {
    const snap = await db.collection('hostels').limit(1).get();
    return res.json({
      ok: true,
      firebase: true,
      sampleCount: snap.size
    });
  } catch (err) {
    return res.status(503).json({
      ok: false,
      firebase: false,
      error: err.message
    });
  }
});

app.get('/api/config', (req, res) => {
  let firebaseConfig = null;
  if (FIREBASE_CONFIG) {
    try {
      firebaseConfig = JSON.parse(FIREBASE_CONFIG);
    } catch {
      firebaseConfig = null;
    }
  }
  res.json({
    paystackPublicKey: PAYSTACK_PUBLIC_KEY,
    firebaseConfig,
    firebaseReady
  });
});

app.get('/api/hostels', async (req, res) => {
  if (!firebaseReady || !db) {
    return res.status(503).json({ error: firebaseError || 'Firestore not connected', hostels: [] });
  }
  try {
    const snap = await db.collection('hostels').where('status', '==', 'verified').get();
    const hostels = snap.docs
      .map(d => stripCaretaker(d.data(), d.id))
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    res.json({ hostels });
  } catch (err) {
    res.status(500).json({ error: err.message, hostels: [] });
  }
});

app.post('/api/ai-match', async (req, res) => {
  if (!firebaseReady || !db) {
    return res.status(503).json({ error: 'Firestore not connected', matches: [] });
  }
  try {
    const { campus, maxBudget, roomType, priorities } = req.body || {};
    const budget = safePrice(maxBudget);
    const snap = await db.collection('hostels').where('status', '==', 'verified').get();
    let pool = snap.docs
      .map(d => stripCaretaker(d.data(), d.id))
      .filter(h => h.available !== false);

    if (campus && campus !== 'ALL') {
      pool = pool.filter(h => String(h.campus || '').toLowerCase() === String(campus).toLowerCase());
    }
    if (budget > 0) {
      pool = pool.filter(h => h.price > 0 && h.price <= budget);
    }
    if (roomType && roomType !== 'ALL') {
      pool = pool.filter(h => String(h.roomType || '').toLowerCase() === String(roomType).toLowerCase());
    }

    if (!pool.length) {
      return res.json({ matches: [] });
    }

    if (!OPENROUTER_API_KEY) {
      return res.json({ matches: pool.slice(0, 5) });
    }

    const summaryPool = pool.map(h => ({
      id: h.id,
      name: h.name,
      campus: h.campus,
      landmark: h.landmark,
      roomType: h.roomType,
      price: h.price,
      amenities: h.amenities
    }));

    const aiRes = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${OPENROUTER_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: 'openai/gpt-4o-mini',
        temperature: 0.2,
        messages: [
          {
            role: 'system',
            content: 'Rank the best student hostels from the provided list based on budget, room preference, and priorities. Return strictly a JSON array of hostel IDs in ranked order, e.g. ["id1","id2"].'
          },
          {
            role: 'user',
            content: JSON.stringify({ campus, maxBudget: budget, roomType, priorities, hostels: summaryPool })
          }
        ]
      })
    });

    if (!aiRes.ok) {
      return res.json({ matches: pool.slice(0, 5) });
    }
    const aiData = await aiRes.json();
    const content = aiData.choices?.[0]?.message?.content || '';
    const arrMatch = content.match(/\[[\s\S]*\]/);
    if (!arrMatch) {
      return res.json({ matches: pool.slice(0, 5) });
    }
    const ids = JSON.parse(arrMatch[0]);
    const byId = new Map(pool.map(h => [h.id, h]));
    const ranked = ids.map(id => byId.get(id)).filter(Boolean);
    const remaining = pool.filter(h => !ids.includes(h.id));
    res.json({ matches: [...ranked, ...remaining].slice(0, 5) });
  } catch (err) {
    res.status(500).json({ error: err.message, matches: [] });
  }
});

app.post('/api/verify-payment', async (req, res) => {
  if (!firebaseReady || !db) {
    return res.status(503).json({ error: 'Firestore not connected' });
  }
  if (!PAYSTACK_SECRET_KEY) {
    return res.status(500).json({ error: 'PAYSTACK_SECRET_KEY is not configured on the server.' });
  }
  try {
    const { reference, hostelId, email } = req.body || {};
    if (!reference || !hostelId) {
      return res.status(400).json({ error: 'Missing payment reference or hostel ID.' });
    }

    const psRes = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
      headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` }
    });
    const psData = await psRes.json();
    if (!psData.status || psData.data?.status !== 'success' || Number(psData.data?.amount) < 2000) {
      return res.status(400).json({ error: 'Payment could not be verified with Paystack.' });
    }

    const hostelRef = db.collection('hostels').doc(hostelId);
    const hostelDoc = await hostelRef.get();
    if (!hostelDoc.exists) {
      return res.status(404).json({ error: 'Hostel not found.' });
    }
    const h = hostelDoc.data();

    const receiptRef = db.collection('receipts').doc(reference);
    const existingReceipt = await receiptRef.get();
    if (!existingReceipt.exists) {
      await receiptRef.set({
        reference,
        hostelId,
        hostelName: h.name || '',
        campus: h.campus || '',
        email: email || psData.data?.customer?.email || '',
        amountGhs: 20,
        createdAt: Date.now()
      });
      await hostelRef.update({
        unlockCount: admin.firestore.FieldValue.increment(1)
      });
    }

    res.json({
      verified: true,
      reference,
      caretakerName: h.managerName || 'Caretaker',
      caretakerPhone: h.caretakerPhone || '',
      hostelName: h.name || '',
      campus: h.campus || ''
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/hostels', async (req, res) => {
  if (!firebaseReady || !db) {
    return res.status(503).json({ error: 'Firestore not connected' });
  }
  try {
    const {
      managerName,
      managerRole,
      caretakerPhone,
      managerPin,
      name,
      campus,
      landmark,
      roomType,
      price,
      amenities,
      photos
    } = req.body || {};

    const phone = normalizePhone(caretakerPhone);
    if (!managerName || !phone || !/^\d{4}$/.test(String(managerPin || '').trim()) || !name || !campus) {
      return res.status(400).json({ error: 'Please fill in all required fields including a 4-digit PIN.' });
    }

    const pinHash = hashPin(managerPin);
    const managerRef = db.collection('managers').doc(phone);
    const managerDoc = await managerRef.get();

    let trustedAutoVerify = false;
    if (managerDoc.exists) {
      const m = managerDoc.data();
      if (m.pinHash !== pinHash) {
        return res.status(403).json({ error: 'That WhatsApp number is already registered with a different 4-digit PIN.' });
      }
      trustedAutoVerify = m.trustedAutoVerify === true;
    } else {
      await managerRef.set({
        phone,
        name: String(managerName).trim(),
        role: String(managerRole || 'Hostel Owner').trim(),
        pinHash,
        trustedAutoVerify: false,
        createdAt: Date.now()
      });
    }

    const cleaned = await cleanListingWithAI(name, amenities);
    const status = trustedAutoVerify ? 'verified' : 'pending';

    const docRef = await db.collection('hostels').add({
      managerName: String(managerName).trim(),
      managerRole: String(managerRole || 'Hostel Owner').trim(),
      managerPhone: phone,
      caretakerPhone: phone,
      name: cleaned.title,
      rawName: String(name).trim(),
      campus: String(campus).trim(),
      landmark: String(landmark || 'Near Campus').trim(),
      roomType: String(roomType || '2-in-a-room').trim(),
      price: safePrice(price),
      amenities: cleaned.amenities,
      photos: Array.isArray(photos) ? photos.slice(0, 5) : [],
      status,
      available: true,
      unlockCount: 0,
      createdAt: Date.now()
    });

    res.json({
      id: docRef.id,
      status,
      name: cleaned.title,
      amenities: cleaned.amenities,
      trustedAutoVerify
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/manager/hostels', async (req, res) => {
  if (!firebaseReady || !db) {
    return res.status(503).json({ error: 'Firestore not connected' });
  }
  try {
    const phone = normalizePhone(req.body?.phone);
    const pin = String(req.body?.pin || '').trim();
    if (!phone || !/^\d{4}$/.test(pin)) {
      return res.status(400).json({ error: 'Enter your WhatsApp number and 4-digit PIN.' });
    }
    const managerDoc = await db.collection('managers').doc(phone).get();
    if (!managerDoc.exists || managerDoc.data().pinHash !== hashPin(pin)) {
      return res.status(401).json({ error: 'Invalid phone number or PIN.' });
    }
    const snap = await db.collection('hostels').where('managerPhone', '==', phone).get();
    const hostels = snap.docs.map(d => ({
      id: d.id,
      ...d.data(),
      price: safePrice(d.data().price),
      unlockCount: Number(d.data().unlockCount) || 0
    }));
    res.json({
      manager: { name: managerDoc.data().name, phone, trustedAutoVerify: !!managerDoc.data().trustedAutoVerify },
      hostels
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/manager/hostels/:id', async (req, res) => {
  if (!firebaseReady || !db) {
    return res.status(503).json({ error: 'Firestore not connected' });
  }
  try {
    const phone = normalizePhone(req.body?.phone);
    const pin = String(req.body?.pin || '').trim();
    const managerDoc = await db.collection('managers').doc(phone).get();
    if (!managerDoc.exists || managerDoc.data().pinHash !== hashPin(pin)) {
      return res.status(401).json({ error: 'Unauthorized.' });
    }
    const hostelRef = db.collection('hostels').doc(req.params.id);
    const hostelDoc = await hostelRef.get();
    if (!hostelDoc.exists || hostelDoc.data().managerPhone !== phone) {
      return res.status(404).json({ error: 'Hostel not found for this manager.' });
    }
    const updates = {};
    if (req.body.price !== undefined) updates.price = safePrice(req.body.price);
    if (typeof req.body.available === 'boolean') updates.available = req.body.available;
    await hostelRef.update(updates);
    res.json({ ok: true, updates });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/manager/hostels/:id', async (req, res) => {
  if (!firebaseReady || !db) {
    return res.status(503).json({ error: 'Firestore not connected' });
  }
  try {
    const phone = normalizePhone(req.body?.phone);
    const pin = String(req.body?.pin || '').trim();
    const managerDoc = await db.collection('managers').doc(phone).get();
    if (!managerDoc.exists || managerDoc.data().pinHash !== hashPin(pin)) {
      return res.status(401).json({ error: 'Unauthorized.' });
    }
    const hostelRef = db.collection('hostels').doc(req.params.id);
    const hostelDoc = await hostelRef.get();
    if (!hostelDoc.exists || hostelDoc.data().managerPhone !== phone) {
      return res.status(404).json({ error: 'Hostel not found for this manager.' });
    }
    await hostelRef.delete();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function verifyAdmin(req, res) {
  const pw = req.headers['x-admin-password'] || req.body?.password || '';
  if (!ADMIN_PASSWORD || pw !== ADMIN_PASSWORD) {
    res.status(401).json({ error: 'Invalid admin password.' });
    return false;
  }
  return true;
}

app.get('/api/admin/overview', async (req, res) => {
  if (!verifyAdmin(req, res)) return;
  if (!firebaseReady || !db) {
    return res.status(503).json({ error: 'Firestore not connected' });
  }
  try {
    const [hostelsSnap, receiptsSnap] = await Promise.all([
      db.collection('hostels').get(),
      db.collection('receipts').get()
    ]);
    const hostels = hostelsSnap.docs.map(d => ({
      id: d.id,
      ...d.data(),
      price: safePrice(d.data().price),
      unlockCount: Number(d.data().unlockCount) || 0
    }));
    const pending = hostels.filter(h => h.status !== 'verified');
    const verified = hostels.filter(h => h.status === 'verified');
    const totalUnlocks = receiptsSnap.size;
    const totalRevenue = totalUnlocks * 20;
    res.json({ totalRevenue, totalUnlocks, pending, verified });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/approve/:id', async (req, res) => {
  if (!verifyAdmin(req, res)) return;
  if (!firebaseReady || !db) {
    return res.status(503).json({ error: 'Firestore not connected' });
  }
  try {
    const hostelRef = db.collection('hostels').doc(req.params.id);
    const doc = await hostelRef.get();
    if (!doc.exists) return res.status(404).json({ error: 'Hostel not found.' });
    const h = doc.data();
    await hostelRef.update({ status: 'verified' });
    if (h.managerPhone && req.body?.trustManager) {
      await db.collection('managers').doc(h.managerPhone).set({ trustedAutoVerify: true }, { merge: true });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/hostels/:id', async (req, res) => {
  if (!verifyAdmin(req, res)) return;
  if (!firebaseReady || !db) {
    return res.status(503).json({ error: 'Firestore not connected' });
  }
  try {
    await db.collection('hostels').doc(req.params.id).delete();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/manager', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`DukesHostelHub running on port ${PORT}`);
});
