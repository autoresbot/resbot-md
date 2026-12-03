/**
 * .sa — Sticker Audio (sound sticker WhatsApp).
 *
 * Cara pakai (urutan sama dengan teksBantuan: dari yang paling mudah):
 *  1. Kirim GAMBAR dengan caption `.sa <teks>`, atau balas gambar/stiker dengan
 *     `.sa <teks>` -> suaranya dibuat dari teks seperti .vn (/api/tts, cadangan
 *     Google TTS) — lihat getVoiceBuffer di plugins/AI/vn.js.
 *  2. Stiker/gambar dan VN/audio yang sudah ada di chat tapi TIDAK saling
 *     membalas: balas salah satunya dengan `.sa` (dipilih & diingat 1 menit),
 *     lalu balas yang lain dengan `.sa` -> digabung. Urutan bebas.
 *     `.sa batal` menghapus pilihan.
 *  3. Balas dengan `.sa` sebuah VN/audio yang SENDIRINYA membalas stiker atau
 *     gambar -> stiker/gambar itu + suara VN-nya. Stiker yang dibalas VN dicari
 *     di pesan itu sendiri, atau dari ingatan handle/stickeraudio_ingat.js
 *     (lihat lib/stickerAudioCache.js).
 *  4. BALAS sebuah VN/audio sambil melampirkan GAMBAR dengan caption `.sa`
 *     -> stiker dari gambar itu + suara dari VN/audio yang dibalas.
 *     (WhatsApp mengizinkan membalas pesan dengan media: geser VN-nya, lalu
 *     lampirkan gambar.)
 *
 * "VN/audio" di atas juga mencakup file audio yang dikirim sebagai DOKUMEN
 * (mis. lagu .mp3 lewat menu File) — lihat mediaSa di lib/stickerAudioCache.js.
 *
 * Tanpa APIKEY semua cara tetap jalan: suara teks langsung memakai Google TTS.
 *
 * VIDEO/GIF diperlakukan seperti gambar (sumber visual), hanya saja hasilnya
 * stiker animasi (hingga DURASI_MAKS detik, dipendekkan bila gagal) dan suara
 * bawaannya adalah suara video itu sendiri. Urutan sumber suara untuk video:
 *   VN yang dibalas / VN yang sudah dipilih -> teks `.sa <teks>` (TTS)
 *   -> suara video itu sendiri.
 *
 * Hasilnya stiker yang berbunyi saat diputar (fitur "sound sticker" WhatsApp).
 *
 * Cara mengirim stiker suaranya (upload manual + proto mentah) ada di
 * lib/stickerSuara.js, dipakai bersama dengan `.wm`.
 *
 * Catatan: penerima hanya mendengar suaranya bila WhatsApp-nya sudah mendapat
 * fitur sound sticker (masih bertahap / di-rollout lewat AB props). Di klien
 * lama tampil sebagai stiker biasa tanpa suara.
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { spawn } from 'child_process';
import ff from 'fluent-ffmpeg';
import { path as ffmpegPath } from '@ffmpeg-installer/ffmpeg';
import webpmux from 'node-webpmux';

import config from '../../config.js';
import mess from '../../strings.js';
import { isOwner, isPremiumUser, findUser, updateUser } from '../../lib/users.js';
import { findGroup } from '../../lib/group.js';
import { imageToWebp, writeExif, BATAS_STIKER_ANIMASI } from '../../lib/exif.js';
import {
  downloadQuotedMedia,
  downloadMedia,
  getContextInfo,
  extractMedia,
} from '../../lib/utils.js';
import { getVoiceBuffer } from '../AI/vn.js';
import {
  mediaSa,
  visualDibalasAudio,
  cariVisualDibalasVN,
  simpanPilihan,
  ambilPilihan,
  hapusPilihan,
  MASA_PILIHAN,
} from '../../lib/stickerAudioCache.js';
import { fieldMedia, kirimStikerSuara, MIME_AUDIO_STIKER as MIME_AUDIO } from '../../lib/stickerSuara.js';

ff.setFfmpegPath(ffmpegPath);

const webp = webpmux.default || webpmux;

/**
 * Durasi maksimal stiker & suaranya (detik); yang lebih panjang dipotong.
 *
 * UJI COBA 30 detik. Riwayat: sempat diturunkan ke 5 detik (teardown APK
 * menyebut suara stiker animasi maks 5 dtk), tapi penyebab suara tidak bisa
 * diputar ternyata timestamp audio negatif (lihat ekstrakAudio), bukan
 * durasi. Batas sungguhan WhatsApp belum diketahui — bila suara 30 dtk tidak
 * bisa diputar, turunkan lagi (10 / 5).
 *
 * Untuk VIDEO, stikernya tetap harus <= 500 KB, jadi video panjang otomatis
 * memakai fps/kualitas lebih rendah, atau durasinya dipendekkan bila tetap
 * tidak muat (lihat stikerDariVideo); suaranya ikut dipotong sepanjang
 * stiker yang akhirnya dipakai.
 */
const DURASI_MAKS = 30;

/**
 * Stiker dari GAMBAR dibuat sebagai webp ANIMASI (2 frame identik) alih-alih
 * stiker diam. Stiker suara resmi WhatsApp berasal dari klip animasi, dan
 * belum pasti klien mau memutar suara pada stiker diam. Kalau ternyata stiker
 * diam juga bersuara, boleh diganti false.
 */
const GAMBAR_ANIMASI = true;

function fileSementara(ext) {
  return path.join(os.tmpdir(), `sa_${crypto.randomBytes(6).toString('hex')}.${ext}`);
}

function hapus(...files) {
  for (const f of files) {
    if (typeof f !== 'string') continue;
    try {
      fs.unlinkSync(f);
    } catch {
      // sudah tidak ada
    }
  }
}

/**
 * Ubah VN/audio/TTS -> ogg/opus mono (format voice WhatsApp), dipotong
 * `maks` detik (default DURASI_MAKS). `noVideo` membuang cover art yang sering ada di mp3.
 * @param {string} label subjek untuk pesan error, mis. "Audio itu"
 * @returns {Promise<{ file: string, seconds: number }>}
 */
function ekstrakAudio(inputPath, label, maks = DURASI_MAKS) {
  const out = fileSementara('ogg');
  let durasiInput = 0;
  const bisu = () => new Error(`${label} tidak punya suara.`);

  return new Promise((resolve, reject) => {
    // timeout ffmpeg (detik) < batas langkah (60 dtk): ffmpeg yang macet
    // DIBUNUH dan berkas keluarannya dihapus di handler 'error', alih-alih
    // terus berjalan dan meninggalkan .ogg yatim di folder temp.
    ff(inputPath, { timeout: 50 })
      .noVideo()
      // Timestamp audio dihitung ulang dari 0. Audio AAC dari sebagian video
      // (contoh 1.mp4/2.mp4) punya PTS awal sedikit NEGATIF (priming/edit
      // list), sehingga .ogg-nya "start: -0.00004" (granule halaman pertama
      // < pre-skip Opus). Stiker terkirim tapi suaranya TIDAK bisa diputar
      // WhatsApp. Video yang suaranya bisa (bisa.mp4/bisa2.mp4) start-nya >= 0.
      .audioFilters('asetpts=N/SR/TB')
      .audioCodec('libopus')
      .audioChannels(1)
      .audioFrequency(48000)
      .audioBitrate('64k')
      .duration(maks)
      .format('ogg')
      .on('codecData', (data) => {
        const [h = 0, m = 0, s = 0] = String(data?.duration || '0')
          .split(':')
          .map(Number);
        durasiInput = h * 3600 + m * 60 + s;
      })
      .on('error', (err) => {
        hapus(out);
        const pesan = String(err?.message || err);
        reject(/does not contain any stream|matches no streams|no audio/i.test(pesan) ? bisu() : err);
      })
      .on('end', () => {
        if (!fs.existsSync(out) || fs.statSync(out).size === 0) {
          hapus(out);
          return reject(bisu());
        }
        const panjang = durasiInput ? Math.min(durasiInput, maks) : maks;
        resolve({ file: out, seconds: Math.max(1, Math.round(panjang)), panjang });
      })
      .save(out);
  });
}

const metaPaket = () => ({ packname: config.sticker_packname, author: config.sticker_author });

/**
 * Gambar -> webp stiker 512x512. Bila GAMBAR_ANIMASI, dibungkus jadi animasi
 * 2 frame sepanjang durasi audio — tanpa ffmpeg (sharp lewat imageToWebp +
 * node-webpmux), karena ffmpeg bawaan bisa SIGSEGV di sebagian panel.
 */
async function stikerDariGambar(imagePath, detikAudio) {
  const hasil = await imageToWebp(fs.readFileSync(imagePath));
  const statis = Buffer.isBuffer(hasil) ? hasil : fs.readFileSync(hasil);

  let webpBuffer = statis;
  if (GAMBAR_ANIMASI) {
    const frame = await webp.Image.generateFrame({
      buffer: statis,
      delay: Math.round((detikAudio * 1000) / 2),
    });
    webpBuffer = await webp.Image.save(null, {
      width: 512,
      height: 512,
      frames: [frame, { ...frame }],
      loops: 0,
      bgColor: [0, 0, 0, 0],
    });
  }

  return { ...(await pasangPaket(webpBuffer)), isAnimated: GAMBAR_ANIMASI };
}

/**
 * Webp -> webp dengan paket stiker bot (EXIF dari config.sticker_packname /
 * sticker_author, sama seperti .s). EXIF lama (paket milik orang lain)
 * diganti. writeExif menyisipkannya di level chunk, jadi frame animasi &
 * transparansinya tidak disentuh.
 */
async function pasangPaket(webpBuffer) {
  // writeExif mengembalikan undefined bila packname & author kosong.
  const tmp = await writeExif({ mimetype: 'image/webp', data: webpBuffer }, metaPaket());
  return { webpBuffer: tmp ? fs.readFileSync(tmp) : webpBuffer, tmp };
}

/**
 * Stiker yang sudah ada -> stiker bersuara.
 * Stiker animasi: frame-nya dipakai apa adanya, hanya paketnya diganti paket
 * bot. Stiker diam diperlakukan seperti gambar (dibungkus animasi bila
 * GAMBAR_ANIMASI).
 */
async function stikerDariStiker(stickerPath, detikAudio) {
  const buffer = fs.readFileSync(stickerPath);
  const img = new webp.Image();
  try {
    await img.load(buffer);
  } catch {
    // Bukan webp yang bisa dibaca -> coba jalur gambar biasa.
    return stikerDariGambar(stickerPath, detikAudio);
  }
  if (img.hasAnim) return { ...(await pasangPaket(buffer)), isAnimated: true };
  return stikerDariGambar(stickerPath, detikAudio);
}

/* ------------------------------------------------------------------------
 * Stiker dari VIDEO.
 *
 * Dulu: 4 durasi x 4–5 tingkat kualitas dicoba satu per satu (sampai 17x
 * encode ffmpeg) dan ffmpeg-nya tidak pernah dibunuh. Di panel yang CPU-nya
 * lambat, video ramai gerak (contoh 2.mp4) bisa macet > 8 menit.
 *
 * Sekarang ukurannya DITAKSIR dulu dari potongan pendek (2 dtk), lalu
 * langsung dipilih fps/kualitas/durasi yang muat — biasanya cukup 1 encode
 * penuh, paling banyak ENCODE_MAKS. Tiap ffmpeg dibunuh setelah
 * BATAS_ENCODE_DETIK, dan seluruh proses dibatasi BATAS_STIKER_VIDEO_MS.
 *
 * Video selalu dipotong TENGAH jadi kotak lalu diperbesar ke 512x512, jadi
 * video portrait/landscape mengisi penuh stiker (tidak ada pinggiran
 * transparan).
 * ---------------------------------------------------------------------- */

/** Ukuran yang dituju, sedikit di bawah batas WhatsApp (cadangan taksiran meleset). */
const TARGET_STIKER = Math.floor(BATAS_STIKER_ANIMASI * 0.92);
const DETIK_SAMPEL = 2;
const ENCODE_MAKS = 3;
const BATAS_ENCODE_DETIK = 40;
const BATAS_STIKER_VIDEO_MS = 100_000;

/**
 * Tingkat kualitas, dari yang terbaik. `kali` = taksiran ukuran per frame
 * relatif terhadap q 50 (compression_level 6; diukur dari 1.mp4, 2.mp4,
 * bisa2.mp4: q35 ~0,85x, q20 ~0,69x, q10 ~0,58x).
 *
 * KELANCARAN DIUTAMAKAN: fps tidak pernah di bawah 10. Dulu fps diturunkan
 * sampai 2 supaya video 30 dtk muat di 500 KB -> stiker patah-patah. Batas
 * 500 KB tidak cukup untuk 512x512 yang lancar DAN panjang (10-12 fps hanya
 * muat ~5-9 dtk, tergantung ramainya video), jadi bila tidak muat,
 * DURASINYA yang dipendekkan (suara ikut dipotong sepanjang stiker).
 */
const TINGKAT_VIDEO = [
  { fps: 15, q: 50, kali: 1 },
  { fps: 15, q: 35, kali: 0.85 },
  { fps: 12, q: 35, kali: 0.85 },
  { fps: 12, q: 20, kali: 0.69 },
  { fps: 10, q: 20, kali: 0.69 },
  { fps: 10, q: 10, kali: 0.58 },
];

/** Durasi lebih pendek, dipakai hanya bila tingkat terendah pun tidak muat. */
const DURASI_CADANGAN = [25, 20, 15, 12, 10, 9, 8, 7, 6, 5, 4, 3];

/**
 * Daftar pilihan (durasi + tingkat) urut dari kualitas terbaik: durasi penuh
 * dengan semua tingkat dulu, baru durasi dipendekkan di tingkat terendah
 * (yang tetap >= 10 fps).
 */
function daftarPilihan(panjang) {
  const pilihan = TINGKAT_VIDEO.map((t) => ({ ...t, durasi: panjang }));
  const terendah = TINGKAT_VIDEO[TINGKAT_VIDEO.length - 1];
  for (const d of DURASI_CADANGAN) if (d < panjang) pilihan.push({ ...terendah, durasi: d });
  return pilihan;
}

/** Jumlah frame & panjang (detik) webp animasi. */
async function infoAnimasi(webpBuffer) {
  try {
    const img = new webp.Image();
    await img.load(webpBuffer);
    const frames = img.frames?.length || 0;
    return { frames, panjang: (img.frames || []).reduce((a, f) => a + (f.delay || 0), 0) / 1000 };
  } catch {
    return { frames: 0, panjang: 0 };
  }
}

/**
 * Deteksi garis hitam yang "tertanam" di video (mis. video landscape yang
 * ditempel di bingkai portrait hitam — contoh 1.mp4). Tanpa ini, potong
 * tengah tetap menyisakan pita hitam atas-bawah.
 *
 * Hanya membaca DETIK_BINGKAI detik pertama (decode saja, cepat).
 * @returns {Promise<string|null>} filter `crop=w:h:x:y`, atau null bila tidak ada
 */
const DETIK_BINGKAI = 3;
function deteksiBingkai(videoPath) {
  return new Promise((resolve) => {
    let log = '';
    let proses;
    try {
      proses = spawn(ffmpegPath, [
        '-hide_banner', '-t', String(DETIK_BINGKAI), '-i', videoPath,
        '-vf', 'cropdetect=24:2:0', '-an', '-f', 'null', '-',
      ]);
    } catch {
      return resolve(null);
    }
    const timer = setTimeout(() => proses.kill('SIGKILL'), 15_000);
    proses.stderr.on('data', (d) => {
      log += d;
      if (log.length > 200_000) log = log.slice(-20_000);
    });
    proses.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    proses.on('close', () => {
      clearTimeout(timer);
      const semua = [...log.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)];
      const ukuran = log.match(/Video:.*?(\d{2,5})x(\d{2,5})/);
      if (!semua.length || !ukuran) return resolve(null);
      const [, w, h, x, y] = semua[semua.length - 1].map(Number);
      const [W, H] = [Number(ukuran[1]), Number(ukuran[2])];
      // Abaikan bila hampir tidak ada yang dipotong, atau hasilnya janggal
      // (video yang memang gelap bisa terdeteksi sebagai "bingkai" kecil).
      const berarti = w * h < W * H * 0.95;
      const wajar = w >= W * 0.3 && h >= H * 0.3;
      resolve(berarti && wajar ? `crop=${w}:${h}:${x}:${y},` : null);
    });
  });
}

/**
 * Satu kali encode video -> webp 512x512 (buang garis hitam, potong tengah
 * jadi kotak). ffmpeg dibunuh setelah BATAS_ENCODE_DETIK supaya tidak
 * tertinggal jalan di belakang.
 * @param {string} [bingkai] hasil deteksiBingkai (filter crop + koma)
 * @returns {Promise<{ buffer: Buffer, durasiVideo: number }>}
 */
function encodeVideo(videoPath, { fps, q, durasi }, bingkai = '') {
  const out = fileSementara('webp');
  let durasiVideo = 0;
  return new Promise((resolve, reject) => {
    ff(videoPath, { timeout: BATAS_ENCODE_DETIK })
      .on('codecData', (data) => {
        const [h = 0, m = 0, s = 0] = String(data?.duration || '0').split(':').map(Number);
        durasiVideo = h * 3600 + m * 60 + s;
      })
      .on('error', (err) => {
        hapus(out);
        const pesan = String(err?.message || err);
        reject(
          /timeout|SIGKILL/i.test(pesan)
            ? new Error('Video terlalu berat diproses server. Coba video yang lebih pendek/ringan.')
            : err,
        );
      })
      .on('end', () => {
        try {
          resolve({ buffer: fs.readFileSync(out), durasiVideo });
        } catch (error) {
          reject(error);
        } finally {
          hapus(out);
        }
      })
      .addOutputOptions([
        '-vcodec',
        'libwebp',
        '-vf',
        `${bingkai || ''}crop='min(iw,ih)':'min(iw,ih)',scale=512:512,fps=${fps},format=yuva420p`,
        '-lossless',
        '0',
        '-q:v',
        String(q),
        '-compression_level',
        '6', // lebih hemat ~20% dari 4 (lebih lambat ~40%), jadi fps bisa lebih tinggi
        '-loop',
        '0',
        '-t',
        String(durasi),
        '-an',
        '-vsync',
        '0',
      ])
      .format('webp')
      .save(out);
  });
}

/**
 * Video/GIF -> stiker animasi 512x512 (penuh, potong tengah) + paket stiker
 * bot, <= TARGET_STIKER * faktor.
 *
 * @param {number} [faktor] < 1 saat mengulang karena upload ditolak (413)
 * @returns {Promise<{ webpBuffer, tmp, isAnimated, durasi: number }>}
 */
async function stikerDariVideo(videoPath, faktor = 1) {
  const mulai = Date.now();
  const target = TARGET_STIKER * faktor;

  // 1. Garis hitam bawaan video, lalu sampel pendek untuk menaksir ukuran
  //    per frame + panjang video.
  const bingkai = await deteksiBingkai(videoPath);
  const sampel = await encodeVideo(videoPath, { fps: 15, q: 50, durasi: DETIK_SAMPEL }, bingkai);
  const infoSampel = await infoAnimasi(sampel.buffer);
  if (!sampel.buffer.length || !infoSampel.frames) throw new Error('Gagal mengubah video menjadi stiker.');

  const panjang = Math.min(DURASI_MAKS, sampel.durasiVideo || DURASI_MAKS);
  // byte per frame setara q 50
  let perFrame = sampel.buffer.length / infoSampel.frames;

  const pilihan = daftarPilihan(panjang);
  const taksir = (p) => perFrame * p.kali * p.fps * Math.min(p.durasi, panjang);
  const cariMuat = (dari) => {
    for (let i = dari; i < pilihan.length; i++) if (taksir(pilihan[i]) <= target) return i;
    return pilihan.length - 1;
  };

  let i = cariMuat(0);
  let terkecil = Infinity;
  for (let coba = 1; coba <= ENCODE_MAKS; coba++) {
    const p = pilihan[i];
    const { buffer } = await encodeVideo(videoPath, p, bingkai);
    const info = await infoAnimasi(buffer);
    if (!buffer.length) throw new Error('Gagal mengubah video menjadi stiker.');
    terkecil = Math.min(terkecil, buffer.length);

    if (buffer.length <= target) {
      const durasi = info.panjang > 0 ? Math.min(p.durasi, info.panjang) : p.durasi;
      return { ...(await pasangPaket(buffer)), isAnimated: true, durasi };
    }

    const habis = i >= pilihan.length - 1;
    const kehabisanWaktu = Date.now() - mulai > BATAS_STIKER_VIDEO_MS * 0.6;
    if (habis || kehabisanWaktu) break;

    // Taksiran meleset -> perbarui dari hasil nyata (+10% cadangan), lalu
    // pilih tingkat berikutnya yang muat (selalu lebih rendah dari sekarang).
    if (info.frames) perFrame = (buffer.length / info.frames / p.kali) * 1.1;
    i = cariMuat(i + 1);
  }

  throw new Error(
    `Video terlalu ramai, stikernya tetap ${Math.round(terkecil / 1024)} KB ` +
      `(batas WhatsApp ${BATAS_STIKER_ANIMASI / 1024} KB). Coba video yang lebih pendek/sederhana.`,
  );
}

/** Upload ditolak karena berkas terlalu besar? */
const ditolakKebesaran = (error) => /\b413\b|too large|payload/i.test(String(error?.message || error));

/**
 * Stiker/gambar yang dibalas oleh VN yang dibalas pesan ini (skenario 4).
 * Dicari di quotedMessage itu sendiri dulu, lalu di ingatan handler.
 * @returns {{ quoted: object, stanzaId?: string, participant?: string, jenis: string } | null}
 */
function visualBersarang(message, remoteJid) {
  const ctx = getContextInfo(message);
  if (!ctx?.quotedMessage) return null;
  const hasil = visualDibalasAudio(ctx.quotedMessage) ?? cariVisualDibalasVN(remoteJid, ctx.stanzaId);
  if (!hasil) return null;
  return { ...hasil, jenis: extractMedia(hasil.quoted)?.mediaType };
}

/**
 * Unduh media dari proto yang disimpan (stiker bersarang / pilihan dua
 * langkah) lewat downloadQuotedMedia — retry + log-nya ikut terpakai — dengan
 * pesan tiruan yang "membalas" media tersebut.
 */
function unduhDariProto(message, remoteJid, media) {
  return downloadQuotedMedia({
    key: { remoteJid, id: message?.key?.id },
    message: {
      extendedTextMessage: {
        text: '',
        contextInfo: {
          stanzaId: media.stanzaId,
          participant: media.participant,
          quotedMessage: media.quoted,
        },
      },
    },
  });
}

/** Unggah stiker + audio ke CDN WhatsApp, lalu kirim sebagai sound sticker. */
async function kirimStikerAudio(sock, remoteJid, message, stiker, audio, langkah) {
  const upAudio = await langkah('upload audio', 60_000, () =>
    sock.waUploadToServer(fs.readFileSync(audio.file), { type: 'audio', mimetype: MIME_AUDIO }),
  );

  await kirimStikerSuara(sock, remoteJid, {
    webpBuffer: stiker.webpBuffer,
    isAnimated: stiker.isAnimated,
    audioMessage: {
      ...fieldMedia(upAudio, MIME_AUDIO),
      seconds: audio.seconds,
      ptt: false,
      ...(upAudio.streamingSidecar ? { streamingSidecar: upAudio.streamingSidecar } : {}),
    },
    quoted: message,
    langkah,
  });
}

/** Nama file hasil download -> path di tmp/, atau error bila tidak ada. */
function pathMedia(namaFile, jenis) {
  const p = namaFile ? path.join('tmp', namaFile) : null;
  if (!p || !fs.existsSync(p)) throw new Error(`File ${jenis} tidak ditemukan setelah diunduh.`);
  return p;
}

/**
 * Urutan cara pakai = dari yang PALING MUDAH dipahami user:
 * satu pesan tanpa audio -> satu pesan video -> dua kali balas -> kasus
 * khusus -> balas sambil melampirkan media (paling jarang diketahui user).
 */
function teksBantuan(cmd) {
  const menit = MASA_PILIHAN / 60_000;
  return (
    `🔊 *Cara pakai ${cmd}* — stiker bersuara (maks ${DURASI_MAKS} detik)\n\n` +
    `*1. Gambar/stiker + teks*\n` +
    `Kirim gambar dengan caption *${cmd} halo semua*\n` +
    `atau balas gambar/stiker dengan *${cmd} halo semua*\n` +
    `_Teksnya dibacakan seperti .vn_\n\n` +
    `*2. Video bersuara*\n` +
    `Kirim video dengan caption *${cmd}*, atau balas video dengan *${cmd}*\n` +
    `_Video tanpa suara/GIF: tambahkan teks, mis. *${cmd} halo*_\n\n` +
    `*3. Gabungkan stiker/gambar/video + VN yang sudah ada*\n` +
    `Balas stiker/gambar/videonya dengan *${cmd}*, lalu balas VN/audionya dengan *${cmd}*\n` +
    `_Urutan bebas, maks ${menit} menit. Batal: *${cmd} batal*_\n\n` +
    `*4. VN/audio/file mp3 yang membalas stiker/gambar/video*\n` +
    `Cukup balas VN/audio itu dengan *${cmd}*\n\n` +
    `*5. Kirim gambar/video sambil membalas VN*\n` +
    `Geser/balas VN-nya, lampirkan gambar/video, beri caption *${cmd}*`
  );
}

/**
 * Media yang DIBALAS pesan ini: jenisnya ('image' | 'audio' | 'sticker' |
 * ...) + proto-nya (untuk disimpan sebagai pilihan dua langkah).
 *
 * Tidak memakai `messageInfo.isQuoted`: isQuotedMessage() di lib/utils.js
 * hanya membaca balasan dari `extendedTextMessage` (pesan teks). Gambar
 * ber-caption yang membalas VN menyimpan balasannya di
 * `imageMessage.contextInfo`, jadi di sana `isQuoted` selalu false.
 * getContextInfo membaca contextInfo dari jenis pesan apa pun — fungsi yang
 * sama dipakai downloadQuotedMedia, jadi hasilnya pasti konsisten.
 */
function infoDibalas(message) {
  const ctx = getContextInfo(message);
  const quoted = ctx?.quotedMessage;
  if (!quoted) return { jenis: null, media: null };
  return {
    // mediaSa: mp3 yang dikirim sebagai file (documentMessage) = 'audio'.
    jenis: mediaSa(quoted)?.mediaType ?? null,
    media: { quoted, stanzaId: ctx.stanzaId, participant: ctx.participant },
  };
}

const JENIS_VISUAL = new Set(['image', 'sticker', 'video']);
const namaVisual = (jenis) =>
  jenis === 'sticker' ? 'stiker' : jenis === 'video' ? 'video' : 'gambar';

/**
 * Tentukan dari mana visual & suara diambil.
 *
 * Bentuk hasil:
 *  - { rencana: { visual: { asal, jenis, media? }, suara: { asal, media? } } }
 *      asal visual: 'langsung' | 'dibalas' | 'proto'
 *      asal suara : 'tts' | 'dibalas' | 'proto' | 'visual' (suara video itu)
 *  - { balas: '...' }  -> cukup kirim teks ini (pilihan disimpan / bantuan)
 */
function susunRencana({ type, dibalas, teks, remoteJid, user, cmd, message }) {
  const tersimpan = ambilPilihan(remoteJid, user);

  // Gambar/video ber-caption .sa (media ada di pesan ini).
  if (type === 'image' || type === 'video') {
    const visual = { asal: 'langsung', jenis: type };
    if (dibalas.jenis === 'audio') return { rencana: { visual, suara: { asal: 'dibalas' } } };
    if (teks) return { rencana: { visual, suara: { asal: 'tts' } } };
    if (tersimpan?.jenis === 'audio') {
      return { rencana: { visual, suara: { asal: 'proto', media: tersimpan } } };
    }
    if (type === 'video') return { rencana: { visual, suara: { asal: 'visual' } } };
    // Gambar ber-caption `.sa` saja: tidak ada sumber suara.
    return {
      balas:
        `⚠️ Gambarnya belum ada suara. Tulis teks setelah *${cmd}*, mis. *${cmd} halo semua*, ` +
        `atau kirim gambar ini sambil membalas VN.\n\n` +
        teksBantuan(cmd),
    };
  }

  // Membalas stiker/gambar/video.
  if (JENIS_VISUAL.has(dibalas.jenis)) {
    const visual = { asal: 'dibalas', jenis: dibalas.jenis };
    if (teks) return { rencana: { visual, suara: { asal: 'tts' } } };
    if (tersimpan?.jenis === 'audio') {
      return { rencana: { visual, suara: { asal: 'proto', media: tersimpan } } };
    }
    // Video punya suara sendiri -> langsung jadi, tidak perlu memilih VN.
    if (dibalas.jenis === 'video') return { rencana: { visual, suara: { asal: 'visual' } } };
    simpanPilihan(remoteJid, user, 'visual', { ...dibalas.media, jenisMedia: dibalas.jenis });
    return {
      balas:
        `✅ ${namaVisual(dibalas.jenis)} dipilih.\n\n` +
        `Sekarang *balas VN/audio* yang mau dipakai dengan *${cmd}* ` +
        `(dalam ${MASA_PILIHAN / 60_000} menit).\n` +
        `_Atau balas ${namaVisual(dibalas.jenis)} ini dengan *${cmd} teks* untuk suara dari teks._`,
    };
  }

  // Membalas VN/audio.
  if (dibalas.jenis === 'audio') {
    const suara = { asal: 'dibalas' };
    if (tersimpan?.jenis === 'visual') {
      return {
        rencana: {
          visual: { asal: 'proto', jenis: tersimpan.jenisMedia, media: tersimpan },
          suara,
        },
      };
    }
    // VN ini sendiri membalas stiker/gambar (skenario 4).
    const bersarang = visualBersarang(message, remoteJid);
    if (bersarang) {
      return {
        rencana: { visual: { asal: 'proto', jenis: bersarang.jenis, media: bersarang }, suara },
      };
    }
    simpanPilihan(remoteJid, user, 'audio', dibalas.media);
    return {
      balas:
        `✅ VN/audio dipilih.\n\n` +
        `Sekarang *balas stiker/gambar/video* yang mau dipakai dengan *${cmd}* ` +
        `(dalam ${MASA_PILIHAN / 60_000} menit).\n` +
        `_Kalau VN/audio ini membalas stiker tapi stikernya tidak terbaca ` +
        `(mis. dikirim saat bot belum aktif), balas stiker itu dengan *${cmd}*._`,
    };
  }

  const catatan = tersimpan
    ? `📌 Kamu sudah memilih ${tersimpan.jenis === 'audio' ? 'VN/audio' : namaVisual(tersimpan.jenisMedia)}. ` +
      `Tinggal balas ${tersimpan.jenis === 'audio' ? 'stiker/gambar' : 'VN/audio'}-nya dengan *${cmd}*.\n\n`
    : '';
  return { balas: catatan + teksBantuan(cmd) };
}

/**
 * Pencatat langkah untuk SATU proses .sa. Tiap langkah diberi batas waktu
 * dan durasinya dicatat, lalu di akhir dicetak SATU baris ringkasan ke
 * console (dulu 2 baris per langkah + baris rencana + baris gagal).
 *
 * Batas waktu tetap perlu: tanpa itu satu langkah yang menggantung (mis.
 * koneksi TTS yang tertahan di panel) membuat pengguna hanya melihat ⏰
 * selamanya. Dengan batas waktu, pengguna mendapat pesan "macet di langkah
 * X" dan ringkasan console menyebut langkah mana yang gagal.
 */
function buatJejak() {
  const mulai = Date.now();
  const selesai = [];
  let gagalDi = null;

  async function langkah(nama, ms, fn) {
    const t0 = Date.now();
    let timer;
    try {
      // ms = null -> tanpa batas waktu. Dipakai untuk pengiriman pesan: kalau
      // dibatalkan timeout, pesannya tetap bisa sampai belakangan.
      const hasil =
        ms == null
          ? await fn()
          : await Promise.race([
              fn(),
              new Promise((_, reject) => {
                timer = setTimeout(
                  () => reject(new Error(`Macet di langkah "${nama}" (lebih dari ${ms / 1000} detik).`)),
                  ms,
                );
              }),
            ]);
      selesai.push(`${nama} ${Date.now() - t0}ms`);
      return hasil;
    } catch (error) {
      gagalDi ??= nama;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  const detik = () => ((Date.now() - mulai) / 1000).toFixed(1);

  return {
    langkah,
    // Berhasil tidak dicetak (console dijaga rapi, hanya error yang muncul).
    // Set env SA_DEBUG=1 untuk melihat rincian waktu tiap langkah.
    berhasil(ringkas) {
      if (process.env.SA_DEBUG) {
        console.log(`[SA] ✔ ${ringkas} | ${detik()} dtk (${selesai.join(' · ')})`);
      }
    },
    gagal(ringkas, error) {
      const di = gagalDi ? ` di langkah "${gagalDi}"` : '';
      console.error(`[SA] ✘ ${ringkas} | gagal${di} setelah ${detik()} dtk: ${error?.message || error}`);
    },
  };
}

/**
 * Teks -> suara, SAMA dengan .vn: /api/tts (API Autoresbot) dulu, kalau gagal
 * baru Google TTS. Disimpan sementara agar bisa diproses ffmpeg (formatnya
 * dideteksi ffmpeg sendiri, jadi ekstensi file tidak berpengaruh).
 */
async function suaraDariTeks(teks) {
  const buffer = await getVoiceBuffer(teks);
  if (!buffer?.length) throw new Error('Gagal mengubah teks menjadi suara. Coba lagi nanti.');
  const file = fileSementara('mp3');
  fs.writeFileSync(file, buffer);
  return file;
}

/* ------------------------------------------------------------------------
 * Limit. `.sa` TIDAK memakai `limitDeduction` (yang dipotong autoresbot.js
 * SEBELUM handle jalan, untuk setiap panggilan): dengan itu cara dua langkah
 * makan 2 limit untuk 1 stiker, dan `.sa batal` / pesan bantuan / "✅ dipilih"
 * ikut makan limit. Di sini limit dicek sebelum memproses dan baru dipotong
 * setelah stiker BERHASIL terkirim. Aturannya meniru autoresbot.js: premium,
 * owner, dan grup premium tidak dipotong.
 * ---------------------------------------------------------------------- */

const BIAYA_LIMIT = 1;

/** Data user yang perlu dipotong limitnya, atau null bila bebas limit. */
async function userBerlimit(senderLid, remoteJid) {
  if (!senderLid || isPremiumUser(senderLid) || isOwner(senderLid)) return null;
  const grup = await findGroup(remoteJid);
  if (grup?.fitur?.premium && new Date(grup.fitur.premium) > new Date()) return null;
  const data = await findUser(senderLid, 'SA limit');
  return Array.isArray(data) ? data[1] : null;
}

async function potongLimit(senderLid, remoteJid) {
  try {
    const user = await userBerlimit(senderLid, remoteJid);
    if (user) await updateUser(senderLid, { limit: Math.max(0, user.limit - BIAYA_LIMIT) });
  } catch (error) {
    console.error(`[SA] Gagal memotong limit: ${error?.message || error}`);
  }
}

async function handle(sock, messageInfo) {
  const { remoteJid, message, type, content, prefix, command, sender, senderLid } = messageInfo;
  const cmd = prefix + command;
  const teks = String(content || '').trim();
  const user = senderLid || sender;

  if (teks.toLowerCase() === 'batal') {
    const ada = ambilPilihan(remoteJid, user);
    hapusPilihan(remoteJid, user);
    return sock.sendMessage(
      remoteJid,
      { text: ada ? '✅ Pilihan .sa dibatalkan.' : 'Tidak ada pilihan .sa yang tersimpan.' },
      { quoted: message },
    );
  }

  if (typeof sock.waUploadToServer !== 'function') {
    return sock.sendMessage(
      remoteJid,
      { text: '❌ Fitur ini butuh koneksi zapo-js (upload media manual tidak tersedia).' },
      { quoted: message },
    );
  }

  const hasil = susunRencana({
    type,
    dibalas: infoDibalas(message),
    teks,
    remoteJid,
    user,
    cmd,
    message,
  });
  if (hasil.balas) {
    return sock.sendMessage(remoteJid, { text: hasil.balas }, { quoted: message });
  }
  const mode = hasil.rencana;

  // Cek limit SEBELUM mengunduh/mengunggah apa pun (dipotongnya nanti, setelah
  // stiker berhasil terkirim).
  try {
    const user = await userBerlimit(senderLid, remoteJid);
    if (user && (user.limit < BIAYA_LIMIT || user.limit < 1)) {
      return sock.sendMessage(remoteJid, { text: mess.general.limit }, { quoted: message });
    }
  } catch (error) {
    console.error(`[SA] Gagal mengecek limit: ${error?.message || error}`);
  }

  const sampah = [];
  const jejak = buatJejak();
  const { langkah } = jejak;
  const namaSuara = { tts: 'teks/TTS', visual: 'suara video', dibalas: 'VN/audio', proto: 'VN/audio' };
  const ringkas =
    `${namaVisual(mode.visual.jenis)} (${mode.visual.asal}) + ` +
    `${namaSuara[mode.suara.asal] ?? mode.suara.asal} (${mode.suara.asal})`;

  try {
    await sock.sendMessage(remoteJid, { react: { text: '⏰', key: message.key } });

    let audio;
    let stiker;

    // asal: 'langsung' (media di pesan ini) | 'dibalas' (media yang dibalas)
    //       | 'proto' (proto tersimpan: stiker bersarang / pilihan dua langkah)
    const unduh = (asal, media) =>
      asal === 'proto'
        ? unduhDariProto(message, remoteJid, media)
        : asal === 'dibalas'
          ? downloadQuotedMedia(message)
          : downloadMedia(message);

    const jenisVisual = namaVisual(mode.visual.jenis);
    const visualPath = await langkah(`unduh ${jenisVisual}`, 60_000, async () =>
      pathMedia(await unduh(mode.visual.asal, mode.visual.media), jenisVisual),
    );
    sampah.push(visualPath);

    let audioPath;
    if (mode.suara.asal === 'visual') {
      audioPath = visualPath; // suara video itu sendiri
    } else if (mode.suara.asal === 'tts') {
      audioPath = await langkah('suara TTS (.vn)', 40_000, () => suaraDariTeks(teks));
      sampah.push(audioPath);
    } else {
      audioPath = await langkah('unduh VN/audio', 60_000, async () =>
        pathMedia(await unduh(mode.suara.asal, mode.suara.media), 'audio'),
      );
      sampah.push(audioPath);
    }

    // Suara dulu: kalau videonya bisu, tidak perlu repot membuat stiker.
    audio = await langkah('ubah audio ke opus', 60_000, () =>
      ekstrakAudio(
        audioPath,
        mode.suara.asal === 'tts' ? 'Suara TTS' : mode.suara.asal === 'visual' ? 'Video ini' : 'Audio itu',
      ),
    ).catch((error) => {
      if (mode.suara.asal === 'visual' && /tidak punya suara/.test(error?.message || '')) {
        throw new Error(
          `Video ini tidak punya suara.\nTambahkan teks, mis. *${cmd} halo semua*, ` +
            `atau kirim videonya sambil membalas VN.`,
        );
      }
      throw error;
    });
    sampah.push(audio.file);

    const dariVideo = mode.visual.jenis === 'video';
    // Video: bila upload ditolak karena kebesaran (413), stiker dibuat ulang
    // SEKALI dengan target ukuran lebih kecil. Gambar/stiker tidak diulang.
    const FAKTOR_ULANG = [1, 0.7];

    for (let ulang = 0; ; ulang++) {
      stiker = await langkah(
        `buat stiker dari ${jenisVisual}`,
        dariVideo ? BATAS_STIKER_VIDEO_MS : 60_000,
        () =>
          dariVideo
            ? stikerDariVideo(visualPath, FAKTOR_ULANG[ulang])
            : mode.visual.jenis === 'sticker'
              ? stikerDariStiker(visualPath, audio.seconds)
              : stikerDariGambar(visualPath, audio.seconds),
      );
      sampah.push(stiker.tmp);

      // Suara stiker video dibuat PERSIS sepanjang animasinya. Suara yang lebih
      // panjang dari stikernya bisa membuat suara tidak bisa diputar.
      if (dariVideo && audio.panjang > stiker.durasi + 0.01) {
        const pendek = await langkah('potong audio', 60_000, () =>
          ekstrakAudio(audioPath, 'Audio itu', stiker.durasi),
        );
        sampah.push(pendek.file);
        audio = pendek;
      }

      try {
        await kirimStikerAudio(sock, remoteJid, message, stiker, audio, langkah);
        break;
      } catch (error) {
        const masihAda = dariVideo && ulang < FAKTOR_ULANG.length - 1;
        if (!masihAda || !ditolakKebesaran(error)) throw error;
      }
    }

    jejak.berhasil(ringkas);
    // Pilihan dua langkah baru dihapus setelah BERHASIL: kalau unduh/kirim
    // gagal, user cukup mengulang langkah kedua tanpa memilih ulang.
    hapusPilihan(remoteJid, user);
    await potongLimit(senderLid, remoteJid);
  } catch (error) {
    jejak.gagal(ringkas, error);
    await sock.sendMessage(
      remoteJid,
      { text: `❌ Gagal membuat sticker audio.\n\n${error?.message || error}` },
      { quoted: message },
    );
    try {
      await sock.sendMessage(remoteJid, { react: { text: '❌', key: message.key } });
    } catch {
      // reaksi hanya kosmetik
    }
  } finally {
    hapus(...sampah);
  }
}

export default {
  handle,
  Commands: ['sa', 'stickeraudio', 'stikeraudio'],
  OnlyPremium: false,
  OnlyOwner: false,
  // 0 = autoresbot.js tidak memotong limit di depan; .sa memotongnya sendiri
  // setelah stiker berhasil terkirim (lihat potongLimit).
  limitDeduction: 0,
};
