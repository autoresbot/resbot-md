/**
 * tiktokApi.js - Download TikTok lewat API autoresbot.
 *
 *   GET https://api.autoresbot.com/api/downloader/tiktok?apikey=...&url=...
 *   -> { status, code: 200, data: { title, url (mp4 tanpa watermark) } }
 *
 * API menerima link pendek (vt./vm.tiktok.com) langsung, jadi tidak perlu
 * mengikuti redirect dulu. Apikey memakai config.APIKEY, atau APIKEY_FREE
 * bila kosong. Dipakai oleh .tiktok / .tt dan .tiktokmp3 / .ttmp3.
 */
import fs from 'fs';
import path from 'path';
import ffmpeg from 'fluent-ffmpeg';
import config from '../config.js';
import { apiGet } from './apiClient.js';

const POLA_LINK_TIKTOK = /(?:https?:\/\/)?(?:[\w-]+\.)*tiktok\.com\/[^\s]*/i;

/**
 * Ambil link TikTok pertama dari teks pesan.
 * @returns {string|null}
 */
function ambilLinkTiktok(text) {
  const cocok = String(text || '').match(POLA_LINK_TIKTOK);
  if (!cocok) return null;
  return /^https?:\/\//i.test(cocok[0]) ? cocok[0] : `https://${cocok[0]}`;
}

/**
 * @param {string} url link TikTok
 * @returns {Promise<{title: string, url: string}>}
 */
async function tiktokDownload(url) {
  const res = await apiGet('/api/downloader/tiktok', {
    feature: 'TIKTOK',
    auth: false,
    timeout: 30000,
    params: { apikey: config.APIKEY || 'APIKEY_FREE', url },
  });

  const body = res.data;
  if (res.status !== 200 || !body?.status || !body?.data?.url) {
    throw new Error(
      body?.message || `Server TikTok tidak mengembalikan data valid (HTTP ${res.status})`,
    );
  }

  return { title: body.data.title || '', url: body.data.url };
}

/**
 * Ambil audio dari buffer video (mp4) jadi m4a (AAC) yang bisa diputar di
 * WhatsApp. API hanya memberi link video, jadi audio .ttmp3 diambil dari situ.
 * @param {Buffer} videoBuffer
 * @returns {Promise<Buffer>}
 */
async function videoKeAudio(videoBuffer) {
  const tmpDir = path.join(process.cwd(), 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const input = path.join(tmpDir, `tt_${id}.mp4`);
  const output = path.join(tmpDir, `tt_${id}.m4a`);

  fs.writeFileSync(input, videoBuffer);
  try {
    await new Promise((resolve, reject) => {
      ffmpeg(input)
        .noVideo()
        .audioCodec('aac')
        .audioFrequency(44100)
        .audioBitrate(128)
        .audioChannels(2)
        .on('end', resolve)
        .on('error', reject)
        .save(output);
    });
    return fs.readFileSync(output);
  } finally {
    fs.rmSync(input, { force: true });
    fs.rmSync(output, { force: true });
  }
}

export { ambilLinkTiktok, tiktokDownload, videoKeAudio };
