import { logCustom } from "../../lib/logger.js";
import { downloadToBuffer } from "../../lib/utils.js";
import { ambilLinkTiktok, tiktokDownload } from "../../lib/tiktokApi.js";

/**
 * Mengirim pesan dengan kutipan (quoted message)
 */
async function sendMessageWithQuote(sock, remoteJid, message, text) {
  await sock.sendMessage(remoteJid, { text }, { quoted: message });
}

/**
 * Bungkus sebuah promise dengan batas waktu, supaya `.tt` tidak menggantung
 * tanpa akhir kalau API / download tidak pernah merespons.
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
        `_⚠️ Format Penggunaan:_ \n\n_💬 Contoh:_ _*${prefix + command} linknya*_`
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

    const data = await withTimeout(tiktokDownload(link), 45000, "API TikTok");

    const videoBuffer = await withTimeout(
      downloadToBuffer(data.url, "mp4"),
      90000,
      "download video TikTok",
    );

    await sock.sendMessage(
      remoteJid,
      {
        video: videoBuffer,
        caption: data.title,
      },
      { quoted: message }
    );
  } catch (error) {
    console.error("Kesalahan saat memproses perintah TikTok:", error);
    logCustom("info", content, `ERROR-COMMAND-${command}.txt`);

    const errorMessage = `Maaf, terjadi kesalahan saat memproses permintaan Anda. Mohon coba lagi nanti.\n\n*Detail Kesalahan:* ${
      error.message || error
    }`;
    await sendMessageWithQuote(sock, remoteJid, message, errorMessage);
  }
}

export default {
  handle,
  Commands: ["tt", "tiktok"],
  OnlyPremium: false,
  OnlyOwner: false,
  limitDeduction: 1, // Jumlah limit yang akan dikurangi
};
