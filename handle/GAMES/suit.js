import {
  DB_suit,
  removeUser,
  getUser,
  isUserPlaying,
  updateUser,
} from '../../database/temporary_db/suit.js';

import { sendTextWithMentions } from '../../lib/utils.js';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function determineWinner(choice1, choice2) {
  if (choice1 === choice2) return 'draw';

  const winningCombinations = {
    batu: 'gunting',
    gunting: 'kertas',
    kertas: 'batu',
  };

  return winningCombinations[choice1] === choice2 ? 'player1' : 'player2';
}

const bersihkanJid = (jid) => (typeof jid === 'string' ? jid.replace(/:\d+(?=@)/, '') : jid);

// Game lama (sebelum player1Ids/player2Ids ada) tetap dicocokkan lewat player1/player2.
const idPemain = (gameData, ke) =>
  (gameData[`player${ke}Ids`] || [gameData[`player${ke}`]]).filter(Boolean).map(bersihkanJid);

async function process(sock, messageInfo) {
  const { fullText, message, sender, senderLid, isGroup } = messageInfo;
  const { remoteJid } = messageInfo;

  const identitasPengirim = [sender, senderLid].filter(Boolean).map(bersihkanJid);

  let gameData = isGroup
    ? isUserPlaying(remoteJid)
      ? getUser(remoteJid)
      : null
    : Object.values(DB_suit).find((data) =>
        [...idPemain(data, 1), ...idPemain(data, 2)].some((j) => identitasPengirim.includes(j)),
      ) || null;

  if (!gameData) {
    return true;
  }

  const { player1, player2, groupId, status } = gameData;
  const teks = String(fullText || '')
    .trim()
    .toLowerCase();
  const adalahPlayer1 = idPemain(gameData, 1).some((j) => identitasPengirim.includes(j));
  const adalahPlayer2 = idPemain(gameData, 2).some((j) => identitasPengirim.includes(j));

  // Jawaban terima/tolak yang TIDAK diproses dicatat alasannya, supaya jelas
  // kenapa tantangan "tidak bisa diterima/ditolak".
  if (!status && (teks === 'terima' || teks === 'tolak') && !adalahPlayer2) {
    const alasan = adalahPlayer1
      ? 'pengirim adalah penantang (player1), yang boleh menjawab hanya lawan yang di-tag'
      : 'pengirim bukan lawan yang di-tag (atau JID lawan tidak cocok: LID vs nomor)';
    console.log(
      `[SUIT] "${teks}" diabaikan di ${remoteJid}: ${alasan}. ` +
        `pengirim=${identitasPengirim.join(' / ')} | lawan=${idPemain(gameData, 2).join(' / ')}`,
    );
  }

  // PLAYER 2 TERIMA
  if (!status && adalahPlayer2) {
    if (teks === 'terima') {
      console.log(`[SUIT] Tantangan diterima di ${groupId}`);
      updateUser(groupId, { status: true });

      const choices = ['batu', 'gunting', 'kertas'];

      // RANDOM PILIHAN BOT
      const choicePlayer1 = choices[Math.floor(Math.random() * choices.length)];

      const choicePlayer2 = choices[Math.floor(Math.random() * choices.length)];

      // SIMPAN HASIL
      updateUser(groupId, {
        answer_player1: choicePlayer1,
        answer_player2: choicePlayer2,
      });

      await sock.sendMessage(
        groupId,
        {
          text: `🎮 Suit dimulai...\n\nBot sedang memilih...`,
        },
        { quoted: message },
      );

      await delay(3000);

      const winner = determineWinner(choicePlayer1, choicePlayer2);

      let resultMessage;

      if (winner === 'player1') {
        resultMessage = `🎮 *HASIL SUIT*\n\n🏆 Pemenang: @${player1.split('@')[0]}\n\n👤 @${
          player1.split('@')[0]
        } memilih *${choicePlayer1}*\n👤 @${player2.split('@')[0]} memilih *${choicePlayer2}*`;
      } else if (winner === 'player2') {
        resultMessage = `🎮 *HASIL SUIT*\n\n🏆 Pemenang: @${player2.split('@')[0]}\n\n👤 @${
          player1.split('@')[0]
        } memilih *${choicePlayer1}*\n👤 @${player2.split('@')[0]} memilih *${choicePlayer2}*`;
      } else {
        resultMessage = `🎮 *HASIL SUIT*\n\n🤝 Hasil Seri!\n\n👤 @${
          player1.split('@')[0]
        } memilih *${choicePlayer1}*\n👤 @${player2.split('@')[0]} memilih *${choicePlayer2}*`;
      }

      removeUser(groupId);

      await sendTextWithMentions(sock, groupId, resultMessage, [player1, player2], message);
      return false;
    } else if (teks === 'tolak') {
      console.log(`[SUIT] Tantangan ditolak di ${groupId}`);
      removeUser(groupId);

      await sock.sendMessage(
        groupId,
        {
          text: `Permainan Suit dibatalkan karena tantangan ditolak.`,
        },
        { quoted: message },
      );
      return false;
    }
  }

  // MENYERAH — hanya pemain suit yang boleh, bukan sembarang anggota grup
  if (teks.includes('nyerah') && (adalahPlayer1 || adalahPlayer2)) {
    console.log(`[SUIT] Pemain menyerah di ${groupId}`);
    removeUser(groupId);

    await sock.sendMessage(
      groupId,
      {
        text: `Permainan Suit berakhir karena salah satu pemain menyerah.`,
      },
      { quoted: message },
    );
    return false;
  }

  return true;
}

export const name = 'Suit';
export const priority = 9;
export { process };
