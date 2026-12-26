require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const path = require('path');
const { PrismaClient } = require('@prisma/client');

const app = express();
const prisma = new PrismaClient();

app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/nota.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'nota.html'));
});

function normalizeQrisImage(value) {
  if (value === undefined || value === null) return undefined;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  const isDataUrl = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(trimmed);
  const isHttpUrl = /^https?:\/\/.+/.test(trimmed);
  if (!isDataUrl && !isHttpUrl) {
    throw new Error('Format gambar QRIS tidak valid. Gunakan file gambar (PNG/JPG/WebP) atau URL http(s).');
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
      pricePerKg: body.pricePerKg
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
      subtotal: Math.round(weight * price)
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
    subtotal
  };
}

function generatePublicHash() {
  return crypto.randomBytes(12).toString('hex');
}

async function generateInvoiceNumber(storeCode) {
  // Gunakan tanggal zona waktu WIB (Asia/Jakarta)
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Jakarta' }));
  const dd = String(now.getDate()).padStart(2, '0');
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const yy = String(now.getFullYear()).slice(-2);
  const dateStr = `${dd}${mm}${yy}`;
  const prefix = `${storeCode}.${dateStr}.`;

  // Cari invoice terakhir hari ini berdasarkan urutan terbesar (bukan count)
  const lastOrder = await prisma.order.findFirst({
    where: { invoiceNumber: { startsWith: prefix } },
    orderBy: { invoiceNumber: 'desc' }
  });

  let nextNumber = 1;
  if (lastOrder) {
    const parts = lastOrder.invoiceNumber.split('.');
    const lastSeq = parseInt(parts[parts.length - 1], 10);
    if (!isNaN(lastSeq)) {
      nextNumber = lastSeq + 1;
    }
  }

  const sequence = String(nextNumber).padStart(3, '0');
  return `${prefix}${sequence}`;
}
// Inisialisasi data awal (Toko, Layanan default, Metode Bayar default + No Rekening)
async function seedDefaults() {
  await prisma.tenant.upsert({
    where: { storeCode: 'WW9LY2' },
    update: {},
    create: {
      storeCode: 'WW9LY2',
      name: 'Family Laundry Kiloan',
      address: 'Jl. Poncol Jaya no.47 RT.12/04 Kuningan Barat, Jakarta Selatan',
      phone: '08561751916',
      receiptNotes: 'PERHATIAN!! Komplain dilayani 2x24 jam disertai Nota Transaksi. Pengambilan lebih dari 15 hari di luar tanggung jawab kami.'
    }
  });

  if ((await prisma.service.count()) === 0) {
    await prisma.service.createMany({
      data: [
        { name: 'Layanan Kiloan (REGULER) - Cuci + Setrika', price: 8000 },
        { name: 'Layanan Kiloan (EXPRESS) - Cuci + Setrika', price: 12000 },
        { name: 'Layanan Kiloan (KILAT 6 JAM) - Cuci + Setrika', price: 18000 },
        { name: 'Cuci Kering Lipat (REGULER)', price: 6000 },
        { name: 'Setrika Saja (REGULER)', price: 5000 }
      ]
    });
  }

  if ((await prisma.paymentMethod.count()) === 0) {
    await prisma.paymentMethod.createMany({
      data: [
        { name: 'TUNAI (CASH)', accountNo: '', accountName: '' },
        { name: 'GOPAY', accountNo: '08561751916', accountName: 'Family Laundry' },
        { name: 'LINKAJA', accountNo: '08561751916', accountName: 'Family Laundry' },
        { name: 'QRIS', accountNo: 'Scan di Kasir / Minta QR via WA', accountName: 'Family Laundry' },
        { name: 'TRANSFER BCA', accountNo: '1234567890', accountName: 'Family Laundry' }
      ]
    });
  }
}

app.get('/api/setup-store', async (req, res) => {
  await seedDefaults();
  res.json({ message: 'Data toko, layanan, dan metode pembayaran siap digunakan' });
});

// ================= MASTER LAYANAN (CRUD) =================
app.get('/api/services', async (req, res) => {
  try {
    res.json(await prisma.service.findMany({ orderBy: { name: 'asc' } }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/services', async (req, res) => {
  try {
    const { name, price } = req.body;
    const created = await prisma.service.create({ data: { name, price: parseInt(price) } });
    res.json(created);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/services/:id', async (req, res) => {
  try {
    const { name, price } = req.body;
    const updated = await prisma.service.update({
      where: { id: req.params.id },
      data: { name, price: parseInt(price) }
    });
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/services/:id', async (req, res) => {
  try {
    await prisma.service.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================= MASTER METODE PEMBAYARAN (CRUD) =================
app.get('/api/payment-methods', async (req, res) => {
  try {
    res.json(await prisma.paymentMethod.findMany({ orderBy: { name: 'asc' } }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/payment-methods', async (req, res) => {
  try {
    const { name, accountNo = '', accountName = '', qrisImage } = req.body;
    const normalizedQris = normalizeQrisImage(qrisImage);
    const created = await prisma.paymentMethod.create({
      data: { name, accountNo, accountName, qrisImage: normalizedQris ?? null }
    });
    res.json(created);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/payment-methods/:id', async (req, res) => {
  try {
    const { name, accountNo = '', accountName = '', qrisImage } = req.body;
    const data = { name, accountNo, accountName };
    if (qrisImage !== undefined) {
      data.qrisImage = normalizeQrisImage(qrisImage);
    }
    const updated = await prisma.paymentMethod.update({
      where: { id: req.params.id },
      data
    });
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/payment-methods/:id', async (req, res) => {
  try {
    await prisma.paymentMethod.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================= TRANSAKSI / ORDER (CRUD) =================
app.get('/api/orders', async (req, res) => {
  try {
    const orders = await prisma.order.findMany({
      orderBy: { receivedAt: 'desc' },
      take: 100
    });
    res.json(orders);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/orders', async (req, res) => {
  try {
    const {
      storeCode = 'WW9LY2',
      customerName,
      customerPhone,
      discount = 0,
      dpAmount = 0,
      amountPaid = 0,
      paymentMethod = 'TUNAI (CASH)',
      garmentDetails = []
    } = req.body;

    const itemSummary = normalizeOrderItems(req.body);

    // Otomatis buat data gerai jika belum ada di database
    const tenant = await prisma.tenant.upsert({
      where: { storeCode },
      update: {},
      create: {
        storeCode: 'WW9LY2',
        name: 'Family Laundry Kiloan',
        address: 'Jl. Poncol Jaya no.47 RT.12/04 Kuningan Barat, Jakarta Selatan',
        phone: '08561751916',
        receiptNotes: 'PERHATIAN!! Komplain dilayani 2x24 jam disertai Nota Transaksi. Pengambilan lebih dari 15 hari di luar tanggung jawab kami.'
      }
    });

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
        invoiceNumber: await generateInvoiceNumber(storeCode),
        tenantId: tenant.id,
        customerName,
        customerPhone,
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
        paidAt: paymentStatus === 'PAID' ? new Date() : null
      }
    });

    res.status(201).json({ success: true, data: order });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// EDIT DATA ORDER SECARA LENGKAP (Jika ada salah input)
app.put('/api/orders/:id', async (req, res) => {
  try {
    const {
      customerName,
      customerPhone,
      discount = 0,
      amountPaid = 0,
      paymentMethod,
      garmentDetails = []
    } = req.body;

    const existing = await prisma.order.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: 'Order tidak ditemukan' });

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
        customerName,
        customerPhone,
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
        paidAt: paymentStatus === 'PAID' && !existing.paidAt ? new Date() : existing.paidAt
      }
    });

    res.json({ success: true, data: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// HAPUS ORDER
app.delete('/api/orders/:id', async (req, res) => {
  try {
    await prisma.order.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// UPDATE STATUS CUCIAN / PELUNASAN CEPAT
app.patch('/api/orders/:invoiceNumber/status', async (req, res) => {
  try {
    const { invoiceNumber } = req.params;
    const { workStatus, payRemaining, paymentMethod } = req.body;

    const existing = await prisma.order.findUnique({ where: { invoiceNumber } });
    if (!existing) return res.status(404).json({ error: 'Invoice tidak ditemukan' });

    let updateData = {};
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
      data: updateData
    });

    res.json({ success: true, data: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// NOTA PUBLIK (Menyertakan daftar rekening/e-wallet dari Master Pembayaran)
app.get('/api/public/nota/:publicHash', async (req, res) => {
  try {
    const order = await prisma.order.findUnique({
      where: { publicHash: req.params.publicHash },
      include: { tenant: true }
    });

    if (!order) return res.status(404).json({ error: 'Nota tidak ditemukan' });

    const paymentMethods = await prisma.paymentMethod.findMany({
      where: {
        OR: [
          { accountNo: { not: '' } },
          { AND: [{ qrisImage: { not: null } }, { qrisImage: { not: '' } }] }
        ]
      },
      orderBy: { name: 'asc' }
    });

    res.json({ ...order, paymentMethods });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

seedDefaults().catch(console.error);

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log(`Server POS Laundry berjalan di port ${PORT}`));
}

module.exports = app;