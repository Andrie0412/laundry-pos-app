/**
 * Script satu kali untuk mendaftarkan / menghubungkan akun DEVELOPER (Super Admin) pertama.
 *
 * Cara pakai (PowerShell):
 *   node scripts/seed-first-developer.js email@anda.com "Nama Anda"
 *
 * Script akan meminta password secara interaktif (atau bisa juga membuat akun
 * di Supabase Dashboard > Authentication > Users, lalu jalankan script ini untuk
 * menautkannya ke role DEVELOPER di tabel public."User").
 */
require('dotenv').config();
const readline = require('readline');
const { PrismaClient } = require('@prisma/client');
const { supabaseAdmin, getAuthConfigStatus } = require('../lib/supabase');

const prisma = new PrismaClient();

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (ans) => {
    rl.close();
    resolve(ans.trim());
  }));
}

async function main() {
  const email = (process.argv[2] || (await ask('Email Developer: '))).toLowerCase();
  const fullName = process.argv[3] || (await ask('Nama Lengkap: ')) || 'Developer';

  if (!email || !email.includes('@')) {
    throw new Error('Email tidak valid.');
  }

  // Cek apakah user sudah ada di auth.users
  const existingAuth = await prisma.$queryRaw`
    SELECT id, email FROM auth.users WHERE LOWER(email) = ${email} LIMIT 1
  `;

  let authUserId = existingAuth[0]?.id || null;

  if (!authUserId) {
    const status = getAuthConfigStatus();
    if (!status.adminConfigured) {
      console.error('\nAkun belum ditemukan di Supabase Auth, dan SUPABASE_SECRET_KEY belum diatur.');
      console.error('Silakan buat user terlebih dahulu di Supabase Dashboard > Authentication > Users ( centang Auto Confirm User ),');
      console.error('lalu jalankan ulang script ini, ATAU isi SUPABASE_SECRET_KEY di file .env.');
      process.exit(1);
    }

    const password = await ask('Password awal (minimal 8 karakter): ');
    if (!password || password.length < 8) {
      throw new Error('Password minimal 8 karakter.');
    }

    const { data, error } = await supabaseAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    if (error || !data?.user) {
      throw new Error(`Gagal membuat user di Supabase Auth: ${error?.message || 'Unknown error'}`);
    }
    authUserId = data.user.id;
    console.log('User berhasil dibuat di Supabase Auth:', authUserId);
  } else {
    console.log('User sudah ditemukan di Supabase Auth:', authUserId);
  }

  const dev = await prisma.user.upsert({
    where: { email },
    update: { id: authUserId, fullName, role: 'DEVELOPER', isActive: true },
    create: {
      id: authUserId,
      email,
      fullName,
      role: 'DEVELOPER',
      isActive: true,
    },
  });

  console.log('\nBerhasil! Akun Developer siap digunakan:');
  console.log({ id: dev.id, email: dev.email, fullName: dev.fullName, role: dev.role });
}

main()
  .catch((err) => {
    console.error('Error:', err.message);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
