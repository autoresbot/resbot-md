/**
 * Helper bersama untuk STIKER SUARA (sound sticker WhatsApp), dipakai oleh
 * `.sa` (plugins/MAKER/stickeraudio.js), `.wm` (plugins/MAKER/wm.js) dan
 * `.upch` (plugins/OWNER/upch.js, kirim stiker ke saluran).
 *
 * Bentuk pesannya: `{ stickerMessage: { ...media webp, audioMessage: {...} } }`.
 * Sudah diuji di WhatsApp sungguhan (2026-11-25): bentuk ini berhasil.
 * Pembungkus `{ audioStickerMessage: { message: { stickerMessage } } }` justru
 * membuat bot hanya menampilkan ⏰ tanpa hasil maupun error — JANGAN dipakai.
 *
 * zapo-js (>= 1.12.1) belum punya builder khusus, jadi medianya diunggah
 * manual lewat `sock.waUploadToServer` (= client.message.upload) lalu dikirim
 * sebagai proto mentah — lib/zapo/content.js meneruskannya apa adanya.
 * (Untuk SALURAN suaranya diunggah lewat jalur media saluran — lihat bagian
 * SALURAN di bawah.)
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import webpmux from 'node-webpmux';

import { downloadQuotedMedia } from './utils.js';
import { ingatStikerSuara } from './stickerAudioCache.js';

const webp = webpmux.default || webpmux;

export const MIME_AUDIO_STIKER = 'audio/ogg; codecs=opus';

/** Field hasil upload zapo -> field media di proto. */
export function fieldMedia(up, mimetype) {
  return {
    url: up.url,
    directPath: up.directPath,
    mediaKey: up.mediaKey,
    fileSha256: up.fileSha256,
    fileEncSha256: up.fileEncSha256,
    fileLength: up.fileLength,
    mediaKeyTimestamp: up.mediaKeyTimestamp,
    mimetype,
  };
}

/**
 * Ambil audioMessage dari stiker suara yang SUDAH ADA.
 * `contextInfo` dibuang supaya balasan/mention lama tidak ikut terbawa.
 *
 * @param {object} stickerMessage proto stickerMessage
 * @returns {object|null} audioMessage, atau null bila bukan stiker suara /
 *   datanya tidak lengkap untuk diunduh
 */
export function audioDariStiker(stickerMessage) {
  return bersihkanAudio(stickerMessage?.audioMessage);
}

/** audioMessage yang bisa diunduh (punya kunci + lokasi CDN), tanpa contextInfo. */
export function bersihkanAudio(audio) {
  if (!audio) return null;
  if (!audio.mediaKey || !(audio.directPath || audio.url)) return null;
  const { contextInfo: _buang, ...bersih } = audio;
  return bersih;
}

/**
 * Unduh audio dari stiker suara lama, lalu unggah ulang dengan kunci baru —
 * jalurnya sama dengan `.sa` (yang sudah terbukti bersuara di WhatsApp).
 *
 * Memakai ulang field CDN lama apa adanya ("seperti forward") ternyata
 * menghasilkan stiker TANPA suara saat diuji, jadi tidak dipakai lagi.
 *
 * `asal` = ID & pengirim pesan stiker aslinya. Dipakai downloadMediaToFile
 * untuk meminta WhatsApp mengunggah ulang media yang sudah kedaluwarsa
 * (requestMediaReupload) — dengan ID palsu permintaan itu pasti gagal.
 *
 * @param {{ stanzaId?: string, participant?: string }} [asal]
 * @returns {Promise<object>} audioMessage baru, siap ditempel ke stiker
 */
export async function unggahUlangAudio(sock, remoteJid, audioLama, asal = {}) {
  const buffer = await unduhAudioStiker(remoteJid, audioLama, asal);
  const mimetype = audioLama.mimetype || MIME_AUDIO_STIKER;
  const up = await sock.waUploadToServer(buffer, { type: 'audio', mimetype });
  return {
    ...fieldMedia(up, mimetype),
    seconds: audioLama.seconds ?? undefined,
    ptt: false,
    ...(up.streamingSidecar ? { streamingSidecar: up.streamingSidecar } : {}),
  };
}

/**
 * Unduh (dekripsi) audio milik stiker suara yang sudah ada.
 * `asal` sama dengan di unggahUlangAudio.
 * @returns {Promise<Buffer>}
 */
export async function unduhAudioStiker(remoteJid, audioLama, asal = {}) {
  const namaFile = await downloadQuotedMedia({
    key: { remoteJid, id: asal.stanzaId },
    message: {
      extendedTextMessage: {
        text: '',
        contextInfo: {
          stanzaId: asal.stanzaId,
          participant: asal.participant,
          quotedMessage: { audioMessage: audioLama },
        },
      },
    },
  });
  const filePath = namaFile ? path.join('tmp', namaFile) : null;
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error('Suara stiker tidak bisa diunduh.');
  }

  try {
    return fs.readFileSync(filePath);
  } finally {
    fs.rmSync(filePath, { force: true });
  }
}

/* ------------------------------------------------------------------------
 * SALURAN (newsletter) — dipakai `.upch` (plugins/OWNER/upch.js).
 *
 * Stiker dikirim lewat `newsletter.send` (zapo mengunggah webp ke jalur
 * media saluran /m1/v/t24/..., polos tanpa enkripsi). Suaranya diunggah ke
 * jalur media saluran yang SAMA (/newsletter/newsletter-audio, polos, tanpa
 * mediaKey) lalu ditempel sebagai stickerMessage.audioMessage.
 *
 * Diuji di WhatsApp (2026-12-06), BERSUARA untuk semua penonton saluran.
 *
 * KOREKSI catatan lama (2026-12-02): dulu suara diunggah TERENKRIPSI lewat
 * jalur chat (waUploadToServer, /v/t62.7114-24/...enc, punya mediaKey) dan
 * tampak "bersuara" — ternyata hanya karena CACHE: HP yang sudah pernah
 * memutar stiker itu di grup memakai salinan lokal (fileSha256 sama). Penonton
 * saluran yang belum pernah melihatnya di grup mendapat "tidak bisa memutar
 * suara stiker", karena media saluran diunduh sebagai file polos.
 * Pembungkus audioStickerMessage dan VN terpisah juga tidak dipakai.
 * ---------------------------------------------------------------------- */

let cacheMediaConn = null;

/** media_conn (host + token upload) lewat IQ mentah — sama seperti getMediaConn zapo. */
async function mediaConn(client) {
  if (cacheMediaConn && Date.now() + 30_000 < cacheMediaConn.expiresAtMs) return cacheMediaConn;
  const res = await client.lowlevel.query(
    {
      tag: 'iq',
      attrs: { to: 's.whatsapp.net', type: 'set', xmlns: 'w:m' },
      content: [{ tag: 'media_conn', attrs: {} }],
    },
    20_000,
  );
  const node = (Array.isArray(res?.content) ? res.content : []).find((c) => c.tag === 'media_conn');
  const auth = node?.attrs?.auth;
  const ttl = Number(node?.attrs?.ttl) || 0;
  const hosts = (Array.isArray(node?.content) ? node.content : [])
    .filter((h) => h.tag === 'host' && h.attrs?.hostname)
    .map((h) => ({ hostname: h.attrs.hostname, isFallback: h.attrs.type === 'fallback' }));
  if (!auth || !ttl || !hosts.length) throw new Error('media_conn tidak valid');
  cacheMediaConn = { auth, hosts, expiresAtMs: ttl >= 1e9 ? ttl * 1000 : Date.now() + ttl * 1000 };
  return cacheMediaConn;
}

/**
 * Upload polos ke jalur media saluran (/newsletter/newsletter-<jenis>), persis
 * seperti uploadNewsletterMedia di zapo (yang tidak diekspor). Tanpa mediaKey.
 * @returns {Promise<{ url, directPath, fileSha256: Buffer, fileLength: number }>}
 */
async function unggahMediaSaluran(client, buffer, jenis, mimetype) {
  let terakhir;
  for (let coba = 0; coba < 2; coba++) {
    if (coba) cacheMediaConn = null; // token kedaluwarsa? ambil ulang sekali
    const conn = await mediaConn(client);
    const sha = crypto.createHash('sha256').update(buffer).digest();
    const token = sha.toString('base64url');
    const mediaId = String(crypto.randomInt(0, 2 ** 47));
    for (const host of [...conn.hosts].sort((a, b) => a.isFallback - b.isFallback)) {
      const url =
        `https://${host.hostname}/newsletter/newsletter-${jenis}/${token}` +
        `?auth=${encodeURIComponent(conn.auth)}&token=${encodeURIComponent(token)}&media_id=${mediaId}`;
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': mimetype,
            'content-length': String(buffer.length),
            origin: 'https://web.whatsapp.com',
          },
          body: buffer,
          signal: AbortSignal.timeout(60_000),
        });
        const teks = await res.text();
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${teks.slice(0, 200)}`);
        const json = JSON.parse(teks);
        if (!json.url || !json.direct_path) throw new Error('respons upload tanpa url/direct_path');
        return { url: json.url, directPath: json.direct_path, fileSha256: sha, fileLength: buffer.length };
      } catch (error) {
        terakhir = error;
      }
    }
  }
  throw new Error(`Upload suara ke jalur saluran gagal: ${terakhir?.message || terakhir}`);
}

/**
 * Kirim stiker (bersuara bila `audio` ada) ke saluran. Bot harus admin.
 *
 * @param {object} opsi
 * @param {Buffer} opsi.webpBuffer
 * @param {boolean} opsi.isAnimated
 * @param {{ buffer: Buffer, mimetype?: string, seconds?: number }|null} [opsi.audio]
 */
export async function kirimStikerKeSaluran(sock, newsletterJid, { webpBuffer, isAnimated, audio }) {
  let audioMessage;
  if (audio?.buffer) {
    const mimetype = audio.mimetype || MIME_AUDIO_STIKER;
    const up = await unggahMediaSaluran(sock.zapo, audio.buffer, 'audio', mimetype);
    audioMessage = {
      url: up.url,
      directPath: up.directPath,
      mimetype,
      fileSha256: up.fileSha256,
      fileLength: up.fileLength,
      seconds: audio.seconds ?? undefined,
      ptt: false,
    };
  }

  return sock.zapo.newsletter.send(newsletterJid, {
    type: 'sticker',
    media: webpBuffer,
    mimetype: 'image/webp',
    ...(await ukuranWebp(webpBuffer)),
    isAnimated: !!isAnimated,
    ...(audioMessage ? { audioMessage } : {}),
  });
}

/**
 * Ukuran asli webp. Stiker dari .sa selalu 512x512, tapi `.wm` meneruskan
 * stiker orang lain apa adanya — ukurannya bisa berbeda, dan metadata yang
 * salah membuat placeholder/aspect ratio di klien keliru.
 */
async function ukuranWebp(webpBuffer) {
  try {
    const img = new webp.Image();
    await img.load(webpBuffer);
    if (img.width > 0 && img.height > 0) return { width: img.width, height: img.height };
  } catch {
    // tidak terbaca -> pakai ukuran standar stiker
  }
  return { width: 512, height: 512 };
}

/**
 * Unggah webp stiker lalu kirim sebagai stiker suara.
 *
 * @param {object} sock
 * @param {string} remoteJid
 * @param {object} opsi
 * @param {Buffer} opsi.webpBuffer  webp stiker (sudah ber-EXIF paket)
 * @param {boolean} opsi.isAnimated
 * @param {object} opsi.audioMessage proto audioMessage (hasil upload / audioDariStiker)
 * @param {object} [opsi.quoted]     pesan yang dibalas
 * @param {(nama: string, ms: number|null, fn: Function) => Promise<any>} [opsi.langkah]
 *   pembungkus timeout + log (dipakai .sa); default langsung dijalankan
 */
export async function kirimStikerSuara(
  sock,
  remoteJid,
  { webpBuffer, isAnimated, audioMessage, quoted, langkah = (_n, _ms, fn) => fn() },
) {
  const upSticker = await langkah('upload stiker', 60_000, () =>
    sock.waUploadToServer(webpBuffer, { type: 'sticker', mimetype: 'image/webp' }),
  );

  const stickerMessage = {
    ...fieldMedia(upSticker, 'image/webp'),
    ...(await ukuranWebp(webpBuffer)),
    isAnimated: !!isAnimated,
    audioMessage,
  };

  // Pengiriman SENGAJA tanpa batas waktu (ms = null): kalau dibatalkan oleh
  // timeout, pesannya tetap bisa sampai belakangan — user melihat "gagal"
  // DAN stikernya. zapo sendiri sudah punya ack timeout.
  const hasil = await langkah('kirim stiker suara', null, () =>
    sock.sendMessage(remoteJid, { stickerMessage }, quoted ? { quoted } : {}),
  );

  // Ingat audionya, supaya `.wm` pada stiker ini tetap menemukan suaranya
  // walau WhatsApp membuang audioMessage dari quotedMessage.
  ingatStikerSuara(remoteJid, hasil?.key?.id, audioMessage, upSticker.fileSha256);
  return hasil;
}
