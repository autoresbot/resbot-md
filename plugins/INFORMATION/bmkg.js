import { cariWilayah, ambilPrakiraan } from '../../lib/bmkg.js';

const HARI = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];

function ikonCuaca(desc = '') {
  const d = desc.toLowerCase();
  if (d.includes('petir')) return '⛈️';
  if (d.includes('hujan lebat')) return '🌧️';
  if (d.includes('hujan')) return '🌦️';
  if (d.includes('kabut') || d.includes('asap') || d.includes('udara kabur')) return '🌫️';
  if (d.includes('berawan tebal')) return '☁️';
  if (d.includes('berawan')) return '⛅';
  if (d.includes('cerah')) return '☀️';
  return '🌡️';
}

// "2026-12-15 22:00:00" -> { tanggal: "2026-12-15", jam: "22:00" }
const pecahWaktu = (s = '') => ({ tanggal: s.slice(0, 10), jam: s.slice(11, 16) });

function labelHari(tanggal) {
  const [y, m, d] = tanggal.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return `${HARI[dt.getUTCDay()]}, ${String(d).padStart(2, '0')}-${String(m).padStart(2, '0')}-${y}`;
}

async function handle(sock, messageInfo) {
  const { remoteJid, message, prefix, command, content } = messageInfo;

  if (!content || !content.trim()) {
    return await sock.sendMessage(
      remoteJid,
      {
        text:
          `_⚠️ Format Penggunaan:_\n\n_💬 Contoh:_\n_*${prefix + command} bandung*_\n_*${prefix + command} kopo*_\n\n` +
          `_Nama sama di banyak daerah? Tambahkan kota/kabupatennya:_ _*${prefix + command} kopo bandung*_`,
      },
      { quoted: message },
    );
  }

  await sock.sendMessage(remoteJid, { react: { text: '⏰', key: message.key } });

  try {
    const hasil = await cariWilayah(content);

    if (!hasil.length) {
      return await sock.sendMessage(
        remoteJid,
        {
          text: `_❌ Daerah *${content.trim()}* tidak ditemukan._\n_Gunakan nama kota/kabupaten, kecamatan, atau kelurahan/desa di Indonesia._`,
        },
        { quoted: message },
      );
    }

    const pilihan = hasil[0];
    const { lokasi, cuaca } = await ambilPrakiraan(pilihan.adm4);

    const sekarang = cuaca[0];
    let teks = `_*🌤️ PRAKIRAAN CUACA BMKG*_\n\n`;
    teks += `📍 *${pilihan.nama}*\n`;
    if (pilihan.kodeCocok.split('.').length < 4 && lokasi?.desa) {
      teks += `_(titik prakiraan: ${lokasi.desa}, ${lokasi.kecamatan})_\n`;
    }

    if (sekarang) {
      teks += `\n*◧ Saat ini (${pecahWaktu(sekarang.local_datetime).jam})*\n`;
      teks += `${ikonCuaca(sekarang.weather_desc)} ${sekarang.weather_desc} • 🌡️ ${sekarang.t}°C • 💧 ${sekarang.hu}% • 💨 ${sekarang.ws} km/j dari ${sekarang.wd}\n`;
    }

    // Dikelompokkan per hari, tiap baris = slot 3 jam
    const perHari = new Map();
    for (const c of cuaca.slice(1)) {
      const { tanggal, jam } = pecahWaktu(c.local_datetime);
      if (!perHari.has(tanggal)) perHari.set(tanggal, []);
      perHari.get(tanggal).push(`${jam} ${ikonCuaca(c.weather_desc)} ${c.weather_desc}, ${c.t}°C, ${c.hu}%`);
    }
    for (const [tanggal, baris] of perHari) {
      teks += `\n*◧ ${labelHari(tanggal)}*\n${baris.join('\n')}\n`;
    }

    const lain = hasil.slice(1, 6).map((h) => `• ${h.nama}`);
    if (lain.length) {
      teks += `\n_Lokasi lain bernama sama:_\n${lain.join('\n')}\n_Persempit dengan:_ _*${prefix + command} ${content.trim()} <kota/kabupaten>*_\n`;
    }

    teks += `\n_Sumber: BMKG (data.bmkg.go.id)_`;

    await sock.sendMessage(remoteJid, { text: teks }, { quoted: message });
  } catch (error) {
    console.error(`[BMKG] Gagal mengambil prakiraan untuk "${content}":`, error?.message || error);
    await sock.sendMessage(
      remoteJid,
      { text: `_❌ Gagal mengambil data BMKG, coba lagi nanti._\n\n_Detail: ${error?.message || error}_` },
      { quoted: message },
    );
  }
}

export default {
  handle,
  Commands: ['bmkg', 'cuaca'],
  OnlyPremium: false,
  OnlyOwner: false,
};
