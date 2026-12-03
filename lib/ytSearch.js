/**
 * ytSearch.js - Scraper pencarian YouTube ringan (tanpa dependensi).
 *
 * Mengambil halaman hasil pencarian YouTube lalu membaca objek ytInitialData.
 * Dipakai sebagai sumber pencarian PERTAMA untuk .play / .playvid
 * (lihat cariYouTube di lib/ytdownloader.js). Video live/upcoming dilewati.
 */


import https from 'node:https';

const BASE_URL = 'https://www.youtube.com';
const USER_AGENT = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';

const compact = value => {
    const number = Number(value) || 0;

    if (number >= 1e9) return `${(number / 1e9).toFixed(1).replace(/\.0$/, '')}B`;
    if (number >= 1e6) return `${(number / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
    if (number >= 1e3) return `${(number / 1e3).toFixed(1).replace(/\.0$/, '')}K`;

    return number ? String(number) : '-';
};

const getText = value => {
    if (typeof value === 'string') return value;
    if (value?.simpleText) return value.simpleText;

    return value?.runs?.map(run => run.text || '').join('') || '';
};

const parseDuration = value => {
    if (!value) return '-';

    return value.split(':').reduce(
        (total, part) => total * 60 + Number(part),
        0
    );
};

const extractJSON = (html, marker) => {
    const startIndex = html.indexOf(marker);
    if (startIndex === -1) return null;

    const start = html.indexOf('{', startIndex + marker.length);
    if (start === -1) return null;

    let depth = 0;
    let quoted = false;
    let escaped = false;

    for (let i = start; i < html.length; i++) {
        const char = html[i];

        if (quoted) {
            if (escaped) escaped = false;
            else if (char === '\\') escaped = true;
            else if (char === '"') quoted = false;

            continue;
        }

        if (char === '"') quoted = true;
        else if (char === '{') depth++;
        else if (char === '}' && --depth === 0) {
            try {
                return JSON.parse(html.slice(start, i + 1));
            } catch {
                return null;
            }
        }
    }

    return null;
};

class YouTubeSearch {
    constructor({ timeout = 30000 } = {}) {
        this.timeout = timeout;
    }

    get(url) {
        return new Promise((resolve, reject) => {
            const request = https.get(url, {
                timeout: this.timeout,
                maxHeaderSize: 65536,
                headers: {
                    'user-agent': USER_AGENT,
                    accept: 'text/html',
                    'accept-encoding': 'identity',
                    'accept-language': 'en-US'
                }
            }, response => {
                const chunks = [];

                response.on('data', chunk => chunks.push(chunk));

                response.on('end', () => {
                    if (response.statusCode !== 200) {
                        return reject(
                            new Error(`HTTP ${response.statusCode}`)
                        );
                    }

                    resolve(Buffer.concat(chunks).toString('utf8'));
                });
            });

            request.on('timeout', () => {
                request.destroy(new Error('Request timeout'));
            });

            request.on('error', reject);
        });
    }

    async search(query) {
        const q = String(query || '').trim();

        if (!q) throw new Error('Query kosong');

        const url = `${BASE_URL}/results?search_query=${encodeURIComponent(q)}&hl=en&gl=US`;

        const html = await this.get(url);
        const data = extractJSON(html, 'ytInitialData');

        if (!data) {
            throw new Error('ytInitialData tidak ditemukan');
        }

        const videos = [];
        const seen = new Set();

        const extractVideos = node => {
            if (!node || typeof node !== 'object') return;

            const video = node.videoRenderer;

            if (video) {
                const id = video.videoId;
                const badges = (video.badges || [])
                    .map(badge => badge.metadataBadgeRenderer?.label || '')
                    .join(' ');

                const isLive = getText(video.viewCountText)
                    .toLowerCase()
                    .includes('watching');

                if (
                    id &&
                    !seen.has(id) &&
                    !isLive &&
                    !/LIVE|UPCOMING/i.test(badges)
                ) {
                    seen.add(id);

                    const channel = video.ownerText?.runs?.[0]
                        || video.longBylineText?.runs?.[0]
                        || {};

                    const channelPath =
                        channel.navigationEndpoint?.commandMetadata?.webCommandMetadata?.url
                        || channel.navigationEndpoint?.browseEndpoint?.canonicalBaseUrl;

                    const duration = getText(video.lengthText);

                    videos.push({
                        title: getText(video.title) || '-',

                        description:
                            getText(video.detailedMetadataSnippets?.[0]?.snippetText)
                            || getText(video.descriptionSnippet)
                            || '-',

                        channel: channel.text || '-',

                        channel_url: channelPath
                            ? `${BASE_URL}${channelPath}`
                            : '-',

                        type: 'video',
                        id,

                        duration: duration || '-',

                        seconds: duration
                            ? parseDuration(duration)
                            : '-',

                        views: compact(
                            getText(video.viewCountText).replace(/\D/g, '')
                        ),

                        upload_at: getText(video.publishedTimeText) || '-',

                        image_url:
                            video.thumbnail?.thumbnails?.[0]?.url?.split('?')[0]
                            || '-',

                        url: `${BASE_URL}/watch?v=${id}`
                    });
                }
            }

            for (const value of Object.values(node)) {
                extractVideos(value);
            }
        };

        extractVideos(data);

        return videos;
    }
}

export { YouTubeSearch };
export default YouTubeSearch;
