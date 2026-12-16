/**
 * bmkg.js - Prakiraan cuaca BMKG berdasarkan NAMA daerah (.bmkg bandung).
 *
 * API publik BMKG (https://api.bmkg.go.id/publik/prakiraan-cuaca?adm4=...)
 * hanya menerima KODE wilayah desa/kelurahan (adm4) Kemendagri, bukan nama.
 * Maka nama dicari dulu di daftar kode wilayah Kemendagri (Kepmendagri 2025,
 * dataset cahyadsn/wilayah, lisensi MIT) yang diunduh SEKALI lalu disimpan di
 * database/wilayah_cache.json.
 */

import axios from 'axios';
import fs from 'fs';
import path from 'path';

const URL_DATASET = 'https://raw.githubusercontent.com/cahyadsn/wilayah/master/db/wilayah.sql';
const URL_BMKG = 'https://api.bmkg.go.id/publik/prakiraan-cuaca';
const FILE_CACHE = path.join(process.cwd(), 'database', 'wilayah_cache.json');

/** @type {Map<string,string>|null} kode -> nama */
let wilayah = null;
let sedangMemuat = null;

const normal = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

// "Kota Bandung" / "Kabupaten Bandung" / "Kab. Bandung" -> "bandung"
const tanpaAwalan = (s) => normal(s).replace(/^(kota administrasi|kabupaten administrasi|kota|kabupaten|kab)\s+/, '');

function parseSql(sql) {
  const peta = new Map();
  const re = /\('([0-9.]+)','((?:[^']|'')*)'\)/g;
  let m;
  while ((m = re.exec(sql))) peta.set(m[1], m[2].replace(/''/g, "'"));
  return peta;
}

async function muatWilayah() {
  if (wilayah) return wilayah;
  if (sedangMemuat) return sedangMemuat;

  sedangMemuat = (async () => {
    try {
      if (fs.existsSync(FILE_CACHE)) {
        const data = JSON.parse(fs.readFileSync(FILE_CACHE, 'utf8'));
        if (data && Object.keys(data).length > 1000) {
          wilayah = new Map(Object.entries(data));
          return wilayah;
        }
      }
    } catch (error) {
      console.warn(`[BMKG] Cache wilayah rusak, diunduh ulang: ${error?.message || error}`);
    }

    console.log('[BMKG] Mengunduh daftar kode wilayah Kemendagri (sekali saja)...');
    const res = await axios.get(URL_DATASET, { responseType: 'text', timeout: 60000 });
    const peta = parseSql(res.data);
    if (peta.size < 1000) throw new Error(`Daftar wilayah tidak valid (${peta.size} baris)`);

    try {
      fs.mkdirSync(path.dirname(FILE_CACHE), { recursive: true });
      fs.writeFileSync(FILE_CACHE, JSON.stringify(Object.fromEntries(peta)));
    } catch (error) {
      console.warn(`[BMKG] Gagal menyimpan cache wilayah: ${error?.message || error}`);
    }

    console.log(`[BMKG] ${peta.size} kode wilayah dimuat.`);
    wilayah = peta;
    return wilayah;
  })();

  try {
    return await sedangMemuat;
  } finally {
    sedangMemuat = null;
  }
}

/** Nama lengkap berjenjang: "Kopo, Bojongloa Kaler, Kota Bandung, Jawa Barat" */
function namaLengkap(peta, kode) {
  const bagian = kode.split('.');
  const hasil = [];
  for (let i = bagian.length; i >= 1; i--) {
    const nama = peta.get(bagian.slice(0, i).join('.'));
    if (nama) hasil.push(nama);
  }
  return hasil.join(', ');
}

/** Kode adm4 pertama di bawah sebuah wilayah (kelurahan diutamakan). */
function adm4Pertama(peta, kodeInduk) {
  let kandidat = null;
  for (const kode of peta.keys()) {
    if (!kode.startsWith(`${kodeInduk}.`) || kode.split('.').length !== 4) continue;
    if (kode.split('.')[3].startsWith('1')) return kode; // kelurahan (kota)
    if (!kandidat) kandidat = kode;
  }
  return kandidat;
}

/**
 * Cari wilayah berdasarkan nama. Kata pertama yang cocok persis dengan nama
 * wilayah dipakai sebagai target; kata sisanya harus ada di nama induknya,
 * jadi "kopo bandung" mempersempit ke Kopo di Kota Bandung.
 *
 * @returns {Promise<{ adm4: string, nama: string, kodeCocok: string }[]>}
 *   diurutkan dari yang paling mungkin dimaksud
 */
async function cariWilayah(query) {
  const peta = await muatWilayah();
  const q = normal(query);
  if (!q) return [];

  const kata = q.split(' ');
  const hasil = [];

  // Coba frasa terpanjang dulu: "bandung barat" sebagai satu nama, baru
  // "bandung" + filter "barat".
  for (let n = kata.length; n >= 1 && !hasil.length; n--) {
    const target = kata.slice(0, n).join(' ');
    const filter = kata.slice(n);

    for (const [kode, nama] of peta) {
      const level = kode.split('.').length; // 1 prov, 2 kab, 3 kec, 4 desa
      const cocokPersis = normal(nama) === target || (level === 2 && tanpaAwalan(nama) === target);
      if (!cocokPersis) continue;

      const lengkap = namaLengkap(peta, kode);
      const induk = normal(lengkap);
      if (filter.some((f) => !induk.includes(f))) continue;

      const adm4 = level === 4 ? kode : adm4Pertama(peta, kode);
      if (!adm4) continue;

      // Wilayah yang lebih luas lebih mungkin dimaksud (kab > kec > desa);
      // di tingkat yang sama, "Kota X" didahulukan dari "Kabupaten X" dan
      // kelurahan (kode 1xxx) didahulukan dari desa (2xxx).
      const utamakan =
        (level === 2 && /^kota /i.test(nama)) || (level === 4 && kode.split('.')[3].startsWith('1'));
      const skor = (level === 1 ? 5 : level === 2 ? 1 : level === 3 ? 2 : 3) * 10 + (utamakan ? 0 : 1);
      hasil.push({ adm4, nama: lengkap, kodeCocok: kode, skor });
    }
  }

  // Kecamatan "Kopo" & desa "Kopo" di dalamnya bisa menunjuk adm4 yang sama.
  const terlihat = new Set();
  return hasil
    .sort((a, b) => a.skor - b.skor)
    .filter((h) => !terlihat.has(h.adm4) && terlihat.add(h.adm4));
}

async function ambilPrakiraan(adm4) {
  const res = await axios.get(URL_BMKG, { params: { adm4 }, timeout: 20000 });
  const data = res.data?.data?.[0];
  if (!data?.cuaca) throw new Error('Data prakiraan BMKG kosong');
  return { lokasi: res.data.lokasi || data.lokasi, cuaca: data.cuaca.flat() };
}

export { cariWilayah, ambilPrakiraan, muatWilayah };
