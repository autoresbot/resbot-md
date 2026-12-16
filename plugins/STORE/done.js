import {
  sendMessageWithMention,
  getCurrentTime,
  getCurrentDate,
  reply,
  getSenderType,
  downloadMedia,
} from '../../lib/utils.js';
import { getGroupMetadata, pesertaAdalahAdmin, jidPesertaGrup } from '../../lib/cache.js';
import { sendImageAsSticker } from '../../lib/exif.js';
import { checkMessage, getDoneImage } from '../../lib/participants.js';
import mess from '../../strings.js';
import config from '../../config.js';
import fs from 'fs';
import path from 'path';

async function handle(sock, messageInfo) {
  const { m, remoteJid, sender, senderLid, message, isQuoted, type } = messageInfo;

  try {
    // Mendapatkan metadata grup
    const groupMetadata = await getGroupMetadata(sock, remoteJid);
    const participants = groupMetadata.participants;
    // Dicocokkan lewat semua bentuk identitas: di grup ber-alamat LID, `id`
    // peserta berupa @lid sedangkan pengirim dikenali lewat nomor telepon
    // (atau sebaliknya), dan `phoneNumber` tidak selalu dikirim WhatsApp.
    const isAdmin = pesertaAdalahAdmin(participants, sender, senderLid);
    if (!isAdmin) {
      await sock.sendMessage(remoteJid, { text: mess.general.isAdmin }, { quoted: message });
      return;
    }

    // Validasi pesan yang dibalas
    if (!isQuoted) {
      return await reply(m, '⚠️ _Balas sebuah pesanan berupa teks._');
    }

    const first_checksetdone = await checkMessage(remoteJid, 'setdone');

    // Mendapatkan tanggal dan waktu saat ini
    const date = getCurrentDate();
    const time = getCurrentTime();

    // Mendapatkan metadata grup
    const groupName = groupMetadata.subject || 'Grup';

    // Menyiapkan catatan dari pesan yang dikutip
    const note = isQuoted.content?.caption ? isQuoted.content.caption : isQuoted.text;

    // Bentuk JID pengirim pesan yang di-quote disamakan dengan yang dipakai
    // grup. `contextInfo.participant` bisa berupa LID atau nomor telepon
    // tergantung versi WhatsApp pengirimnya, sementara tag hanya tampil kalau
    // teks `@nomor` dan JID yang di-mention memakai bentuk yang SAMA — itulah
    // sebabnya tag sering muncul sebagai nomor asing, bukan nama.
    const quotedJid = jidPesertaGrup(participants, isQuoted.sender) || isQuoted.sender;
    const quotedSender = `@${quotedJid.split('@')[0]}`;
    const statusJid = getSenderType(quotedJid);

    // Gambar balasan: foto yang dikirim admin bersama .done (mis. bukti
    // transfer) diutamakan, kalau tidak ada pakai gambar dari .setdone.
    let gambar = null;
    if (type === 'image') {
      const file = await downloadMedia(message, false);
      const filePath = file ? path.join('tmp', file) : null;
      if (filePath && fs.existsSync(filePath)) {
        gambar = fs.readFileSync(filePath);
        fs.unlink(filePath, () => {});
      } else {
        console.warn(`[DONE] Gagal mengunduh foto yang dikirim bersama .done di ${remoteJid}`);
      }
    }
    if (!gambar) {
      const doneImage = getDoneImage(remoteJid);
      if (doneImage) {
        const filePath = path.join('database', 'media', doneImage);
        if (fs.existsSync(filePath)) gambar = fs.readFileSync(filePath);
        else console.warn(`[DONE] File gambar .setdone (${doneImage}) tidak ditemukan, dikirim sebagai teks`);
      }
    }

    // Kirim teks .done — sebagai caption gambar kalau ada gambarnya.
    const kirim = async (teks) => {
      if (gambar) {
        try {
          await sock.sendMessage(
            remoteJid,
            { image: gambar, caption: teks, contextInfo: { mentionedJid: [quotedJid] } },
            { quoted: message },
          );
          return;
        } catch (error) {
          console.warn(`[DONE] Gagal kirim gambar di ${remoteJid}, dikirim sebagai teks: ${error?.message || error}`);
        }
      }
      await sendMessageWithMention(sock, remoteJid, teks, message, statusJid, [quotedJid]);
    };

    if (first_checksetdone) {
      // Jika ada setingan set done
      try {
        if (first_checksetdone.endsWith('.webp')) {
          // Kirim sticker
          const buffer = fs.readFileSync(first_checksetdone);

          const options = {
            packname: config.sticker_packname,
            author: config.sticker_author,
          };

          await sendImageAsSticker(sock, remoteJid, buffer, options, message);
          return;
        } else {
          // Ganti placeholder dengan nilai sebenarnya
          const messageSetdone = first_checksetdone
            .replace(/@time/g, time)
            .replace(/@tanggal/g, date)
            .replace(/@date/g, date)
            .replace(/@grub/g, groupName)
            .replace(/@catatan/g, note)
            .replace(/@sender/g, quotedSender);

          // Mention dioper eksplisit: kalau ditebak dari teks, `@nomor` yang
          // kebetulan ada di dalam catatan pesanan ikut jadi mention palsu dan
          // domainnya ditebak dari tipe pengirim.
          await kirim(messageSetdone);
          return;
        }
      } catch (error) {
        console.error('Error processing setdone:', error);
      }
    }

    // Default pesan transaksi berhasil
    const templateMessage = `_*TRANSAKSI BERHASIL「 ✅ 」*_

⏰ Jam      : ${time} WIB
📅 Tanggal  : ${date}
📂 Grup     : ${groupName}
📝 Catatan  : ${note}

${quotedSender} _Terima kasih sudah order!_`;

    // Mengirim pesan dengan mention
    await kirim(templateMessage);
  } catch (error) {
    console.error('Terjadi kesalahan:', error);
  }
}

export default {
  handle,
  Commands: ['done', 'd', 'selesai'],
  OnlyPremium: false,
  OnlyOwner: false,
};
