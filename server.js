require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const path = require('path');
const { PrismaClient } = require('@prisma/client');
const { supabaseAuth, getAuthConfigStatus } = require('./lib/supabase');

const app = express();
const prisma = new PrismaClient();

const ACCESS_COOKIE = 'lpos_at';
const REFRESH_COOKIE = 'lpos_rt';
const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/login.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.get('/nota.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'nota.html'));
});

// ================= HELPERS: COOKIE & VALIDASI =================
function parseCookies(req) {
  const header = req.headers.cookie || '';
  const result = {};
  header.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx === -1) return;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  });
  return result;
}

function setAuthCookies(res, session) {
  const baseAttrs = [
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    isProd ? 'Secure' : null,
  ].filter(Boolean);

  const maxAgeAccess = session.expires_in ? Number(session.expires_in) : 3600;
  const maxAgeRefresh = 60 * 60 * 24 * 30; // 30 hari

  res.setHeader('Set-Cookie', [
    `${ACCESS_COOKIE}=${encodeURIComponent(session.access_token)}; Max-Age=${maxAgeAccess}; ${baseAttrs.join('; ')}`,
    `${REFRESH_COOKIE}=${encodeURIComponent(session.refresh_token)}; Max-Age=${maxAgeRefresh}; ${baseAttrs.join('; ')}`,
  ]);
}

function clearAuthCookies(res) {
  const baseAttrs = [
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    isProd ? 'Secure' : null,
  ].filter(Boolean);

  res.setHeader('Set-Cookie', [
    `${ACCESS_COOKIE}=; Max-Age=0; ${baseAttrs.join('; ')}`,
    `${REFRESH_COOKIE}=; Max-Age=0; ${baseAttrs.join('; ')}`,
  ]);
}

function normalizeImageValue(value, label = 'gambar') {
  if (value === undefined || value === null) return undefined;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  const isDataUrl = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(trimmed);
  const isHttpUrl = /^https?:\/\/.+/.test(trimmed);
  if (!isDataUrl && !isHttpUrl) {
    throw new Error(`Format ${label} tidak valid. Gunakan file gambar (PNG/JPG/WebP) atau URL http(s).`);
  }
  return trimmed;
}

function normalizeOrderItems(body) {
  let rawItems = [];
  if (Array.isArray(body.items) && body.items.length > 0) {
    rawItems = body.items;
  } else if (body.serviceName !== undefined) {
    rawItems = [{
      serviceName: body.serviceName,
      weightKg: body.weightKg,
      pricePerKg: body.pricePerKg,
    }];
  }

  const normalized = rawItems.map((item) => {
    const name = String(item.serviceName || '').trim();
    const weight = parseFloat(item.weightKg);
    const price = parseInt(item.pricePerKg, 10);
    if (!name || isNaN(weight) || weight <= 0 || isNaN(price) || price < 0) {
      throw new Error('Setiap layanan harus memiliki nama, berat > 0, dan harga valid.');
    }
    return {
      serviceName: name,
      weightKg: weight,
      pricePerKg: price,
      subtotal: Math.round(weight * price),
    };
  });

  if (normalized.length === 0) {
    throw new Error('Minimal 1 jenis layanan harus dipilih.');
  }

  const subtotal = normalized.reduce((sum, item) => sum + item.subtotal, 0);
  const totalWeight = Math.round(normalized.reduce((sum, item) => sum + item.weightKg, 0) * 100) / 100;
  const summaryName = normalized.length === 1
    ? normalized[0].serviceName
    : `${normalized[0].serviceName} (+${normalized.length - 1} lainnya)`;

  return {
    items: normalized,
    itemsJson: JSON.stringify(normalized),
    serviceName: summaryName,
    weightKg: totalWeight,
    pricePerKg: normalized[0].pricePerKg,
    subtotal,
  };
}

function generatePublicHash() {
  return crypto.randomBytes(12).toString('hex');
}

function generateStoreCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  const bytes = crypto.randomBytes(6);
  for (let i = 0; i < 6; i++) {
    code += chars[bytes[i] % chars.length];
  }
  return code;
}

async function generateInvoiceNumber(storeCode) {
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Jakarta' }));
  const dd = String(now.getDate()).padStart(2, '0');
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const yy = String(now.getFullYear()).slice(-2);
  const dateStr = `${dd}${mm}${yy}`;
  const prefix = `${storeCode}.${dateStr}.`;

  const lastOrder = await prisma.order.findFirst({
    where: { invoiceNumber: { startsWith: prefix } },
    orderBy: { invoiceNumber: 'desc' },
  });

  let nextNumber = 1;
  if (lastOrder) {
    const parts = lastOrder.invoiceNumber.split('.');
    const lastSeq = parseInt(parts[parts.length - 1], 10);
    if (!isNaN(lastSeq)) nextNumber = lastSeq + 1;
  }

  return `${prefix}${String(nextNumber).padStart(3, '0')}`;
}

// ================= MIDDLEWARE AUTH & RBAC =================
async function requireAuth(req, res, next) {
  try {
    if (!supabaseAuth) {
      return res.status(503).json({
        error: 'Konfigurasi Supabase Auth belum lengkap di server (.env).',
        code: 'AUTH_NOT_CONFIGURED',
      });
    }

    const authHeader = req.headers.authorization || '';
    const cookies = parseCookies(req);
    let token = authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : (cookies[ACCESS_COOKIE] || '');
    const refreshToken = cookies[REFRESH_COOKIE] || '';

    let verifiedUser = null;

    if (token) {
      const { data, error } = await supabaseAuth.auth.getUser(token);
      if (!error && data?.user) {
        verifiedUser = data.user;
      }
    }

    // Auto-refresh jika access token habis tapi refresh token masih valid
    if (!verifiedUser && refreshToken) {
      const { data, error } = await supabaseAuth.auth.refreshSession({ refresh_token: refreshToken });
      if (!error && data?.session && data?.user) {
        setAuthCookies(res, data.session);
        verifiedUser = data.user;
      }
    }

    if (!verifiedUser) {
      clearAuthCookies(res);
      return res.status(401).json({ error: 'Sesi tidak valid atau sudah berakhir. Silakan login kembali.' });
    }

    // Sumber otorisasi tunggal: tabel public."User" di Postgres (BUKAN user_metadata!)
    const profile = await prisma.user.findUnique({
      where: { id: verifiedUser.id },
      include: {
        owner: { select: { id: true, name: true, maxBranches: true } },
        tenant: {
          select: {
            id: true,
            storeCode: true,
            ownerId: true,
            name: true,
            address: true,
            phone: true,
            logoUrl: true,
            receiptNotes: true,
            isActive: true,
          },
        },
      },
    });

    if (!profile || !profile.isActive) {
      return res.status(403).json({ error: 'Akun belum terdaftar di sistem atau sedang dinonaktifkan.' });
    }

    req.authUser = profile;
    next();
  } catch (err) {
    console.error('Auth middleware error:', err.message);
    return res.status(500).json({ error: 'Gagal memverifikasi sesi login.' });
  }
}

function requireRoles(...allowedRoles) {
  return (req, res, next) => {
    if (!req.authUser || !allowedRoles.includes(req.authUser.role)) {
      return res.status(403).json({ error: 'Anda tidak memiliki izin untuk aksi ini.' });
    }
    next();
  };
}

/**
 * Mengambil daftar cabang yang boleh diakses oleh user yang login.
 */
async function getAccessibleTenants(authUser) {
  const select = {
    id: true,
    storeCode: true,
    ownerId: true,
    name: true,
    address: true,
    phone: true,
    logoUrl: true,
    receiptNotes: true,
    isActive: true,
    owner: { select: { id: true, name: true, maxBranches: true } },
  };

  if (authUser.role === 'DEVELOPER') {
    return prisma.tenant.findMany({ select, orderBy: { createdAt: 'asc' } });
  }
  if (authUser.role === 'OWNER') {
    if (!authUser.ownerId) return [];
    return prisma.tenant.findMany({
      where: { ownerId: authUser.ownerId },
      select,
      orderBy: { createdAt: 'asc' },
    });
  }
  if (!authUser.tenantId) return [];
  return prisma.tenant.findMany({ where: { id: authUser.tenantId }, select });
}

/**
 * Menentukan tenantId aktif dari request dengan validasi izin ketat.
 */
async function resolveTargetTenantId(req, requestedId) {
  const user = req.authUser;
  const candidate = (requestedId || '').trim();

  if (user.role === 'KASIR' || user.role === 'ADMIN_CABANG') {
    if (!user.tenantId) {
      throw Object.assign(new Error('Akun Anda belum terhubung ke cabang mana pun.'), { status: 403 });
    }
    if (candidate && candidate !== user.tenantId) {
      throw Object.assign(new Error('Anda tidak memiliki akses ke cabang lain.'), { status: 403 });
    }
    return user.tenantId;
  }

  // OWNER / DEVELOPER
  if (candidate) {
    const tenant = await prisma.tenant.findUnique({
      where: { id: candidate },
      select: { id: true, ownerId: true },
    });
    if (!tenant) {
      throw Object.assign(new Error('Cabang tidak ditemukan.'), { status: 404 });
    }
    if (user.role === 'OWNER' && tenant.ownerId !== user.ownerId) {
      throw Object.assign(new Error('Anda tidak memiliki akses ke cabang milik owner lain.'), { status: 403 });
    }
    return tenant.id;
  }

  const accessible = await getAccessibleTenants(user);
  if (accessible.length === 0) {
    throw Object.assign(new Error('Belum ada cabang yang tersedia.'), { status: 404 });
  }
  return accessible[0].id;
}

function assertTenantAccess(authUser, tenant) {
  if (!tenant) return false;
  if (authUser.role === 'DEVELOPER') return true;
  if (authUser.role === 'OWNER') return Boolean(authUser.ownerId && tenant.ownerId === authUser.ownerId);
  return Boolean(authUser.tenantId && tenant.id === authUser.tenantId);
}

// ================= AUTH ENDPOINTS =================
app.get('/api/auth/status', (req, res) => {
  res.json(getAuthConfigStatus());
});

app.post('/api/auth/login', async (req, res) => {
  try {
    if (!supabaseAuth) {
      const status = getAuthConfigStatus();
      return res.status(503).json({
        error: `Konfigurasi Supabase Auth belum lengkap (${status.missingKeys.join(', ')}).`,
      });
    }

    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (!email || !password) {
      return res.status(400).json({ error: 'Email dan password wajib diisi.' });
    }

    const { data, error } = await supabaseAuth.auth.signInWithPassword({ email, password });
    if (error || !data?.session || !data?.user) {
      return res.status(401).json({ error: 'Email atau password salah.' });
    }

    const profile = await prisma.user.findUnique({
      where: { id: data.user.id },
      include: {
        owner: { select: { id: true, name: true, maxBranches: true } },
        tenant: {
          select: { id: true, storeCode: true, name: true, logoUrl: true, phone: true, address: true },
        },
      },
    });

    if (!profile || !profile.isActive) {
      return res.status(403).json({
        error: 'Akun login berhasil, tetapi belum didaftarkan ke role/cabang atau sedang nonaktif. Hubungi Developer/Owner.',
      });
    }

    setAuthCookies(res, data.session);
    res.json({ success: true, user: profile });
  } catch (err) {
    console.error('Login error:', err.message);
    res.status(500).json({ error: 'Terjadi kesalahan saat proses login.' });
  }
});

app.post('/api/auth/logout', (req, res) => {
  clearAuthCookies(res);
  res.json({ success: true });
});

app.get('/api/auth/me', requireAuth, async (req, res) => {
  try {
    const tenants = await getAccessibleTenants(req.authUser);
    res.json({
      user: {
        id: req.authUser.id,
        email: req.authUser.email,
        fullName: req.authUser.fullName,
        phone: req.authUser.phone,
        role: req.authUser.role,
        ownerId: req.authUser.ownerId,
        tenantId: req.authUser.tenantId,
        owner: req.authUser.owner,
        tenant: req.authUser.tenant,
      },
      tenants,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================= KONTAK ADMIN CABANG (OPSI B: LAPORAN KASIR VIA WA) =================
app.get('/api/tenants/:tenantId/admin-contacts', requireAuth, async (req, res) => {
  try {
    const tenantId = await resolveTargetTenantId(req, req.params.tenantId);
    const admins = await prisma.user.findMany({
      where: {
        tenantId,
        role: 'ADMIN_CABANG',
        isActive: true,
        phone: { not: null },
      },
      select: { id: true, fullName: true, phone: true },
      orderBy: { createdAt: 'asc' },
    });

    const filtered = admins.filter((a) => a.phone && a.phone.trim() !== '');
    if (filtered.length > 0) {
      return res.json(filtered);
    }

    // Fallback ke nomor telepon cabang jika belum ada nomor WA admin cabang terdaftar
    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true, phone: true },
    });
    res.json(tenant?.phone ? [{ id: 'branch', fullName: `Admin ${tenant.name}`, phone: tenant.phone }] : []);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ================= MANAJEMEN CABANG (OWNER & DEVELOPER) =================
app.get('/api/tenants', requireAuth, async (req, res) => {
  try {
    res.json(await getAccessibleTenants(req.authUser));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tenants', requireAuth, requireRoles('DEVELOPER', 'OWNER'), async (req, res) => {
  try {
    const {
      name,
      address,
      phone,
      receiptNotes = 'PERHATIAN!! Komplain dilayani 2x24 jam disertai Nota Transaksi. Pengambilan lebih dari 15 hari di luar tanggung jawab kami.',
      logoUrl,
      ownerId: requestedOwnerId,
      storeCode: requestedCode,
    } = req.body;

    if (!name || !address || !phone) {
      return res.status(400).json({ error: 'Nama cabang, alamat, dan nomor telepon wajib diisi.' });
    }

    const ownerId = req.authUser.role === 'DEVELOPER'
      ? (requestedOwnerId || req.authUser.ownerId)
      : req.authUser.ownerId;

    if (!ownerId) {
      return res.status(400).json({ error: 'Owner wajib ditentukan untuk membuat cabang baru.' });
    }

    const owner = await prisma.owner.findUnique({
      where: { id: ownerId },
      include: { _count: { select: { tenants: true } } },
    });
    if (!owner) return res.status(404).json({ error: 'Owner tidak ditemukan.' });

    // Cek batas kuota cabang untuk Owner (Developer boleh mengatur/melewati bila perlu)
    if (req.authUser.role === 'OWNER' && owner._count.tenants >= owner.maxBranches) {
      return res.status(403).json({
        error: `Kuota cabang penuh (${owner._count.tenants}/${owner.maxBranches}). Hubungi Developer untuk menambah batas kuota cabang.`,
        code: 'BRANCH_QUOTA_EXCEEDED',
      });
    }

    const normalizedLogo = normalizeImageValue(logoUrl, 'logo cabang');
    let storeCode = requestedCode
      ? String(requestedCode).trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8)
      : generateStoreCode();

    while (await prisma.tenant.findUnique({ where: { storeCode } })) {
      storeCode = generateStoreCode();
    }

    const created = await prisma.tenant.create({
      data: {
        storeCode,
        ownerId: owner.id,
        name: String(name).trim(),
        address: String(address).trim(),
        phone: String(phone).trim(),
        receiptNotes: String(receiptNotes).trim(),
        logoUrl: normalizedLogo ?? null,
      },
      include: { owner: { select: { id: true, name: true, maxBranches: true } } },
    });

    res.status(201).json(created);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ================= MASTER LAYANAN PER CABANG (CRUD) =================
app.get('/api/services', requireAuth, async (req, res) => {
  try {
    const tenantId = await resolveTargetTenantId(req, req.query.tenantId);
    res.json(await prisma.service.findMany({
      where: { tenantId },
      orderBy: { name: 'asc' },
    }));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/services', requireAuth, requireRoles('DEVELOPER', 'OWNER', 'ADMIN_CABANG'), async (req, res) => {
  try {
    const tenantId = await resolveTargetTenantId(req, req.body.tenantId || req.query.tenantId);
    const { name, price } = req.body;
    const priceInt = parseInt(price, 10);
    if (!String(name || '').trim() || isNaN(priceInt) || priceInt < 0) {
      return res.status(400).json({ error: 'Nama layanan dan harga valid wajib diisi.' });
    }
    const created = await prisma.service.create({
      data: { tenantId, name: String(name).trim(), price: priceInt },
    });
    res.json(created);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.put('/api/services/:id', requireAuth, requireRoles('DEVELOPER', 'OWNER', 'ADMIN_CABANG'), async (req, res) => {
  try {
    const existing = await prisma.service.findUnique({
      where: { id: req.params.id },
      include: { tenant: { select: { id: true, ownerId: true } } },
    });
    if (!existing) return res.status(404).json({ error: 'Layanan tidak ditemukan.' });
    if (!assertTenantAccess(req.authUser, existing.tenant)) {
      return res.status(403).json({ error: 'Anda tidak memiliki akses ke layanan cabang ini.' });
    }

    const { name, price } = req.body;
    const updated = await prisma.service.update({
      where: { id: req.params.id },
      data: { name: String(name).trim(), price: parseInt(price, 10) },
    });
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/services/:id', requireAuth, requireRoles('DEVELOPER', 'OWNER', 'ADMIN_CABANG'), async (req, res) => {
  try {
    const existing = await prisma.service.findUnique({
      where: { id: req.params.id },
      include: { tenant: { select: { id: true, ownerId: true } } },
    });
    if (!existing) return res.status(404).json({ error: 'Layanan tidak ditemukan.' });
    if (!assertTenantAccess(req.authUser, existing.tenant)) {
      return res.status(403).json({ error: 'Anda tidak memiliki akses ke layanan cabang ini.' });
    }

    await prisma.service.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================= MASTER METODE PEMBAYARAN PER CABANG (CRUD) =================
app.get('/api/payment-methods', requireAuth, async (req, res) => {
  try {
    const tenantId = await resolveTargetTenantId(req, req.query.tenantId);
    res.json(await prisma.paymentMethod.findMany({
      where: { tenantId },
      orderBy: { name: 'asc' },
    }));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/payment-methods', requireAuth, requireRoles('DEVELOPER', 'OWNER', 'ADMIN_CABANG'), async (req, res) => {
  try {
    const tenantId = await resolveTargetTenantId(req, req.body.tenantId || req.query.tenantId);
    const { name, accountNo = '', accountName = '', qrisImage } = req.body;
    const normalizedQris = normalizeImageValue(qrisImage, 'gambar QRIS');
    const created = await prisma.paymentMethod.create({
      data: {
        tenantId,
        name: String(name).trim(),
        accountNo: String(accountNo || '').trim(),
        accountName: String(accountName || '').trim(),
        qrisImage: normalizedQris ?? null,
      },
    });
    res.json(created);
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

app.put('/api/payment-methods/:id', requireAuth, requireRoles('DEVELOPER', 'OWNER', 'ADMIN_CABANG'), async (req, res) => {
  try {
    const existing = await prisma.paymentMethod.findUnique({
      where: { id: req.params.id },
      include: { tenant: { select: { id: true, ownerId: true } } },
    });
    if (!existing) return res.status(404).json({ error: 'Metode pembayaran tidak ditemukan.' });
    if (!assertTenantAccess(req.authUser, existing.tenant)) {
      return res.status(403).json({ error: 'Anda tidak memiliki akses ke metode pembayaran cabang ini.' });
    }

    const { name, accountNo = '', accountName = '', qrisImage } = req.body;
    const data = {
      name: String(name).trim(),
      accountNo: String(accountNo || '').trim(),
      accountName: String(accountName || '').trim(),
    };
    if (qrisImage !== undefined) {
      data.qrisImage = normalizeImageValue(qrisImage, 'gambar QRIS');
    }
    const updated = await prisma.paymentMethod.update({
      where: { id: req.params.id },
      data,
    });
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/payment-methods/:id', requireAuth, requireRoles('DEVELOPER', 'OWNER', 'ADMIN_CABANG'), async (req, res) => {
  try {
    const existing = await prisma.paymentMethod.findUnique({
      where: { id: req.params.id },
      include: { tenant: { select: { id: true, ownerId: true } } },
    });
    if (!existing) return res.status(404).json({ error: 'Metode pembayaran tidak ditemukan.' });
    if (!assertTenantAccess(req.authUser, existing.tenant)) {
      return res.status(403).json({ error: 'Anda tidak memiliki akses ke metode pembayaran cabang ini.' });
    }

    await prisma.paymentMethod.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================= TRANSAKSI / ORDER PER CABANG (CRUD + RBAC) =================
app.get('/api/orders', requireAuth, async (req, res) => {
  try {
    const tenantId = await resolveTargetTenantId(req, req.query.tenantId);
    const orders = await prisma.order.findMany({
      where: { tenantId },
      orderBy: { receivedAt: 'desc' },
      take: 100,
    });
    res.json(orders);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/orders', requireAuth, async (req, res) => {
  try {
    const tenantId = await resolveTargetTenantId(req, req.body.tenantId || req.query.tenantId);
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) return res.status(404).json({ error: 'Cabang tidak ditemukan.' });

    const {
      customerName,
      customerPhone,
      discount = 0,
      dpAmount = 0,
      amountPaid = 0,
      paymentMethod = 'TUNAI (CASH)',
      garmentDetails = [],
    } = req.body;

    const itemSummary = normalizeOrderItems(req.body);
    const discountInt = parseInt(discount, 10) || 0;
    const totalAmount = Math.max(0, itemSummary.subtotal - discountInt);
    const totalPaidNow = parseInt(amountPaid, 10) > 0 ? parseInt(amountPaid, 10) : (parseInt(dpAmount, 10) || 0);
    const remainingBalance = Math.max(0, totalAmount - totalPaidNow);
    const changeAmount = Math.max(0, totalPaidNow - totalAmount);

    let paymentStatus = 'UNPAID';
    if (remainingBalance === 0) paymentStatus = 'PAID';
    else if (totalPaidNow > 0) paymentStatus = 'PARTIAL';

    const order = await prisma.order.create({
      data: {
        publicHash: generatePublicHash(),
        invoiceNumber: await generateInvoiceNumber(tenant.storeCode),
        tenantId: tenant.id,
        customerName: String(customerName).trim(),
        customerPhone: String(customerPhone).trim(),
        serviceName: itemSummary.serviceName,
        weightKg: itemSummary.weightKg,
        pricePerKg: itemSummary.pricePerKg,
        subtotal: itemSummary.subtotal,
        discount: discountInt,
        totalAmount,
        dpAmount: parseInt(dpAmount, 10) || 0,
        remainingBalance,
        amountPaid: totalPaidNow,
        changeAmount,
        paymentMethod,
        paymentStatus,
        workStatus: 'QUEUED',
        garmentDetails: JSON.stringify(garmentDetails),
        itemsJson: itemSummary.itemsJson,
        paidAt: paymentStatus === 'PAID' ? new Date() : null,
      },
    });

    res.status(201).json({ success: true, data: order });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

// EDIT DATA ORDER — DIBLOKIR UNTUK KASIR!
app.put('/api/orders/:id', requireAuth, requireRoles('DEVELOPER', 'OWNER', 'ADMIN_CABANG'), async (req, res) => {
  try {
    const existing = await prisma.order.findUnique({
      where: { id: req.params.id },
      include: { tenant: { select: { id: true, ownerId: true } } },
    });
    if (!existing) return res.status(404).json({ error: 'Order tidak ditemukan.' });
    if (!assertTenantAccess(req.authUser, existing.tenant)) {
      return res.status(403).json({ error: 'Anda tidak memiliki akses ke transaksi cabang ini.' });
    }

    const {
      customerName,
      customerPhone,
      discount = 0,
      amountPaid = 0,
      paymentMethod,
      garmentDetails = [],
    } = req.body;

    const itemSummary = normalizeOrderItems(req.body);
    const discountInt = parseInt(discount, 10) || 0;
    const totalAmount = Math.max(0, itemSummary.subtotal - discountInt);
    const paidInt = parseInt(amountPaid, 10) || 0;
    const remainingBalance = Math.max(0, totalAmount - paidInt);
    const changeAmount = Math.max(0, paidInt - totalAmount);

    let paymentStatus = 'UNPAID';
    if (remainingBalance === 0) paymentStatus = 'PAID';
    else if (paidInt > 0) paymentStatus = 'PARTIAL';

    const updated = await prisma.order.update({
      where: { id: req.params.id },
      data: {
        customerName: String(customerName).trim(),
        customerPhone: String(customerPhone).trim(),
        serviceName: itemSummary.serviceName,
        weightKg: itemSummary.weightKg,
        pricePerKg: itemSummary.pricePerKg,
        subtotal: itemSummary.subtotal,
        discount: discountInt,
        totalAmount,
        remainingBalance,
        amountPaid: paidInt,
        changeAmount,
        paymentMethod,
        paymentStatus,
        garmentDetails: JSON.stringify(garmentDetails),
        itemsJson: itemSummary.itemsJson,
        paidAt: paymentStatus === 'PAID' && !existing.paidAt ? new Date() : existing.paidAt,
      },
    });

    res.json({ success: true, data: updated });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

// HAPUS ORDER — DIBLOKIR UNTUK KASIR!
app.delete('/api/orders/:id', requireAuth, requireRoles('DEVELOPER', 'OWNER', 'ADMIN_CABANG'), async (req, res) => {
  try {
    const existing = await prisma.order.findUnique({
      where: { id: req.params.id },
      include: { tenant: { select: { id: true, ownerId: true } } },
    });
    if (!existing) return res.status(404).json({ error: 'Order tidak ditemukan.' });
    if (!assertTenantAccess(req.authUser, existing.tenant)) {
      return res.status(403).json({ error: 'Anda tidak memiliki akses ke transaksi cabang ini.' });
    }

    await prisma.order.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// UPDATE STATUS CUCIAN / PELUNASAN CEPAT (diizinkan untuk Kasir di cabangnya sendiri)
app.patch('/api/orders/:invoiceNumber/status', requireAuth, async (req, res) => {
  try {
    const { invoiceNumber } = req.params;
    const { workStatus, payRemaining, paymentMethod } = req.body;

    const existing = await prisma.order.findUnique({
      where: { invoiceNumber },
      include: { tenant: { select: { id: true, ownerId: true } } },
    });
    if (!existing) return res.status(404).json({ error: 'Invoice tidak ditemukan.' });
    if (!assertTenantAccess(req.authUser, existing.tenant)) {
      return res.status(403).json({ error: 'Anda tidak memiliki akses ke transaksi cabang ini.' });
    }

    const updateData = {};
    if (workStatus) {
      updateData.workStatus = workStatus;
      if (workStatus === 'PICKED_UP') updateData.pickedUpAt = new Date();
    }

    if (payRemaining && existing.remainingBalance > 0) {
      updateData.amountPaid = existing.totalAmount;
      updateData.remainingBalance = 0;
      updateData.paymentStatus = 'PAID';
      updateData.paymentMethod = paymentMethod || existing.paymentMethod;
      updateData.paidAt = new Date();
    }

    const updated = await prisma.order.update({
      where: { invoiceNumber },
      data: updateData,
    });

    res.json({ success: true, data: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================= NOTA PUBLIK (HANYA PER CABANG ORDER) =================
app.get('/api/public/nota/:publicHash', async (req, res) => {
  try {
    const order = await prisma.order.findUnique({
      where: { publicHash: req.params.publicHash },
      include: {
        tenant: {
          select: {
            id: true,
            name: true,
            address: true,
            phone: true,
            logoUrl: true,
            receiptNotes: true,
          },
        },
      },
    });

    if (!order) return res.status(404).json({ error: 'Nota tidak ditemukan' });

    const paymentMethods = await prisma.paymentMethod.findMany({
      where: {
        tenantId: order.tenantId,
        OR: [
          { accountNo: { not: '' } },
          { AND: [{ qrisImage: { not: null } }, { qrisImage: { not: '' } }] },
        ],
      },
      orderBy: { name: 'asc' },
    });

    res.json({ ...order, paymentMethods });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log(`Server POS Laundry berjalan di port ${PORT}`));
}

module.exports = app;
