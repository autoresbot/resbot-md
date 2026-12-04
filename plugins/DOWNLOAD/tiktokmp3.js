import { logCustom } from "../../lib/logger.js";
import { downloadToBuffer } from "../../lib/utils.js";
import {
  ambilLinkTiktok,
  tiktokDownload,
  videoKeAudio,
} from "../../lib/tiktokApi.js";

/**
 * Mengirim pesan teks dengan quote
 */
async function sendMessageWithQuote(sock, remoteJid, message, text) {
  await sock.sendMessage(remoteJid, { text }, { quoted: message });
}

/**
 * Batas waktu supaya perintah tidak menggantung tanpa akhir.
 */
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Timeout: ${label} tidak merespons dalam ${ms / 1000}s`)),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function handle(sock, messageInfo) {
  const { remoteJid, message, content, prefix, command } = messageInfo;

  try {
    if (!content.trim()) {
      return sendMessageWithQuote(
        sock,
        remoteJid,
        message,
        `_⚠️ Format Penggunaan:_\n_💬 Contoh:_ _*${prefix + command} linknya*_`
      );
    }

    const link = ambilLinkTiktok(content);
    if (!link) {
      return sendMessageWithQuote(
        sock,
        remoteJid,
        message,
        "URL yang Anda masukkan tidak valid. Pastikan URL berasal dari TikTok."
      );
    }

    await sock.sendMessage(remoteJid, {
      react: { text: "⏰", key: message.key },
    });

    // API hanya memberi link video: unduh videonya lalu ambil audionya.
    const data = await withTimeout(tiktokDownload(link), 45000, "API TikTok");

    const videoBuffer = await withTimeout(
      downloadToBuffer(data.url, "mp4"),
      90000,
      "download video TikTok",
    );

    const audioBuffer = await withTimeout(
      videoKeAudio(videoBuffer),
      60000,
      "konversi audio TikTok",
    );

    await sock.sendMessage(
      remoteJid,
      {
        audio: audioBuffer,
        fileName: "tiktok.m4a",
        mimetype: "audio/mp4",
      },
      { quoted: message }
    );
  } catch (error) {
    console.error("Kesalahan saat memproses perintah TikTok MP3:", error);
    logCustom("info", content, `ERROR-COMMAND-${command}.txt`);

    const errorMessage = `Maaf, terjadi kesalahan saat memproses permintaan Anda.\n\n*Detail Kesalahan:* ${
      error.message || error
    }`;
    await sendMessageWithQuote(sock, remoteJid, message, errorMessage);
  }
}

export default {
  handle,
  Commands: ["tiktokmp3", "ttmp3"],
  OnlyPremium: false,
  OnlyOwner: false,
  limitDeduction: 1,
};
