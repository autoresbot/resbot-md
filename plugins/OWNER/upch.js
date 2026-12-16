/**
 * .upch — Upload media ke SALURAN (WhatsApp Channel). Bot harus admin/owner
 * saluran tujuan.
 *
 * Media yang didukung: stiker, gambar, video, GIF, audio / VN, dokumen.
 *
 * Cara pakai:
 *   Balas media dengan `.upch <link saluran / ID @newsletter> [caption]`.
 *   Teks setelah link / ID dipakai sebagai caption (gambar/video/dokumen);
 *   bila kosong, caption asli media dipakai.
 *   Link / ID WAJIB setiap kali — `.upch` tanpa target hanya menampilkan
 *   bantuan (sengaja tidak ada "saluran terakhir", supaya media tidak
 *   terkirim ke saluran yang salah).
 *
 * Stiker SUARA (hasil .sa atau dari orang lain) dikirim lengkap dengan
 * suaranya. WhatsApp membuang suara dari stiker yang di-reply, jadi audionya
 * dicari di quotedMessage lalu di ingatan bot (lib/stickerAudioCache.js,
 * tersimpan di disk) — sama seperti `.wm`. Bila suaranya gagal diambil,
 * stiker tetap dikirim tanpa suara (dan user diberi tahu).
 *
 * Stiker dikirim lewat lib/stickerSuara.js (kirimStikerKeSaluran) — suaranya
 * ikut diunggah ke jalur media saluran (polos), jadi bisa diputar semua
 * penonton, bukan hanya yang pernah melihat stikernya di grup. Media lain
 * langsung lewat newsletter.send (jalur media saluran, tanpa enkripsi).
 */

import fs from 'fs';
import path from 'path';
import webpmux from 'node-webpmux';

import { reply, getContextInfo, extractMedia, downloadQuotedMedia } from '../../lib/utils.js';
import { audioDariStiker, bersihkanAudio, unduhAudioStiker, kirimStikerKeSaluran } from '../../lib/stickerSuara.js';
import { cariStikerSuara } from '../../lib/stickerAudioCache.js';

const webp = webpmux.default || webpmux;

const POLA_LINK = /(?:https?:\/\/)?(?:www\.)?whatsapp\.com\/channel\/([\w-]+)/i;
const POLA_JID = /(\d+@newsletter)/i;
const PERAN_BOLEH = new Set(['ADMIN', 'OWNER']);

/** Link / ID di teks -> metadata saluran (dengan peran bot di saluran itu). */
async function cariSaluran(newsletter, { link, jid }) {
  return link ? newsletter.fetchByInvite(link[1]) : newsletter.fetch(jid[1]);
}

/** Field asli yang diteruskan per jenis media (selain media & mimetype). */
const FIELD_MEDIA = {
  image: ['caption', 'width', 'height', 'jpegThumbnail'],
  video: ['caption', 'seconds', 'gifPlayback', 'width', 'height', 'jpegThumbnail'],
  audio: ['seconds', 'ptt', 'waveform'],
  document: ['caption', 'fileName', 'title', 'pageCount', 'jpegThumbnail'],
};

const MIME_BAWAAN = {
  image: 'image/jpeg',
  video: 'video/mp4',
  audio: 'audio/ogg; codecs=opus',
  document: 'application/octet-stream',
};

const NAMA_JENIS = {
  image: 'Gambar',
  video: 'Video',
  audio: 'Audio',
  document: 'Dokumen',
  sticker: 'Stiker',
};

/** Konten newsletter.send untuk media non-stiker, menyalin field aslinya. */
function kontenMedia(mediaType, mediaMessage, buffer, caption) {
  const konten = {
    type: mediaType,
    media: buffer,
    mimetype: mediaMessage?.mimetype || MIME_BAWAAN[mediaType],
  };
  for (const field of FIELD_MEDIA[mediaType] || []) {
    const nilai = mediaMessage?.[field];
    if (nilai === undefined || nilai === null) continue;
    // Angka dari proto bisa berupa Long -> jadikan number biasa.
    konten[field] = typeof nilai === 'object' && typeof nilai.toNumber === 'function' ? nilai.toNumber() : nilai;
  }
  if (caption && FIELD_MEDIA[mediaType]?.includes('caption')) {
    konten.caption = caption;
  }
  return konten;
}

/** Suara stiker yang dibalas (bila stiker suara), sama seperti .wm. */
function audioStikerDibalas(ctx, stickerMessage, remoteJid) {
  const asal = { stanzaId: ctx?.stanzaId, participant: ctx?.participant };
  const audio =
    audioDariStiker(stickerMessage) ||
    bersihkanAudio(cariStikerSuara(remoteJid, ctx?.stanzaId, stickerMessage?.fileSha256));
  return audio ? { audio, asal } : null;
}

async function isAnimasi(buffer) {
  try {
    const img = new webp.Image();
    await img.load(buffer);
    return !!img.hasAnim;
  } catch {
    return false;
  }
}

function teksBantuan(cmd) {
  return (
    `📢 *${cmd}* — upload media ke saluran (bot harus admin saluran)\n\n` +
    `*Cara pakai:*\n` +
    `Balas stiker / gambar / video / audio / dokumen dengan\n` +
    `*${cmd} https://whatsapp.com/channel/xxxx [caption]*\n` +
    `atau *${cmd} 1203xxxx@newsletter [caption]*\n\n` +
    `_Link / ID saluran wajib diisi setiap kali._\n` +
    `_Caption kosong = caption asli media yang dipakai._\n` +
    `_Stiker bersuara (hasil .sa) ikut terkirim dengan suaranya._`
  );
}

async function handle(sock, messageInfo) {
  const { m, remoteJid, message, prefix, command, content } = messageInfo;
  const cmd = prefix + command;
  const teks = String(content || '').trim();

  const newsletter = sock.zapo?.newsletter;
  if (!newsletter) return reply(m, '_❌ Fitur saluran tidak tersedia di koneksi bot ini._');

  const ctx = getContextInfo(message);
  const media = extractMedia(ctx?.quotedMessage ?? {});
  const jenis = media?.mediaType;
  if (!jenis || !NAMA_JENIS[jenis]) return reply(m, teksBantuan(cmd));

  // Link / ID saluran WAJIB — tidak ada saluran bawaan / saluran terakhir.
  const target = { link: teks.match(POLA_LINK), jid: teks.match(POLA_JID) };
  if (!target.link && !target.jid) return reply(m, teksBantuan(cmd));
  const caption = teks
    .replace(target.link?.[0] ?? target.jid?.[0] ?? '', '')
    .trim();

  await sock.sendMessage(remoteJid, { react: { text: '⏰', key: message.key } });

  let mediaPath;
  try {
    // 1. Saluran tujuan + pastikan bot admin.
    let info;
    try {
      info = await cariSaluran(newsletter, target);
    } catch (error) {
      console.warn('[UPCH] saluran tidak ditemukan:', error?.message || error);
      return reply(m, '_❌ Saluran tidak ditemukan. Pastikan link / ID saluran benar._');
    }
    if (!info?.jid) return reply(m, '_❌ Saluran tidak ditemukan. Pastikan link / ID saluran benar._');
    if (info.viewerRole && !PERAN_BOLEH.has(info.viewerRole)) {
      return reply(
        m,
        `_❌ Bot bukan admin di saluran *${info.name || info.jid}* (peran: ${info.viewerRole}).\n` +
          `Jadikan nomor bot admin saluran dulu._`,
      );
    }

    // 2. Unduh media yang dibalas.
    const namaFile = await downloadQuotedMedia(message);
    mediaPath = namaFile ? path.join('tmp', namaFile) : null;
    if (!mediaPath || !fs.existsSync(mediaPath)) throw new Error(`${NAMA_JENIS[jenis]} gagal diunduh.`);
    const buffer = fs.readFileSync(mediaPath);

    let catatan = '';
    let label = NAMA_JENIS[jenis];

    if (jenis === 'sticker') {
      // Stiker (+ suaranya bila stiker suara).
      let audio = null;
      const suara = audioStikerDibalas(ctx, media.mediaMessage, remoteJid);
      if (suara) {
        try {
          audio = {
            buffer: await unduhAudioStiker(remoteJid, suara.audio, suara.asal),
            mimetype: suara.audio.mimetype,
            seconds: suara.audio.seconds,
          };
        } catch (error) {
          console.warn('[UPCH] suara stiker gagal diambil:', error?.message || error);
          catatan = '\n\n_⚠️ Suara stiker gagal diambil, dikirim tanpa suara._';
        }
      }
      await kirimStikerKeSaluran(sock, info.jid, {
        webpBuffer: buffer,
        isAnimated: await isAnimasi(buffer),
        audio,
      });
      if (audio) label = 'Stiker bersuara';
    } else {
      const konten = kontenMedia(jenis, media.mediaMessage, buffer, caption);
      if (jenis === 'video' && konten.gifPlayback) label = 'GIF';
      if (jenis === 'audio' && konten.ptt) label = 'Pesan suara';
      await newsletter.send(info.jid, konten);
    }

    await sock.sendMessage(remoteJid, { react: { text: '✅', key: message.key } });
    return reply(m, `_✅ ${label} terkirim ke saluran *${info.name || info.jid}*._${catatan}`);
  } catch (error) {
    console.error('[UPCH] gagal:', error);
    await sock.sendMessage(remoteJid, { react: { text: '❌', key: message.key } });
    return reply(m, `_❌ Gagal upload ${NAMA_JENIS[jenis].toLowerCase()} ke saluran._\n\n${error?.message || error}`);
  } finally {
    if (mediaPath) fs.rmSync(mediaPath, { force: true });
  }
}

export default {
  handle,
  Commands: ['upch', 'upsaluran'],
  OnlyPremium: false,
  OnlyOwner: true,
};
