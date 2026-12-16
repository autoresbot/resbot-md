import mess from '../../strings.js';
import { addUser, removeUser, getUser, isUserPlaying } from '../../database/temporary_db/suit.js';
import { sendTextWithMentions, convertToJid } from '../../lib/utils.js';

const WAKTU_GAMES = 60; // 60 detik

// Fungsi untuk memulai permainan
// Bersihkan sufiks perangkat (":12@") supaya JID bisa dibandingkan apa adanya.
const bersihkanJid = (jid) => (typeof jid === 'string' ? jid.replace(/:\d+(?=@)/, '') : jid);

async function startGame(sock, remoteJid, player1, player2, message, alias = {}) {
  const gameId = Date.now();

  // Pemain bisa datang sebagai LID (@lid) ATAU nomor (@s.whatsapp.net)
  // tergantung versi WhatsApp-nya. Dulu hanya satu bentuk yang disimpan,
  // jadi saat lawan mengetik "terima"/"tolak" dengan bentuk lain, pesannya
  // tidak dikenali dan tantangan seolah tidak bisa diterima/ditolak.
  // Semua bentuk yang diketahui disimpan agar pencocokan selalu kena.
  const unik = (arr) => [...new Set(arr.filter(Boolean).map(bersihkanJid))];

  addUser(remoteJid, {
    gameId,
    status: false,
    player1,
    player2,
    player1Ids: unik([player1, ...(alias.player1 || [])]),
    player2Ids: unik([player2, ...(alias.player2 || [])]),
    answer_player1: null,
    answer_player2: null,
    hadiah: 10,
    groupId: remoteJid,
  });

  console.log(
    `[SUIT] Tantangan dibuat di ${remoteJid}: p1=${unik([player1, ...(alias.player1 || [])]).join(' / ')} ` +
      `p2=${unik([player2, ...(alias.player2 || [])]).join(' / ')}`,
  );

  const gameQuestion = `_*SUIT PvP*_\n\n@${player1.split`@`[0]} menantang @${
    player2.split`@`[0]
  } untuk bermain suit.\n\nSilakan @${
    player2.split`@`[0]
  } ketik *terima* atau *tolak* dalam ${WAKTU_GAMES}s`;
  await sendTextWithMentions(sock, remoteJid, gameQuestion, [player1, player2], message);

  // Timer untuk membatalkan jika tidak ada respon
  // Hanya batalkan game INI: kalau sudah selesai lalu ada tantangan baru,
  // timer lama tidak boleh ikut membatalkan tantangan yang baru.
  setTimeout(async () => {
    const data = getUser(remoteJid);
    if (data && data.gameId === gameId && !data.status) {
      console.log(`[SUIT] Waktu habis di ${remoteJid}, lawan tidak membalas terima/tolak.`);
      removeUser(remoteJid);
      await sock.sendMessage(
        remoteJid,
        { text: 'Waktu habis! Suit dibatalkan.' },
        { quoted: message },
      );
    }
  }, WAKTU_GAMES * 1000); // 2 menit / 60 detik
}

// Fungsi utama untuk menangani command
async function handle(sock, messageInfo) {
  const { remoteJid, message, sender, senderLid, mentionedJid } = messageInfo;

  if (isUserPlaying(remoteJid)) {
    return await sock.sendMessage(remoteJid, { text: mess.game.isPlaying }, { quoted: message });
  }

  if (!mentionedJid || mentionedJid.length === 0) {
    return await sendTextWithMentions(
      sock,
      remoteJid,
      `_Siapa yang ingin kamu tantang?_\nTag orangnya.\n\nContoh: suit @${sender.split`@`[0]}`,
      [sender],
      message,
    );
  }

  const player1 = sender;
  //const player2 = mentionedJid[0];

  const player2 = await convertToJid(sock, mentionedJid[0]);
  if (!player2) {
    return await sock.sendMessage(
      remoteJid,
      {
        text: `_Gagal menemukan pengguna Silakan pengguna yang di tag untuk muncul di grup terlebih dahulu_`,
      },
      { quoted: message },
    );
  }

  const idPlayer1 = [player1, senderLid].map(bersihkanJid);
  const idPlayer2 = [player2, mentionedJid[0]].map(bersihkanJid);
  if (idPlayer2.some((j) => j && idPlayer1.includes(j))) {
    return await sock.sendMessage(
      remoteJid,
      { text: 'Kamu tidak bisa menantang diri sendiri!' },
      { quoted: message },
    );
  }

  await startGame(sock, remoteJid, player1, player2, message, {
    player1: [senderLid],
    player2: [mentionedJid[0]],
  });
}
export default {
  handle,
  Commands: ['suit'],
  OnlyPremium: false,
  OnlyOwner: false,
};
