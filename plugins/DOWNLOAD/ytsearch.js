import { YouTubeSearch } from "../../lib/ytSearch.js";

import { logCustom } from "../../lib/logger.js";

// Fungsi untuk mengirim pesan dengan kutipan (quote)
async function sendMessageWithQuote(sock, remoteJid, message, text) {
  await sock.sendMessage(remoteJid, { text }, { quoted: message });
}

// Fungsi untuk menangani pencarian YouTube
async function handle(sock, messageInfo) {
  const { remoteJid, message, content, prefix, command } = messageInfo;

  try {
    // Validasi input
    if (!content.trim() || content.trim() == "") {
      return sendMessageWithQuote(
        sock,
        remoteJid,
        message,
        `_⚠️ Format Penggunaan:_ \n\n_💬 Contoh:_ _*${
          prefix + command
        } matahariku*_`
      );
    }

    // Tampilkan reaksi "Loading"
    await sock.sendMessage(remoteJid, {
      react: { text: "⏰", key: message.key },
    });

    // Pencarian lewat scraper bawaan (lib/ytSearch.js)
    const hasil = await new YouTubeSearch({ timeout: 15000 }).search(content);

    if (!hasil.length) {
      await sock.sendMessage(remoteJid, {
        react: { text: "❗", key: message.key },
      });
      return sendMessageWithQuote(
        sock,
        remoteJid,
        message,
        "⛔ _Tidak ada video yang ditemukan._"
      );
    }

    // Menyusun teks hasil pencarian
    let teks = `*YouTube Search*\n\nResult for: _${content}_\n\n`;
    let no = 1;

    for (let video of hasil) {
      teks +=
        `⭔ No: ${no++}\n` +
        `⭔ Type: ${video.type}\n` +
        `⭔ Video ID: ${video.id}\n` +
        `⭔ Title: ${video.title}\n` +
        `⭔ Views: ${video.views}\n` +
        `⭔ Duration: ${video.duration}\n` +
        `⭔ Upload At: ${video.upload_at}\n` +
        `⭔ URL: ${video.url}\n\n` +
        `─────────────────\n\n`;
    }

    // Mengirim hasil pencarian (tanpa gambar bila thumbnail tidak ada)
    const thumbnail = hasil[0].image_url;
    await sock.sendMessage(
      remoteJid,
      thumbnail && thumbnail !== "-"
        ? { image: { url: thumbnail }, caption: teks }
        : { text: teks },
      { quoted: message }
    );
  } catch (error) {
    console.error("Error while searching YouTube:", error);
    logCustom("info", content, `ERROR-COMMAND-${command}.txt`);

    // Menangani kesalahan dan mengirim pesan ke pengguna
    const errorMessage = `Maaf, terjadi kesalahan saat memproses permintaan Anda. Mohon coba lagi nanti.\n\nDetail Error: ${
      error.message || error
    }`;
    await sendMessageWithQuote(sock, remoteJid, message, errorMessage);
  }
}

export default {
  handle,
  Commands: ["yts", "ytsearch"],
  OnlyPremium: false,
  OnlyOwner: false,
  limitDeduction: 1, // Jumlah limit yang akan dikurangi
};
