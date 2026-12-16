import {
  setDone,
  deleteMessage,
  setDoneImage,
  getDoneImage,
} from "../../lib/participants.js";
import { getGroupMetadata } from "../../lib/cache.js";
import { downloadQuotedMedia, downloadMedia } from "../../lib/utils.js";

import mess from "../../strings.js";

import fs from "fs";
import path from "path";

function deleteMediaFile(file) {
  try {
    const filePath = path.join("database", "media", path.basename(file));
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch (error) {
    console.warn(`[SETDONE] Gagal menghapus gambar lama ${file}: ${error?.message || error}`);
  }
}

async function handle(sock, messageInfo) {
  const {
    remoteJid,
    isGroup,
    message,
    content,
    sender,
    command,
    prefix,
    isQuoted,
    type,
  } = messageInfo;

  // Periksa apakah pesan berasal dari grup
  if (!isGroup) return;

  // Mendapatkan metadata grup
  const groupMetadata = await getGroupMetadata(sock, remoteJid);
  const participants = groupMetadata.participants;

  // Periksa apakah pengirim adalah admin
  const isAdmin = participants.some(
    (p) => (p.phoneNumber === sender || p.id === sender) && p.admin
  );
  if (!isAdmin) {
    await sock.sendMessage(
      remoteJid,
      { text: mess.general.isAdmin },
      { quoted: message }
    );
    return;
  }

  // Foto yang dikirim langsung (caption .setdone) diutamakan, walau sambil
  // membalas pesan lain; kalau tidak, pakai media dari pesan yang dibalas.
  const mediaSendiri = type === "image" || type === "sticker";
  const ambilDariQuoted = Boolean(isQuoted) && !mediaSendiri;
  const mediaType = ambilDariQuoted ? isQuoted.type : type;

  if (mediaType == "sticker") {
    const media = ambilDariQuoted
      ? await downloadQuotedMedia(message, true)
      : await downloadMedia(message, true);
    const mediaPath = path.join("database", "media", media);

    if (!fs.existsSync(mediaPath)) {
      throw new Error("File media tidak ditemukan setelah diunduh.");
    }
    await setDone(remoteJid, mediaPath);

    // Kirim pesan sukses
    const successMessage = `✅ _Set done Berhasil Diatur_

_Ketik .setdone reset untuk mengembalikan ke semula_`;
    await sock.sendMessage(
      remoteJid,
      { text: successMessage },
      { quoted: message }
    );
    return;
  }

  // Gambar balasan .done: kirim foto dengan caption .setdone (teks opsional),
  // atau balas sebuah foto dengan .setdone
  if (mediaType == "image") {
    const media = ambilDariQuoted
      ? await downloadQuotedMedia(message, true)
      : await downloadMedia(message, true);

    if (!media || !fs.existsSync(path.join("database", "media", media))) {
      await sock.sendMessage(
        remoteJid,
        { text: "⚠️ _Gagal mengunduh gambar, silakan kirim ulang._" },
        { quoted: message }
      );
      return;
    }

    const lama = await setDoneImage(remoteJid, media);
    if (lama) deleteMediaFile(lama);

    const teks = content && content.trim();
    if (teks) await setDone(remoteJid, teks);

    await sock.sendMessage(
      remoteJid,
      {
        text: `✅ _Gambar .done berhasil diatur_${teks ? "\n✅ _Teks .done ikut diperbarui_" : ""}

_Balasan ${prefix}done sekarang berupa gambar + teks (caption)._
_Ketik *${prefix}setdone hapusgambar* untuk kembali ke teks saja_
_Ketik *${prefix}setdone reset* untuk mengembalikan semuanya ke semula_`,
      },
      { quoted: message }
    );
    return;
  }

  if (content && ["hapusgambar", "nogambar"].includes(content.trim().toLowerCase())) {
    const lama = getDoneImage(remoteJid);
    await setDoneImage(remoteJid, null);
    if (lama) deleteMediaFile(lama);
    await sock.sendMessage(
      remoteJid,
      { text: lama ? "_✅ Gambar .done dihapus, balasan kembali berupa teks_" : "_Belum ada gambar .done yang diatur_" },
      { quoted: message }
    );
    return;
  }

  // Validasi input kosong
  if (!content || !content.trim()) {
    const usageMessage = `⚠️ *Format Penggunaan:*

💬 *Contoh:*
_${prefix}${command} SUCCESS_

Jam : @time
Tanggal : @tanggal  (atau @date)
Grub : @grub
Catatan : @catatan

@sender Terima kasih sudah order

🖼️ *Pakai gambar:* kirim foto dengan caption _${prefix}${command} teks..._ (atau balas foto dengan _${prefix}${command}_)
`;

    await sock.sendMessage(
      remoteJid,
      { text: usageMessage },
      { quoted: message }
    );
    return;
  }

  if (content.trim().toLowerCase() == "reset") {
    await deleteMessage(remoteJid, "setdone");
    const lama = getDoneImage(remoteJid);
    if (lama) {
      await setDoneImage(remoteJid, null);
      deleteMediaFile(lama);
    }
    await sock.sendMessage(
      remoteJid,
      { text: "_✅ Berhasil reset Setdone_" },
      { quoted: message }
    );
    return;
  }

  // Atur template teks
  await setDone(remoteJid, content);

  // Kirim pesan sukses
  const successMessage = `✅ _Set done Berhasil Diatur_

_Ketik .setdone reset untuk mengembalikan ke semula_`;

  await sock.sendMessage(
    remoteJid,
    { text: successMessage },
    { quoted: message }
  );
}

export default {
  handle,
  Commands: ["setdone"],
  OnlyPremium: false,
  OnlyOwner: false,
};
