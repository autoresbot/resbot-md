/**
 * Ingatan singkat untuk `.sa`: VN/audio mana yang membalas stiker/gambar apa.
 *
 * Skenario: A kirim stiker -> B membalas stiker itu dengan VN -> seseorang
 * membalas VN itu dengan `.sa`. Pesan `.sa` hanya membawa VN-nya (sebagai
 * quotedMessage); stiker yang dibalas VN itu ada "satu tingkat lebih dalam".
 *
 * WhatsApp kadang menyertakan tingkat itu (quotedMessage.audioMessage.
 * contextInfo.quotedMessage), kadang tidak. Store pesan zapo juga dimatikan
 * (lib/zapo/store.js, `messages: 'none'`), jadi VN lama tidak bisa dicari
 * ulang lewat ID-nya. Karena itu handler handle/stickeraudio_ingat.js
 * mencatat setiap VN yang membalas stiker/gambar di sini, dan plugin .sa
 * membacanya sebagai cadangan.
 *
 * Yang disimpan hanya proto stiker/gambar yang dibalas (berisi directPath +
 * mediaKey untuk diunduh ulang), bukan medianya — jadi ringan.
 */

import fs from 'fs';
import path from 'path';

import { createBoundedMap } from './boundedStore.js';
import { extractMedia, getContextInfo } from './utils.js';

/** Jenis media yang bisa dijadikan stiker bersuara (sumber visual). */
const JENIS_VISUAL = new Set(['sticker', 'image', 'video']);

const ingatan = createBoundedMap({ max: 1000, ttl: 6 * 60 * 60 * 1000 });

/** Ekstensi file audio yang dikenali bila dikirim sebagai DOKUMEN. */
const EKSTENSI_AUDIO = /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac|amr|wma|3gp)$/i;

/**
 * Jenis media versi `.sa`: sama dengan extractMedia, tapi file audio yang
 * dikirim sebagai DOKUMEN (mis. lagu .mp3 lewat "Dokumen"/"File") dianggap
 * 'audio'. Tanpa ini, mp3 seperti itu terbaca 'document' dan .sa hanya
 * membalas cara pakai.
 * @returns {{ mediaType: string, mediaMessage: object } | null}
 */
function mediaSa(content) {
  const media = extractMedia(content);
  if (media?.mediaType !== 'document') return media;
  const m = media.mediaMessage || {};
  const audio = /^audio\//i.test(m.mimetype || '') || EKSTENSI_AUDIO.test(m.fileName || '');
  return audio ? { ...media, mediaType: 'audio' } : media;
}

const kunci = (remoteJid, id) => `${remoteJid}|${id}`;

/**
 * Ambil stiker/gambar yang dibalas oleh sebuah pesan audio.
 * @param {object} audioContent isi pesan audio (bentuk `{ audioMessage }`, atau
 *   `{ documentMessage }` untuk file audio)
 * @returns {{ quoted: object, stanzaId?: string, participant?: string } | null}
 */
function visualDibalasAudio(audioContent) {
  const media = mediaSa(audioContent);
  if (media?.mediaType !== 'audio') return null;

  const ctx = media.mediaMessage?.contextInfo ?? getContextInfo(audioContent);
  const quoted = ctx?.quotedMessage;
  if (!quoted) return null;

  const visual = extractMedia(quoted);
  if (!visual || !JENIS_VISUAL.has(visual.mediaType)) return null;
  // Tanpa kunci + lokasi CDN, media tidak bisa diunduh ulang — lebih baik
  // dianggap "tidak ada" supaya .sa jatuh ke pilihan dua langkah, daripada
  // memilih visual ini lalu gagal saat diunduh.
  const m = visual.mediaMessage;
  if (!m?.mediaKey || !(m.directPath || m.url)) return null;

  return { quoted, stanzaId: ctx.stanzaId, participant: ctx.participant };
}

/** Dipanggil handler untuk SETIAP pesan masuk. */
function ingatVisualDibalasVN(remoteJid, message) {
  const id = message?.key?.id;
  if (!remoteJid || !id) return;
  const hasil = visualDibalasAudio(message);
  if (hasil) ingatan.set(kunci(remoteJid, id), hasil);
}

/** Cari dari ingatan, berdasarkan ID pesan VN-nya. */
function cariVisualDibalasVN(remoteJid, idVN) {
  if (!remoteJid || !idVN) return null;
  return ingatan.get(kunci(remoteJid, idVN)) ?? null;
}

/* ------------------------------------------------------------------------
 * Pilihan dua langkah: stiker/gambar dan VN/audio yang sudah ada di chat,
 * tapi TIDAK saling membalas. User membalas salah satunya dengan `.sa`
 * (dicatat di sini), lalu membalas yang lain dengan `.sa` -> digabung.
 * Satu pilihan per user per chat; kedaluwarsa setelah MASA_PILIHAN.
 * ---------------------------------------------------------------------- */

const MASA_PILIHAN = 60 * 1000;
const pilihan = createBoundedMap({ max: 500, ttl: MASA_PILIHAN });

/**
 * @param {'visual'|'audio'} jenis
 * @param {{ quoted: object, stanzaId?: string, participant?: string }} media
 */
function simpanPilihan(remoteJid, user, jenis, media) {
  pilihan.set(kunci(remoteJid, user), { jenis, ...media });
}

function ambilPilihan(remoteJid, user) {
  return pilihan.get(kunci(remoteJid, user)) ?? null;
}

function hapusPilihan(remoteJid, user) {
  pilihan.delete(kunci(remoteJid, user));
}

/* ------------------------------------------------------------------------
 * Stiker suara yang pernah lewat (dikirim bot sendiri lewat .sa/.wm, atau
 * masuk dari orang lain): ID pesan -> audioMessage-nya.
 *
 * Dipakai `.wm`: saat stiker suara di-quote, WhatsApp bisa membuang
 * `audioMessage` dari quotedMessage, sehingga .wm tidak tahu stiker itu
 * bersuara dan suaranya hilang. Dengan ingatan ini audionya tetap ditemukan
 * lewat ID pesan yang dibalas (contextInfo.stanzaId).
 * ---------------------------------------------------------------------- */

const stikerSuara = createBoundedMap({ max: 1000, ttl: 6 * 60 * 60 * 1000 });

/*
 * Ingatan stiker suara JUGA disimpan ke disk (database/additional/
 * stiker_suara.json). Dulu hanya di RAM: setelah bot restart, semua stiker
 * suara lama terlupa, sehingga `.wm` / `.upch` pada stiker itu menganggapnya
 * stiker biasa ("suara TIDAK DITEMUKAN").
 *
 * audioMessage berisi Uint8Array (mediaKey, fileSha256, ...) dan bisa berisi
 * Long/BigInt (fileLength) — diubah ke base64 / number saat disimpan.
 */
const FILE_STIKER_SUARA = path.join('database', 'additional', 'stiker_suara.json');
const MAKS_DISK = 500;
const TTL_DISK = 14 * 24 * 60 * 60 * 1000; // media WhatsApp lama bisa kedaluwarsa

function keJson(_k, nilai) {
  const asli = this?.[_k];
  if (asli instanceof Uint8Array) return { __b64: Buffer.from(asli).toString('base64') };
  if (typeof asli === 'bigint') return Number(asli);
  if (asli && typeof asli === 'object' && 'low' in asli && 'high' in asli && Object.keys(asli).length <= 3) {
    return asli.high * 2 ** 32 + (asli.low >>> 0);
  }
  return nilai;
}

function dariJson(_k, nilai) {
  return nilai && typeof nilai === 'object' && typeof nilai.__b64 === 'string'
    ? Buffer.from(nilai.__b64, 'base64')
    : nilai;
}

let disk = null; // { [kunci]: { t: ms, audio } }
function muatDisk() {
  if (disk) return disk;
  try {
    disk = JSON.parse(fs.readFileSync(FILE_STIKER_SUARA, 'utf8'), dariJson) || {};
  } catch {
    disk = {};
  }
  return disk;
}

let timerSimpan = null;
function simpanDisk() {
  if (timerSimpan) return;
  timerSimpan = setTimeout(() => {
    timerSimpan = null;
    try {
      const batas = Date.now() - TTL_DISK;
      const entri = Object.entries(muatDisk())
        .filter(([, v]) => v?.t > batas)
        .slice(-MAKS_DISK);
      disk = Object.fromEntries(entri);
      fs.mkdirSync(path.dirname(FILE_STIKER_SUARA), { recursive: true });
      fs.writeFileSync(FILE_STIKER_SUARA, JSON.stringify(disk, keJson));
    } catch (error) {
      console.warn('[STIKER SUARA] ingatan gagal disimpan:', error?.message || error);
    }
  }, 2000);
  timerSimpan.unref?.();
}

/*
 * Dua kunci per stiker suara:
 *  - chat + ID pesan  : stiker yang di-reply di chat yang sama.
 *  - sidik file webp  : fileSha256 stiker. Tetap sama walau stiker di-forward,
 *    dikirim ulang, atau dipakai di chat lain (ID pesannya berbeda), jadi
 *    `.wm` / `.upch` tetap menemukan suaranya.
 */
function kunciSidik(fileSha256) {
  if (!fileSha256) return null;
  const b64 = typeof fileSha256 === 'string' ? fileSha256 : Buffer.from(fileSha256).toString('base64');
  return b64 ? `sha|${b64}` : null;
}

function simpanIngatan(k, audioMessage) {
  stikerSuara.set(k, audioMessage);
  const d = muatDisk();
  delete d[k]; // pindah ke urutan paling baru
  d[k] = { t: Date.now(), audio: audioMessage };
}

function ambilIngatan(k) {
  const diRam = stikerSuara.get(k);
  if (diRam) return diRam;
  const diDisk = muatDisk()[k];
  return diDisk?.audio && diDisk.t > Date.now() - TTL_DISK ? diDisk.audio : null;
}

/**
 * @param {Uint8Array|string} [fileSha256Stiker] sidik webp stiker (proto
 *   stickerMessage.fileSha256 / hasil upload)
 */
function ingatStikerSuara(remoteJid, id, audioMessage, fileSha256Stiker) {
  if (!audioMessage) return;
  const kunciList = [remoteJid && id ? kunci(remoteJid, id) : null, kunciSidik(fileSha256Stiker)].filter(Boolean);
  if (!kunciList.length) return;
  for (const k of kunciList) simpanIngatan(k, audioMessage);
  simpanDisk();
}

/** Cari lewat chat + ID pesan dulu, lalu lewat sidik file stiker. */
function cariStikerSuara(remoteJid, id, fileSha256Stiker) {
  const lewatId = remoteJid && id ? ambilIngatan(kunci(remoteJid, id)) : null;
  if (lewatId) return lewatId;
  const k = kunciSidik(fileSha256Stiker);
  return k ? ambilIngatan(k) : null;
}

/** Dipanggil handler: catat stiker suara yang masuk. */
function ingatStikerSuaraMasuk(remoteJid, message) {
  const media = extractMedia(message);
  if (media?.mediaType !== 'sticker') return;
  const audio = media.mediaMessage?.audioMessage;
  if (audio?.mediaKey) ingatStikerSuara(remoteJid, message?.key?.id, audio, media.mediaMessage?.fileSha256);
}

export {
  mediaSa,
  ingatStikerSuara,
  cariStikerSuara,
  ingatStikerSuaraMasuk,
  visualDibalasAudio,
  ingatVisualDibalasVN,
  cariVisualDibalasVN,
  simpanPilihan,
  ambilPilihan,
  hapusPilihan,
  MASA_PILIHAN,
};
