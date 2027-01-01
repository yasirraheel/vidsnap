// SubDown — OUR OWN backend. The uploaded zip is ONLY a template.
// No SaveFrom backend, no SaveFrom API URLs, no third-party downloader
// API is used anywhere in this project. The only fetcher is yt-dlp
// running on OUR server, plus ffmpeg for merging when available.
// Flow (Hostinger-safe, job-based): user pastes a link ->
// POST /api/info (yt-dlp --dump-json) -> user picks quality ->
// POST /api/jobs starts the download in the BACKGROUND and returns a
// job id immediately, so Hostinger's 120-second request limit never
// kills a long download. Frontend polls GET /api/jobs/:id, and when
// ready GET /api/jobs/:id/file streams the file to the user, then the
// server deletes it.
// That server-first step is what lets a video blocked in the user's
// country still work, as long as it is available in the server's country.
// It does NOT bypass a block in the server's country too, or a private,
// login-only, or age-gated video.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(root, 'public');
// Job files live in the app folder by default so it works on shared
// hosting where /tmp may be restricted. Override with JOBS_DIR.
const jobsDir = process.env.JOBS_DIR || path.join(root, '.jobs');
fs.mkdirSync(jobsDir, { recursive: true });

const PORT = Number(process.env.PORT || 4175);
const HOST = process.env.HOST || '0.0.0.0';
// yt-dlp binary: env override, else bundled standalone ./yt-dlp, else PATH
const localYtDlp = path.join(root, 'yt-dlp');
const YTDLP = process.env.YTDLP || (fs.existsSync(localYtDlp) ? localYtDlp : 'yt-dlp');
// GitHub pushes lose the executable bit, which used to break yt-dlp
// with EACCES after a git pull — make sure it is executable on start.
for (const f of [localYtDlp, path.join(root, 'yt-dlp.bin')]) { try { if (fs.existsSync(f)) fs.chmodSync(f, 0o755); } catch {} }
// ffmpeg: check env, ~/bin, then PATH. Static ffmpeg 7.0.2 was
// installed on Hostinger at ~/bin/ffmpeg (no login, no API needed).
// It is used for merging AND for direct .mp4/.m3u8 links, which need
// no yt-dlp, no cookies, and no login at all.
// Under lsnode/Passenger, HOME (and os.homedir()) is the site's
// public_html dir, NOT the user home — so ~/.cookies/youtube.txt and
// ~/bin/ffmpeg were never found and YouTube fell back to the android
// client with no cookies ("Sign in to confirm you're not a bot").
// The app may live directly at <home>/domains/<domain>/public_html or in a
// nested folder below public_html. Derive the account home from the
// `/domains/` marker instead of assuming a fixed nesting depth; otherwise
// moving the checkout from hassanagro.com/public_html/downsub to
// vidsnap.online/public_html would make ~/bin/ffmpeg and ~/bin/deno vanish.
const domainsMatch = root.match(/^(.+?)[\\/]domains[\\/]/);
const REAL_HOME = domainsMatch ? domainsMatch[1] : path.resolve(root, '..', '..', '..', '..');
const FFMPEG_CANDIDATES = [process.env.FFMPEG, path.join(root, 'ffmpeg'), path.join(REAL_HOME, 'bin', 'ffmpeg'), path.join(os.homedir(), 'bin', 'ffmpeg'), '/usr/bin/ffmpeg', 'ffmpeg'];
const FFMPEG = FFMPEG_CANDIDATES.find(p => { try { return p && spawnSync(p, ['-version'], { stdio: 'ignore' }).status === 0; } catch { return false; } }) || null;
const HAS_FFMPEG = !!FFMPEG;
// ffprobe (for verifying a finished file really is the full video):
// it ships next to ffmpeg in ~/bin, but NOT next to the app-dir ffmpeg.
const FFPROBE_CANDIDATES = [process.env.FFPROBE, FFMPEG ? FFMPEG.replace(/ffmpeg$/, 'ffprobe') : null, path.join(REAL_HOME, 'bin', 'ffprobe'), path.join(os.homedir(), 'bin', 'ffprobe'), '/usr/bin/ffprobe', 'ffprobe'];
const FFPROBE = FFPROBE_CANDIDATES.find(p => { try { return p && spawnSync(p, ['-version'], { stdio: 'ignore' }).status === 0; } catch { return false; } }) || null;
// Duration of a finished media file in seconds (null when ffprobe is
// missing or cannot read the file). Used to catch truncated downloads:
// ffmpeg can exit 0 with only the first minute of an HLS stream.
function probeDuration(file) {
  if (!FFPROBE) return null;
  try {
    const r = spawnSync(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file], { encoding: 'utf8', timeout: 15000 });
    const d = parseFloat((r.stdout || '').trim());
    return Number.isFinite(d) && d > 0 ? d : null;
  } catch { return null; }
}
// YouTube cookies (optional, for bot-check): set COOKIES_FILE in the
// environment, or put a cookies.txt next to server.mjs. The file must
// live OUTSIDE public_html so it is never web-accessible, and must
// never be committed or put in a deploy zip. It is only used by yt-dlp
// to prove to YouTube that the request comes from a logged-in account.
const COOKIES_CANDIDATES = [
  process.env.COOKIES_FILE,
  path.join(root, 'cookies.txt'),
  path.join(REAL_HOME, '.cookies', 'youtube.txt'),
  path.join(os.homedir(), '.cookies', 'youtube.txt'),
];
const COOKIES_FILE = COOKIES_CANDIDATES.find(p => p && fs.existsSync(p)) || null;
console.log(`SubDown starting: yt-dlp=${YTDLP} ffmpeg=${FFMPEG || 'none'} cookies=${COOKIES_FILE ? 'loaded' : 'none'}`);

const MAX_BYTES = Number(process.env.MAX_BYTES || 2 * 1024 * 1024 * 1024); // 2 GB
const MAX_DURATION = Number(process.env.MAX_DURATION || 3 * 60 * 60); // 3 hours

const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.mp4': 'video/mp4', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.json': 'application/json', '.xml': 'application/xml', '.txt': 'text/plain' };
// Own-backend args, applied to every yt-dlp call. No API, no login
// is required for the server itself: yt-dlp + Deno (JS challenge
// solver, ~/bin/deno on Hostinger) + ffmpeg are all self-contained.
// The android player client is what got YouTube working from a clean
// server IP; do NOT force player_client=web when cookies are present.
// Proven 2026-11-16 on ytdown.cineworm.org: web + cookies returns
// storyboard/images only ("Requested format is not available"), while
// cookies with yt-dlp's default client returns full formats to 2160p.
// Android does not support cookies, so it is only used with no cookies.
// The cookies file is a whole-browser export: it holds YouTube login
// cookies AND stale session cookies for TikTok, Instagram, X, etc.
// Sending those stale TikTok cookies (msToken, ttwid, tt_csrf_token)
// makes TikTok answer HTTP 403 (proven 2026-11-12 on
// vt.tiktok.com/ZSpHogRWk: same link 403s with --cookies and works
// without, 6/6 in a controlled A/B test). Cookies are therefore only
// ever sent to YouTube, where they prove a logged-in account; every
// other site gets no cookies at all.
function siteArgs(url) {
  try {
    const h = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
    if (h.includes('youtube') || h === 'youtu.be') {
      return COOKIES_FILE ? ['--cookies', COOKIES_FILE] : ['--extractor-args', 'youtube:player_client=android'];
    }
  } catch {}
  return [];
}
const BASE_ARGS = ['--force-ipv4', '--js-runtimes', 'deno', '--extractor-retries', '5', '--retry-sleep', 'extractor:15', ...(FFMPEG ? ['--ffmpeg-location', FFMPEG] : [])];
// Extra PATH for yt-dlp to find deno/node/ffmpeg on shared hosting.
const CHILD_PATH = [path.join(REAL_HOME, 'bin'), path.join(os.homedir(), 'bin'), '/opt/alt/alt-nodejs20/root/usr/bin', process.env.PATH].filter(Boolean).join(':');
const CHILD_ENV = { ...process.env, PATH: CHILD_PATH };

function detectPlatform(url) {
  try {
    const h = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
    if (h.includes('youtube') || h === 'youtu.be') return 'YouTube';
    if (h.includes('tiktok')) return 'TikTok';
    if (h.includes('instagram')) return 'Instagram';
    if (h.includes('facebook') || h === 'fb.watch') return 'Facebook';
    if (h.includes('linkedin') || h === 'lnkd.in') return 'LinkedIn';
    if (h.includes('twitter') || h === 'x.com') return 'X / Twitter';
    if (h.includes('vimeo')) return 'Vimeo';
    if (h.includes('dailymotion')) return 'Dailymotion';
    if (h.includes('reddit')) return 'Reddit';
    if (h.includes('pinterest')) return 'Pinterest';
    if (h.includes('twitch')) return 'Twitch';
    return h;
  } catch { return 'Unknown'; }
}
function validUrl(s) { try { const u = new URL(s); return u.protocol === 'http:' || u.protocol === 'https:'; } catch { return false; } }
// TikTok photo posts are not videos. TikTok short links can redirect to
// `/photo/<id>` while looking like an ordinary share link, and yt-dlp then
// reports the misleading generic "unsupported URL" error. Keep this check
// explicit so the user gets the real reason and can paste a `/video/` link.
function tiktokPhotoUrl(url) {
  try {
    const u = new URL(String(url));
    const h = u.hostname.replace(/^www\./, '').toLowerCase();
    return (h === 'tiktok.com' || h.endsWith('.tiktok.com')) && /\/photo\/\d+/i.test(u.pathname);
  } catch { return false; }
}
function tiktokShortUrl(url) {
  try {
    const h = new URL(String(url)).hostname.replace(/^www\./, '').toLowerCase();
    return /^(?:vt|vm|m)\.tiktok\.com$/.test(h);
  } catch { return false; }
}
function isTikTokUrl(url) {
  try {
    const h = new URL(String(url)).hostname.replace(/^www\./, '').toLowerCase();
    return h === 'tiktok.com' || h.endsWith('.tiktok.com');
  } catch { return false; }
}
function tiktokPhotoError() {
  return 'This TikTok photo post could not be read. Please try the link again, or copy the post link again from TikTok.';
}

function isFacebookUrl(url) {
  try {
    const h = new URL(String(url)).hostname.replace(/^www\./, '').toLowerCase();
    return h === 'facebook.com' || h.endsWith('.facebook.com') || h === 'fb.watch' || h === 'fb.com' || h.endsWith('.fb.com');
  } catch { return false; }
}
function cleanFacebookUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.hostname === 'm.facebook.com' || u.hostname === 'mbasic.facebook.com' || u.hostname === 'web.facebook.com') {
      u.hostname = 'www.facebook.com';
    }
    for (const k of ['mibextid', 'rdid', 'share_url', 'fs', 'ref']) u.searchParams.delete(k);
    return u.toString();
  } catch { return rawUrl; }
}
const fbInfoCache = new Map(); // url -> { info, ts }
function decodeFbJsonUrl(s) {
  if (!s) return '';
  return String(s)
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\\//g, '/')
    .replace(/&amp;/g, '&');
}
async function fetchFacebookHtml(targetUrl) {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'Upgrade-Insecure-Requests': '1',
  };
  const r = await fetch(targetUrl, { headers, redirect: 'follow', signal: AbortSignal.timeout(20000) });
  return { status: r.status, url: r.url || targetUrl, html: await r.text() };
}
async function getFacebookInfo(rawUrl) {
  let pageUrl = cleanFacebookUrl(rawUrl);
  if (/fb\.watch|\/share\//i.test(pageUrl)) {
    try { pageUrl = cleanFacebookUrl(await resolveRedirects(pageUrl)); } catch {}
  }
  const cached = fbInfoCache.get(pageUrl);
  if (cached && Date.now() - cached.ts < 15 * 60 * 1000) return cached.info;
  let res = await fetchFacebookHtml(pageUrl);
  let html = res.html || '';
  const extractUrls = src => {
    const pick = re => { const m = src.match(re); return m ? decodeFbJsonUrl(m[1]) : ''; };
    const hd = pick(/"browser_native_hd_url"\s*:\s*"([^"]+)"/) ||
      pick(/"playable_url_quality_hd"\s*:\s*"([^"]+)"/) ||
      pick(/"hd_src_no_ratelimit"\s*:\s*"([^"]+)"/) ||
      pick(/"hd_src"\s*:\s*"([^"]+)"/);
    const sd = pick(/"browser_native_sd_url"\s*:\s*"([^"]+)"/) ||
      pick(/"playable_url"\s*:\s*"([^"]+)"/) ||
      pick(/"sd_src_no_ratelimit"\s*:\s*"([^"]+)"/) ||
      pick(/"sd_src"\s*:\s*"([^"]+)"/) ||
      pick(/<meta[^>]+property=["']og:video(?::secure_url|:url)?["'][^>]+content=["']([^"']+)["']/i) ||
      pick(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:video(?::secure_url|:url)?["']/i);
    return { hd: /^https?:\/\//i.test(hd) ? hd : '', sd: /^https?:\/\//i.test(sd) ? sd : '' };
  };
  let found = extractUrls(html);
  if (!found.hd && !found.sd) {
    try {
      const embedUrl = 'https://www.facebook.com/plugins/video.php?href=' + encodeURIComponent(pageUrl) + '&show_text=0';
      const er = await fetchFacebookHtml(embedUrl);
      if (er.html) {
        found = extractUrls(er.html);
        if (found.hd || found.sd) html = er.html + '\n' + html;
      }
    } catch {}
  }
  if (!found.hd && !found.sd) {
    const isLogin = /\/login\/|login_form|You must log in to continue/i.test(res.url + ' ' + html);
    throw new Error(isLogin ? 'FB_LOGIN_WALL' : 'FB_NO_VIDEO');
  }
  const meta = (prop) => {
    const m1 = html.match(new RegExp(`<meta[^>]+property=["']${prop}["'][^>]+content=["']([^"']+)["']`, 'i'));
    const m2 = html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+property=["']${prop}["']`, 'i'));
    return decodeFbJsonUrl((m1 && m1[1]) || (m2 && m2[1]) || '').replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)));
  };
  const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  const title = (meta('og:title') || (titleMatch ? titleMatch[1] : '') || 'Facebook video').replace(/\s*\|\s*Facebook\s*$/i, '').replace(/\s+/g, ' ').trim() || 'Facebook video';
  const thumbnail = meta('og:image') || '';
  const durMs = html.match(/"playable_duration_in_ms"\s*:\s*(\d+)/);
  const duration = durMs ? Math.round(Number(durMs[1]) / 1000) : 0;
  const formats = [];
  if (found.hd) formats.push({ label: '720p (HD)', height: 720, fileUrl: found.hd });
  if (found.sd && found.sd !== found.hd) formats.push({ label: '360p (SD)', height: 360, fileUrl: found.sd });
  const info = { title, thumbnail, duration, formats };
  fbInfoCache.set(pageUrl, { info, ts: Date.now() });
  return info;
}

function runYtDlp(args, url, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const p = spawn(YTDLP, [...BASE_ARGS, ...siteArgs(url), ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: CHILD_ENV });
    let out = '', err = '';
    const t = setTimeout(() => { p.kill('SIGKILL'); reject(new Error('Timed out while talking to the video site. Try again.')); }, timeoutMs);
    p.stdout.on('data', d => { out += d; if (out.length > 5_000_000) p.kill(); });
    p.stderr.on('data', d => { err += d; });
    p.on('error', e => { clearTimeout(t); reject(new Error(`yt-dlp not found at ${YTDLP}. (${e.message})`)); });
    p.on('close', code => { clearTimeout(t); if (code === 0) resolve(out); else reject(new Error(friendlyError(err || out || `yt-dlp exited with code ${code}`, url))); });
  });
}
function friendlyError(raw, url) {
  const s = raw.toLowerCase();
  // YouTube is flagged on our server IP right now: bot-checks and
  // storyboard-only responses mean no formats, even logged in. Show a
  // clear "we are working on it" message instead of a scary error.
  if (url && detectPlatform(url) === 'YouTube' && (s.includes('sign in to confirm') || s.includes("confirm you're not a bot") || s.includes('requested format is not available') || s.includes('the page needs to be reloaded') || s.includes('storyboard'))) {
    return 'YouTube downloads are temporarily unavailable. We are working on it and they will be back soon.';
  }
  if (s.includes('not available in your country') || s.includes('blocked in your country')) return 'This video is not available in this region, so it cannot be downloaded here.';
  if (s.includes('private video') || s.includes('login required') || s.includes('sign in')) return 'This video is private or needs a login. It cannot be opened without an account.';
  if (s.includes('412') || s.includes('precondition failed')) return 'That site blocked the download request (HTTP 412). This video cannot be downloaded from here.';
  if (s.includes('age-restricted') || s.includes('age restricted') || s.includes('age gate') || s.includes('age verification')) return 'This video is age-restricted and needs a logged-in account.';
  if (tiktokPhotoUrl(url)) return tiktokPhotoError();
  if (s.includes('unsupported url') || s.includes('no video formats')) return 'This link is not a supported public video link, or the video has no downloadable formats.';
  if (s.includes('video unavailable') || s.includes('removed') || s.includes('deleted')) return 'This video is unavailable, removed, or deleted.';
  if (s.includes('unable to download json metadata') || s.includes('http error 400') || s.includes('bad request')) return 'This video could not be found on that site. The link may be wrong, or the video was removed.';
  if (s.includes('http error 404') || s.includes('not found')) return 'This video could not be found. Check the link and try again.';
  if (s.includes('http error 403') || s.includes('forbidden')) return 'That site refused the download. Try another link.';
  if (s.includes('timed out') || s.includes('timeout')) return 'That site took too long to respond. Please try again.';
  // A download that stopped early (truncated file) — keep the plain
  // wording so the user knows to try again, not that the link is bad.
  if (s.includes('stopped early')) return raw;
  // Never show raw yt-dlp stderr (it leaks internal paths and looks broken).
  return 'Something went wrong while checking this link. Please check the link and try again.';
}
function sendJson(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); }
function readBody(req) { return new Promise((resolve, reject) => { let b = ''; req.on('data', d => { b += d; if (b.length > 10000) req.destroy(); }); req.on('end', () => resolve(b)); req.on('error', reject); }); }
function safeName(s, ext) {
  // Download filename from the platform title — the file the user
  // saves must be named after the video, not "video.mp4". Only
  // filesystem-illegal characters are stripped (/ \ : * ? " < > |
  // and control chars); Unicode letters, emoji and spaces are KEPT
  // (the old version stripped everything but [\w- ], so an emoji-only
  // or non-Latin title collapsed to the generic "video"). The name is
  // trimmed from the END only, byte-aware (Buffer.byteLength): the
  // full filename (stem + extension) fits in 200 bytes, well under
  // the 255-byte filesystem limit, so even a 400-char hashtag/emoji
  // title downloads instead of failing with "File name too long".
  // ext is the extension without the dot ('mp4'); omit it to get
  // just the stem (capped at 195 bytes, leaving room for an extension).
  let t = String(s || '').replace(/[\/\\:*?"<>|]/g, '').replace(/[\x00-\x1f\x7f]/g, '').replace(/\s+/g, ' ').trim().replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  if (!t) t = 'video';
  const e = ext ? '.' + String(ext).replace(/^\./, '') : '';
  const budget = (ext ? 200 : 195) - Buffer.byteLength(e);
  const chars = [...t];
  while (Buffer.byteLength(chars.join('')) > budget && chars.length > 1) chars.pop();
  t = chars.join('').replace(/[.\s]+$/, '');
  if (!t || Buffer.byteLength(t) > budget) t = 'video';
  return t + e;
}
// Title yt-dlp itself resolved for a finished job (--write-info-json
// writes download.info.json next to the file). Used by finishJob so
// the served name is the platform title even though yt-dlp writes to
// a fixed on-disk name.
function ytDlpTitle(jobDir) {
  try { const j = JSON.parse(fs.readFileSync(path.join(jobDir, 'download.info.json'), 'utf8')); return j && j.title ? String(j.title) : null; } catch { return null; }
}
// Content-Disposition for a download: quoted filename for old
// clients plus the RFC 5987 filename* form so Unicode/emoji titles
// survive instead of being mangled by the browser.
function contentDisposition(name, inline = false) {
  const n = String(name || 'video');
  const ascii = n.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
  const type = inline ? 'inline' : 'attachment';
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(n)}`;
}
// Content-Type for a finished job file, by extension: images and PDFs
// (LinkedIn) must not be served as video/mp4, or some browsers and
// apps will not open them correctly.
function fileContentType(file) {
  const ext = path.extname(String(file || '')).toLowerCase();
  if (ext === '.mp3') return 'audio/mpeg';
  if (ext === '.m4a' || ext === '.aac') return 'audio/mp4';
  if (ext === '.ogg' || ext === '.opus') return 'audio/ogg';
  if (ext === '.wav') return 'audio/wav';
  if (ext === '.webm') return 'video/webm';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.pdf') return 'application/pdf';
  if (ext === '.zip') return 'application/zip';
  return 'video/mp4';
}

function downloadArgs(url, quality, outTpl) {
  // Direct media (.mp4/.webm/...) has no height metadata, so height
  // filters match nothing ("Requested format is not available") — use best.
  if (isDirectMedia(url)) {
    if (quality === 'audio') return ['--no-playlist', '--continue', '-f', 'ba/b', '-o', outTpl, url];
    return ['--no-playlist', '--continue', '-f', 'best/b', '-o', outTpl, url];
  }
  // --continue: a retry (or a server restart) resumes the .part file
  // instead of downloading from zero again.
  if (quality === 'audio') {
    return HAS_FFMPEG
      ? ['--no-playlist', '--continue', '-f', 'ba', '-x', '--audio-format', 'mp3', '--audio-quality', '0', '-o', outTpl, url]
      : ['--no-playlist', '--continue', '-f', 'ba/b', '-o', outTpl, url];
  }
  if (HAS_FFMPEG) {
    // Format selector with full fallbacks: DASH (bv+ba) first, then best
    // single file at the wanted height, then any best. TikTok/Facebook
    // often serve single-file MP4s with no separate audio stream, so
    // the bare `bv*+ba/b` selector can fail even when the preview
    // (which only lists formats) succeeds — the extra `/best` fallback
    // covers that case. NOTE: no --trim-filenames here — yt-dlp writes
    // to a fixed "download.<ext>" name (see runYtDlpJob), so there is
    // no long title for it to trim; the platform title is applied to
    // the finished file by finishJob (byte-safe, trimmed from the end).
    const h = quality === 'best' ? 1080 : (parseInt(quality, 10) || 720);
    const f = `bv*[height<=${h}]+ba/b[height<=${h}]/best[height<=${h}]/best`;
    return ['--no-playlist', '--continue', '-f', f, '--merge-output-format', 'mp4', '-o', outTpl, url];
  }
  // No ffmpeg: single pre-merged file only, up to 720p.
  const f = quality === 'best' ? 'best[height<=720]/18/b[height<=720]/best' : `best[height<=${parseInt(quality, 10) || 720}]/b[height<=${parseInt(quality, 10) || 720}]/best`;
  return ['--no-playlist', '--continue', '-f', f, '-o', outTpl, url];
}

// ---- Beeg (native, no yt-dlp: its Beeg extractor is broken) ----
// yt-dlp fails Beeg two ways: the facts API rejects ids with a leading
// zero (Go parses them as octal), and the CDN 403s fragments unless
// they carry Referer: https://beeg.com/ (yt-dlp does not send it on
// fragments, ffmpeg does). So we resolve Beeg ourselves: facts for the
// title, play_url for a signed master playlist, ffmpeg + Referer for
// the download. The signed key is IP-bound, so everything must be
// fetched from this same server.
function beegId(url) { const m = String(url).match(/beeg\.com\/(?:video\/)?-?(\d+)/i); return m ? m[1].replace(/^0+/, '') || '0' : null; }
function fetchText(url, referer, extraHeaders) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36', ...(referer ? { Referer: referer } : {}), ...(extraHeaders || {}) } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) return resolve(fetchText(new URL(res.headers.location, url).toString(), referer, extraHeaders));
      if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
      let b = ''; res.setEncoding('utf8'); res.on('data', d => { b += d; if (b.length > 5_000_000) req.destroy(); }); res.on('end', () => resolve(b));
    });
    req.on('error', reject); req.setTimeout(30000, () => req.destroy(new Error('Timed out')));
  });
}

// ---- Thumbnails via our own server (/api/thumb) ----
// Video cover images live on the platforms' CDNs (xhcdn, ytimg, ...).
// Some of those CDNs are blocked in the user's country, so the cover
// never loads in their browser even though the video itself works
// (the video is downloaded by this server). The frontend therefore
// loads every cover through /api/thumb?url=...&page=... : this server
// fetches it (it can reach the CDNs) and streams it back. Only known
// thumbnail hosts are allowed, only images, max 5 MB, cached on disk
// for 7 days so repeat views cost nothing.
const THUMB_HOSTS = ['ytimg.com', 'hdslb.com', 'xhcdn.com', 'externulls.com', 'fbcdn.net', 'cdninstagram.com', 'tiktokcdn.com', 'tiktokcdn-us.com', 'tiktokv.com', 'muscdn.com', 'twimg.com', 'redd.it', 'vimeocdn.com', 'dmcdn.net', 'pinimg.com', 'userapi.com', 'vk.com', 'scdn.co', 'snapcdn.com', 'sndcdn.com', 'licdn.com', 'kick.com', 'stream.kick.com'];
const thumbsDir = path.join(root, '.thumbs');
fs.mkdirSync(thumbsDir, { recursive: true });
function thumbHostOk(hostname) {
  const h = String(hostname || '').toLowerCase();
  return THUMB_HOSTS.some(s => h === s || h.endsWith('.' + s));
}
function fetchImage(url, referer, redirectsLeft) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(url); } catch { return reject(new Error('Bad thumbnail URL')); }
    if (!thumbHostOk(u.hostname)) return reject(new Error('Thumbnail host not allowed'));
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36', ...(referer ? { Referer: referer } : {}) } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        if (!redirectsLeft) return reject(new Error('Too many redirects'));
        return resolve(fetchImage(new URL(res.headers.location, u).toString(), referer, redirectsLeft - 1));
      }
      if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
      const type = String(res.headers['content-type'] || '');
      if (!type.startsWith('image/')) return reject(new Error('Not an image'));
      const chunks = []; let size = 0;
      res.on('data', d => { size += d.length; if (size > 5_000_000) { req.destroy(new Error('Thumbnail too large')); } else chunks.push(d); });
      res.on('end', () => resolve({ type: type.split(';')[0].trim(), buf: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject); req.setTimeout(10000, () => req.destroy(new Error('Timed out')));
  });
}
async function getBeegInfo(id) {
  const facts = JSON.parse(await fetchText(`https://store.externulls.com/facts/file/${id}`));
  const title = (facts.file?.data || []).find(d => d.cd_column === 'sf_name')?.cd_value || 'Beeg video';
  const duration = facts.file?.fl_duration || 0;
  const playRaw = (await fetchText(`https://store.externulls.com/video/play_url/${id}`)).trim();
  const master = await fetchText('https://video.beeg.com/' + playRaw, 'https://beeg.com/');
  // Master playlist: pick h264 (avc1) variants only, one per height.
  const formats = []; const seen = new Set();
  const lines = master.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/#EXT-X-STREAM-INF:.*RESOLUTION=\d+x(\d+),CODECS="avc1[^"]*"/);
    if (!m) continue;
    const height = parseInt(m[1], 10);
    if (seen.has(height) || !lines[i + 1]) continue; seen.add(height);
    let vurl = lines[i + 1].trim();
    if (vurl.startsWith('//')) vurl = 'https:' + vurl;
    else if (vurl.startsWith('/')) vurl = 'https://video.beeg.com' + vurl;
    formats.push({ label: `${height}p`, height, variantUrl: vurl });
  }
  formats.sort((a, b) => b.height - a.height);
  if (!formats.length) throw new Error('No downloadable formats found for this Beeg video.');
  // Thumbnail: Beeg's own player uses the last fc_thumbs frame at
  // thumbs.externulls.com/videos/{fileId}/{offset}.webp?size=480x{height}.
  const thumbs = facts.fc_facts?.[0]?.fc_thumbs || [];
  // Some newer Beeg records omit fc_thumbs even though the CDN still
  // serves frame 0. Keep a preview available instead of returning an
  // empty thumbnail and making the result card collapse upward.
  const offset = thumbs.length ? thumbs[thumbs.length - 1] : 0;
  const fw = facts.file?.fl_width || 1920, fh = facts.file?.fl_height || 1080;
  const thumbnail = `https://thumbs.externulls.com/videos/${id}/${offset}.webp?size=480x${Math.round(480 * fh / fw)}`;
  return { title, duration, formats, thumbnail };
}
function beegVariantFor(info, quality) {
  const want = quality === 'best' ? 1080 : (parseInt(quality, 10) || 720);
  const ok = info.formats.filter(f => f.height <= want);
  return (ok[0] || info.formats[info.formats.length - 1]);
}

// ---- Bilibili (native, no yt-dlp: bilibili.com answers the video
// webpage with HTTP 412 from this server's IP, so yt-dlp's extractor
// never gets past "Downloading webpage" and falls back to generic
// (no formats at all). The api.bilibili.com endpoints work fine with
// a buvid3 device cookie, and the playurl API hands back a direct
// mp4 — same native pattern as Beeg. No login: the API grants at
// most 720p anonymously, so only 720p/480p/360p are offered.
function bilibiliId(url) {
  try {
    const u = new URL(url);
    if (!/(\.|^)bilibili\.com$/.test(u.hostname)) return null;
    const m = u.pathname.match(/\/video\/(BV[\w]+|av\d+)/i);
    if (!m) return null;
    const id = m[1];
    return /^bv/i.test(id) ? { bvid: id } : { aid: id.slice(2) };
  } catch { return null; }
}
async function bilibiliApi(path, buvid3) {
  const text = await fetchText('https://api.bilibili.com' + path, 'https://www.bilibili.com/', {
    ...(buvid3 ? { Cookie: `buvid3=${buvid3}` } : {}),
  });
  const j = JSON.parse(text);
  if (j.code !== 0) throw new Error('Bilibili API error: ' + (j.message || j.code));
  return j.data;
}
async function getBilibiliInfo(id) {
  // Device cookie first: without buvid3 the API returns a block page.
  const spi = JSON.parse(await fetchText('https://api.bilibili.com/x/frontend/finger/spi'));
  const buvid3 = spi?.data?.b_3 || '';
  const q = id.bvid ? `bvid=${id.bvid}` : `aid=${id.aid}`;
  const view = await bilibiliApi(`/x/web-interface/view?${q}`, buvid3);
  const cid = view.pages?.[0]?.cid || view.cid;
  if (!cid) throw new Error('No video found for this Bilibili link.');
  return {
    title: view.title || 'Bilibili video',
    duration: view.duration || 0,
    thumbnail: (view.pic || '').replace(/^http:/, 'https:'),
    formats: [{ label: '720p', height: 720 }, { label: '480p', height: 480 }, { label: '360p', height: 360 }],
    buvid3, cid, bvid: id.bvid, aid: id.aid,
  };
}
function bilibiliQn(quality) {
  // qn codes: 16=360p, 32=480p, 64=720p, 80=1080p (needs login; the
  // API downgrades anonymous requests to 720p, so ask for 80 = best).
  // `quality` is a height ('best', '720', '480', '360'), not a qn
  // code — compare against heights, then map to the qn code.
  const wantHeight = quality === 'best' ? 720 : (parseInt(quality, 10) || 720);
  if (wantHeight >= 720) return 80;
  if (wantHeight >= 480) return 32;
  return 16;
}
async function bilibiliFileUrl(info, quality) {
  const q = info.bvid ? `bvid=${info.bvid}` : `aid=${info.aid}`;
  const data = await bilibiliApi(`/x/player/playurl?${q}&cid=${info.cid}&qn=${bilibiliQn(quality)}&fnval=1`, info.buvid3);
  const durl = data.durl?.[0];
  if (!durl?.url) throw new Error('No downloadable file for this Bilibili video.');
  return { url: durl.url, size: durl.size || 0 };
}
function runBilibiliJob(job, jobDir) {
  getBilibiliInfo(bilibiliId(job.url)).then(async info => {
    try {
      const { url: fileUrl, size: expectedSize } = await bilibiliFileUrl(info, job.quality);
      job.title = info.title;
      const mp4File = path.join(jobDir, safeName(info.title, 'mp4'));
      const mp3File = path.join(jobDir, safeName(info.title, 'mp3'));
      // -reconnect: Bilibili's CDN sometimes drops the connection
      // mid-file (a test download stopped at 63/80 MB) and ffmpeg
      // still exits 0, so a truncated file would be served as ready.
      const p = spawn(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'info', '-headers', 'Referer: https://www.bilibili.com/', '-user_agent', 'Mozilla/5.0', '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5', '-i', fileUrl, '-c', 'copy', mp4File], { stdio: ['ignore', 'pipe', 'pipe'], env: CHILD_ENV });
      job.proc = p;
      let err = '';
      const dur = info.duration || 0;
      p.stderr.on('data', d => {
        err += d;
        const m = err.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g);
        if (m && dur) {
          const last = m[m.length - 1].match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
          const secs = (+last[1]) * 3600 + (+last[2]) * 60 + parseFloat(last[3]);
          job.progress = Math.min(99, Math.round(secs / dur * 100));
        } else if (m) job.progress = 50;
      });
      p.on('error', e => { job.status = 'error'; job.error = `ffmpeg not found. (${e.message})`; pumpQueue(); });
      p.on('close', code => {
        job.proc = null;
        if (job.status === 'cancelled') return;
        if (code !== 0) { finishJob(job, jobDir, err || `ffmpeg exited with code ${code}`); return; }
        // The API grants 720p most of the time but sometimes hands
        // back a lower-quality file, and a dropped connection can
        // still exit 0 — so check the size before calling it ready.
        if (expectedSize > 0) {
          let got = 0; try { got = fs.statSync(mp4File).size; } catch {}
          if (got < expectedSize * 0.9) {
            job.status = 'error';
            job.error = 'The download stopped early (only part of the video arrived). Please try again.';
            try { fs.rmSync(mp4File, { force: true }); } catch {}
            pumpQueue(); return;
          }
        }
        if (job.quality === 'audio') {
          const c = spawn(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-i', mp4File, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', mp3File], { stdio: ['ignore', 'pipe', 'pipe'], env: CHILD_ENV });
          job.proc = c;
          let cerr = '';
          c.stderr.on('data', d => { cerr += d; });
          c.on('error', e => { job.status = 'error'; job.error = `ffmpeg not found. (${e.message})`; pumpQueue(); });
          c.on('close', ccode => {
            job.proc = null;
            if (job.status === 'cancelled') return;
            if (ccode !== 0) { finishJob(job, jobDir, cerr || `ffmpeg exited with code ${ccode}`); return; }
            try { fs.rmSync(mp4File, { force: true }); } catch {}
            finishJob(job, jobDir, null);
          });
          return;
        }
        finishJob(job, jobDir, null);
      });
    } catch (e) { job.status = 'error'; job.error = 'This Bilibili video could not be downloaded. The link may be wrong, or the video was removed.'; pumpQueue(); }
  }).catch(e => { job.status = 'error'; job.error = 'This Bilibili video could not be found. The link may be wrong, or the video was removed.'; pumpQueue(); });
}
// ---- LinkedIn (native, no yt-dlp: yt-dlp has no LinkedIn extractor,
// so every LinkedIn link failed with "unsupported URL". A public post
// page is plain HTML with the media URLs embedded in it, no login
// needed: videos are direct dms.licdn.com mp4 files (one per quality),
// images are media.licdn.com dms/image files, and document posts
// expose a manifest whose transcribedDocumentUrl is the real PDF.
// Same native pattern as Beeg / Bilibili: fetch the page, pull the
// file URLs out, download them directly from this server. Private
// posts show a login wall instead of media, so they still fail with a
// clear message. lnkd.in short links are resolved first.
function isLinkedInHost(url) {
  try {
    const h = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
    return h === 'linkedin.com' || h.endsWith('.linkedin.com') || h === 'lnkd.in';
  } catch { return false; }
}
function linkedinPostUrl(url) {
  try {
    const u = new URL(url);
    const h = u.hostname.replace(/^www\./, '').toLowerCase();
    if (h === 'linkedin.com' || h.endsWith('.linkedin.com')) {
      // Authwall / login redirects carry the real post in a query
      // parameter (redirect / session_redirect). Unwrap it instead of
      // giving up: giving up used to fall through to yt-dlp, which
      // has no LinkedIn extractor and reported "unsupported URL".
      for (const key of ['redirect', 'session_redirect', 'url']) {
        const inner = u.searchParams.get(key);
        if (inner) {
          const found = linkedinPostUrl(new URL(inner, u).toString());
          if (found && !found.startsWith('SHORT:')) return found;
        }
      }
      const p = decodeURIComponent(u.pathname);
      if (/\/posts\//.test(p) || /\/feed\/update\/urn:li:(activity|ugcPost|share):/.test(p) || /\/embed\/feed\/update\//.test(p)) {
        return 'https://www.linkedin.com' + p.replace(/\/$/, '');
      }
      return null;
    }
    if (h === 'lnkd.in') return 'SHORT:' + url;
    return null;
  } catch { return null; }
}
function resolveRedirects(url, left) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(url); } catch { return reject(new Error('Bad URL')); }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        if ((left ?? 5) <= 0) return reject(new Error('Too many redirects'));
        res.resume();
        return resolve(resolveRedirects(new URL(res.headers.location, u).toString(), (left ?? 5) - 1));
      }
      res.resume();
      resolve(u.toString());
    });
    req.on('error', reject); req.setTimeout(20000, () => req.destroy(new Error('Timed out')));
  });
}
// TikTok's web extractor currently handles `/video/` posts but not the
// newer `/photo/` carousel posts. TikWM exposes the signed CDN image URLs
// for public posts, so use it only for TikTok photo posts; regular TikTok
// videos continue through our normal yt-dlp path.
async function getTikTokPhotoInfo(url) {
  const api = 'https://www.tikwm.com/api/?url=' + encodeURIComponent(url);
  const raw = await fetchText(api, 'https://www.tikwm.com/');
  let body;
  try { body = JSON.parse(raw); } catch { throw new Error('TikTok photo API returned invalid data.'); }
  const d = body && body.data;
  if (!d || body.code !== 0) return null;
  const images = [];
  const seen = new Set();
  const add = value => {
    const list = Array.isArray(value) ? value : [value];
    for (const item of list) {
      const u = typeof item === 'string' ? item : (item && (item.url || item.url_list || item.urlList));
      const urls = Array.isArray(u) ? u : [u];
      for (const candidate of urls) {
        if (!candidate || typeof candidate !== 'string' || !/^https?:\/\//i.test(candidate)) continue;
        try {
          const h = new URL(candidate).hostname.toLowerCase();
          if (!(h.endsWith('.tiktokcdn.com') || h.endsWith('.tiktokcdn-us.com') || h.endsWith('.tiktokv.com') || h.endsWith('.muscdn.com'))) continue;
        } catch { continue; }
        if (!seen.has(candidate)) { seen.add(candidate); images.push(candidate); }
        break;
      }
    }
  };
  add(d.images);
  if (!images.length) return null;
  const author = d.author && (d.author.nickname || d.author.unique_id || d.author.uniqueId) || '';
  const title = String(d.title || d.desc || 'TikTok photo').replace(/\s+/g, ' ').trim() || 'TikTok photo';
  const cover = typeof d.cover === 'string' && d.cover.startsWith('http') ? d.cover : images[0];
  // Photo posts carry a music track. TikWM returns it as `music`
  // (and music_info.play), an MP3 on TikTok's CDN, with its length in
  // music_info.duration. That gives the three downloads a photo post
  // should offer: the images, the MP3, and the slideshow video made
  // from images plus music, the way TikTok plays the post.
  const musicUrl = [d.music, d.music_info && d.music_info.play].find(u => typeof u === 'string' && /^https?:\/\//i.test(u)) || '';
  const musicDuration = Number(d.music_info && d.music_info.duration) || 0;
  const imageFormats = images.slice(0, 20).map((fileUrl, i) => ({ label: `Image ${i + 1}`, height: `image${i}`, fileUrl }));
  const formats = musicUrl
    ? [{ label: 'Video (images + music)', height: 'slideshow' }, ...imageFormats]
    : imageFormats;
  return {
    title,
    uploader: String(author),
    duration: musicDuration,
    thumbnail: cover,
    formats,
    images: imageFormats,
    musicUrl,
    musicDuration,
    mediaKind: 'image'
  };
}
function decodeEntities(s) {
  return String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}
function parseIsoDuration(s) {
  const m = String(s || '').match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?/);
  if (!m || (!m[1] && !m[2] && !m[3])) return 0;
  return (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + parseFloat(m[3] || 0);
}
async function getLinkedInInfo(pageUrl, isEmbedRetry) {
  const raw = await fetchText(pageUrl, 'https://www.linkedin.com/');
  // Media URLs also appear JSON-escaped (https:\/\/dms.licdn.com\/...)
  // and unicode-escaped; normalise before regexing or the parser
  // misses them and reports a public post as private.
  const html = decodeEntities(raw).replace(/\\\//g, '/').replace(/\\u0026/g, '&');
  // Login wall: LinkedIn redirects non-public posts (connections-only
  // visibility, some reshares) to signup/cold-join or authwall. That
  // page has no media. Try the embed view once, then say so plainly
  // instead of the generic "private or wrong link" message.
  if (/signup\/cold-join|authwall|Sign Up \| LinkedIn/.test(html.slice(0, 200000)) && !/dms\.licdn\.com\/playlist/.test(html)) {
    const urn = pageUrl.match(/urn:li:(share|activity|ugcPost):(\d+)/) || pageUrl.match(/-(share|activity|ugcPost)-(\d+)-/);
    if (!isEmbedRetry && urn) {
      try { return await getLinkedInInfo(`https://www.linkedin.com/embed/feed/update/urn:li:${urn[1]}:${urn[2]}`, true); } catch {}
    }
    throw new Error('LI_LOGIN_WALL');
  }
  // Title: og:title is the post text (or "Doc title | Author" for
  // documents). The page's JSON "name" fields are other people's
  // names (commenters), so never use those for the title.
  let title = 'LinkedIn post';
  const og = raw.match(/<meta property="og:title" content="([^"]+)"/);
  if (og) {
    let t = decodeEntities(og[1]).replace(/\s*\|\s*LinkedIn\s*$/i, '').replace(/\s+/g, ' ').trim();
    if (t.length > 100) t = t.slice(0, 100).replace(/\s+\S*$/, '').trim(); // cut at a word boundary
    title = t || title;
  }
  // Duration: JSON-LD "duration":"PT1M33S" on video posts.
  let duration = 0;
  const dm = html.match(/"duration"\s*:\s*"(PT[^"]+)"/);
  if (dm) duration = parseIsoDuration(dm[1]);
  // Thumbnail: video cover first, else first post image.
  let thumbnail = '';
  const tc = html.match(/https:\/\/media\.licdn\.com\/dms\/image\/v2\/[^\s"<>]*videocover-high[^\s"<>]*/);
  if (tc) thumbnail = tc[0];
  // Videos: direct dms.licdn.com mp4 files, one per quality.
  const videos = [];
  const vseen = new Set();
  for (const v of html.match(/https:\/\/dms\.licdn\.com\/playlist\/vid\/v2\/[^\s"<>]+/g) || []) {
    const q = v.match(/\/mp4-(\d+)p-/);
    if (!q) continue;
    const height = parseInt(q[1], 10);
    if (vseen.has(height)) continue; vseen.add(height);
    videos.push({ label: `${height}p`, height, fileUrl: v });
  }
  // og:video / twitter:player:stream / JSON-LD contentUrl fallback
  if (!videos.length) {
    const ogv = html.match(/<meta property="og:video(?::url)?" content="([^"]+)"/) || html.match(/<meta name="twitter:player:stream" content="([^"]+)"/) || html.match(/"contentUrl"\s*:\s*"(https:[^"]+)"/);
    if (ogv && /licdn\.com/.test(ogv[1])) videos.push({ label: 'Video', height: 720, fileUrl: ogv[1] });
  }
  videos.sort((a, b) => b.height - a.height);
  // Images: media.licdn.com dms/image files, one per asset, largest
  // size variant. Profile photos, backgrounds and video covers are
  // not post images. URL shape: /dms/image/v2/<assetId>/<size-seg>/...
  const byId = new Map();
  for (const im of html.match(/https:\/\/media\.licdn\.com\/dms\/image\/v2\/[^\s"<>]+/g) || []) {
    if (/profile-displayphoto|profile-displaybackgroundimage|videocover|thumbnail-with-play-button/.test(im)) continue;
    const parts = im.split('/');
    const id = parts[6] || '';
    const seg = parts[7] || '';
    const w = (seg.match(/_(\d+)(?:_\d+)?$/) || [])[1];
    const width = w ? parseInt(w, 10) : 0;
    const cur = byId.get(id);
    if (!cur || width > cur.width) byId.set(id, { url: im, width });
  }
  const images = [...byId.values()].map((x, i) => ({ label: `Image ${i + 1}`, height: `image${i + 1}`, fileUrl: x.url }));
  // Document: the manifest's transcribedDocumentUrl is the real PDF.
  let doc = null;
  const dman = html.match(/https:\/\/media\.licdn\.com\/dms\/document\/pl\/v2\/[^\s"<>]*feedshare-document-master-manifest[^\s"<>]*/);
  if (dman) {
    try {
      const manifest = JSON.parse(await fetchText(dman[0], 'https://www.linkedin.com/'));
      if (manifest.transcribedDocumentUrl) doc = { label: 'Document (PDF)', height: 'doc', fileUrl: manifest.transcribedDocumentUrl };
    } catch {}
  }
  if (!thumbnail && images.length) thumbnail = images[0].fileUrl;
  if (!thumbnail) {
    const ogi = raw.match(/<meta property="og:image" content="([^"]+)"/);
    if (ogi) thumbnail = decodeEntities(ogi[1]);
  }
  const formats = [...videos, ...images, ...(doc ? [doc] : [])];
  if (!formats.length) throw new Error('No downloadable media found in this LinkedIn post.');
  const mediaKind = videos.length ? 'video' : (images.length ? 'image' : 'document');
  return { title, duration, thumbnail, formats, mediaKind };
}
function downloadToFile(url, dest, onProgress, referer = 'https://www.linkedin.com/') {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(url); } catch { return reject(new Error('Bad download URL')); }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36', ...(referer ? { Referer: referer } : {}) } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(downloadToFile(new URL(res.headers.location, u).toString(), dest, onProgress, referer));
      }
      if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
      const total = parseInt(res.headers['content-length'] || '0', 10) || 0;
      let got = 0;
      const ws = fs.createWriteStream(dest);
      res.on('data', d => { got += d.length; if (onProgress) onProgress(got, total); });
      res.pipe(ws);
      ws.on('finish', () => resolve({ size: got, type: res.headers['content-type'] || '' }));
      ws.on('error', reject);
      res.on('error', reject);
    });
    req.on('error', reject); req.setTimeout(120000, () => req.destroy(new Error('Timed out')));
  });
}
async function runTikTokPhotoJob(job, jobDir) {
  try {
    const info = await getTikTokPhotoInfo(job.url);
    if (!info || !info.formats.length) throw new Error('No TikTok photo images were returned.');
    const q = String(job.quality || 'image0');
    const fmt = q === 'best' ? info.images[0] : info.images.find(f => String(f.height) === q);
    if (!fmt) throw new Error('That photo is no longer available.');
    job.title = info.title;
    try { fs.writeFileSync(path.join(jobDir, 'meta.json'), JSON.stringify({ url: job.url, quality: job.quality, duration: 0, createdAt: job.createdAt || Date.now() })); } catch {}
    const base = safeName(info.title);
    const outFile = path.join(jobDir, `${base}-${fmt.height}.jpg`);
    const { type } = await downloadToFile(fmt.fileUrl, outFile, (got, total) => {
      job.progress = total ? Math.min(99, Math.round(got / total * 100)) : 50;
    }, 'https://www.tiktok.com/');
    if (type) {
      const realExt = type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : (type.includes('jpeg') || type.includes('jpg')) ? 'jpg' : null;
      if (realExt && realExt !== 'jpg') { try { fs.renameSync(outFile, outFile.replace(/\.jpg$/, '.' + realExt)); } catch {} }
    }
    finishJob(job, jobDir, null);
  } catch {
    job.status = 'error';
    job.error = 'This TikTok photo post could not be downloaded. Please try the link again.';
    pumpQueue();
  }
}
async function runTikTokPhotoZipJob(job, jobDir) {
  const tempFiles = [];
  try {
    const info = await getTikTokPhotoInfo(job.url);
    if (!info || !info.formats.length) throw new Error('No TikTok photo images were returned.');
    job.title = info.title;
    try { fs.writeFileSync(path.join(jobDir, 'meta.json'), JSON.stringify({ url: job.url, quality: job.quality, duration: 0, createdAt: job.createdAt || Date.now() })); } catch {}
    const base = safeName(info.title);
    for (let i = 0; i < info.images.length; i++) {
      const fmt = info.images[i];
      const outFile = path.join(jobDir, `image-${String(i + 1).padStart(2, '0')}.jpg`);
      const { type } = await downloadToFile(fmt.fileUrl, outFile, (got, total) => {
        const part = total ? got / total : 0.5;
        job.progress = Math.min(85, Math.max(1, Math.round(((i + part) / info.images.length) * 85)));
      }, 'https://www.tiktok.com/');
      let file = outFile;
      if (type) {
        const realExt = type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : (type.includes('jpeg') || type.includes('jpg')) ? 'jpg' : null;
        if (realExt && realExt !== 'jpg') { const renamed = outFile.replace(/\.jpg$/, '.' + realExt); try { fs.renameSync(outFile, renamed); file = renamed; } catch {} }
      }
      tempFiles.push(file);
    }
    const zipFile = path.join(jobDir, safeName(base, 'zip'));
    const zipCmd = fs.existsSync('/usr/bin/zip') ? '/usr/bin/zip' : 'zip';
    await new Promise((resolve, reject) => {
      const p = spawn(zipCmd, ['-j', '-q', zipFile, ...tempFiles], { cwd: jobDir, stdio: ['ignore', 'pipe', 'pipe'], env: CHILD_ENV });
      job.proc = p;
      let err = '';
      p.stderr.on('data', d => { err += d; });
      p.on('error', reject);
      p.on('close', code => code === 0 ? resolve() : reject(new Error(err || `zip exited with code ${code}`)));
    });
    job.proc = null;
    job.progress = 99;
    for (const file of tempFiles) { try { fs.unlinkSync(file); } catch {} }
    finishJob(job, jobDir, null);
  } catch {
    job.proc = null;
    for (const file of tempFiles) { try { fs.unlinkSync(file); } catch {} }
    job.status = 'error';
    job.error = 'The TikTok photo images could not be bundled. Please try again.';
    pumpQueue();
  }
}
// TikTok photo post music: the MP3 on its own.
async function runTikTokPhotoAudioJob(job, jobDir) {
  try {
    const info = await getTikTokPhotoInfo(job.url);
    if (!info || !info.musicUrl) throw new Error('No music was returned for this photo post.');
    job.title = info.title;
    job.duration = info.musicDuration || 0;
    try { fs.writeFileSync(path.join(jobDir, 'meta.json'), JSON.stringify({ url: job.url, quality: job.quality, duration: job.duration, createdAt: job.createdAt || Date.now() })); } catch {}
    const outFile = path.join(jobDir, safeName(info.title, 'mp3'));
    await downloadToFile(info.musicUrl, outFile, (got, total) => {
      job.progress = total ? Math.min(99, Math.round(got / total * 100)) : 50;
    }, 'https://www.tiktok.com/');
    finishJob(job, jobDir, null);
  } catch {
    job.status = 'error';
    job.error = 'The music for this TikTok photo post could not be downloaded. Please try the link again.';
    pumpQueue();
  }
}
// TikTok photo post as a video: every image shown for an equal share
// of the music, scaled and padded to 1080x1920, with the music as the
// audio track. This is the full post the way TikTok plays it.
async function runTikTokSlideshowJob(job, jobDir) {
  const tempFiles = [];
  try {
    if (!FFMPEG) throw new Error('ffmpeg is not available on this server.');
    const info = await getTikTokPhotoInfo(job.url);
    if (!info || !info.images.length || !info.musicUrl) throw new Error('No images or music were returned for this photo post.');
    job.title = info.title;
    job.duration = info.musicDuration || 0;
    try { fs.writeFileSync(path.join(jobDir, 'meta.json'), JSON.stringify({ url: job.url, quality: job.quality, duration: job.duration, createdAt: job.createdAt || Date.now() })); } catch {}
    const total = info.images.length + 1;
    let done = 0;
    const imageFiles = [];
    for (let i = 0; i < info.images.length; i++) {
      const outFile = path.join(jobDir, `slide-${String(i + 1).padStart(2, '0')}.jpg`);
      await downloadToFile(info.images[i].fileUrl, outFile, null, 'https://www.tiktok.com/');
      imageFiles.push(outFile); tempFiles.push(outFile);
      done++; job.progress = Math.round(done / total * 60);
    }
    const musicFile = path.join(jobDir, 'music.mp3');
    await downloadToFile(info.musicUrl, musicFile, null, 'https://www.tiktok.com/');
    tempFiles.push(musicFile);
    done++; job.progress = Math.round(done / total * 60);
    // Real music length from the file itself; music_info.duration can
    // be missing, and the per-image time depends on it.
    let musicSecs = info.musicDuration || 0;
    if (FFPROBE) {
      const probe = spawnSync(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', musicFile], { encoding: 'utf8', timeout: 15000 });
      const secs = parseFloat(String(probe.stdout || '').trim());
      if (secs > 0) musicSecs = secs;
    }
    if (!musicSecs) musicSecs = imageFiles.length * 3;
    job.duration = musicSecs;
    const perImage = Math.max(0.5, musicSecs / imageFiles.length);
    const listFile = path.join(jobDir, 'slides.txt');
    tempFiles.push(listFile);
    const list = imageFiles.map(f => `file '${f.replace(/'/g, "'\\''")}'\nduration ${perImage.toFixed(3)}`).join('\n')
      + `\nfile '${imageFiles[imageFiles.length - 1].replace(/'/g, "'\\''")}'\n`;
    fs.writeFileSync(listFile, list);
    const outFile = path.join(jobDir, safeName(info.title, 'mp4'));
    const args = ['-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'concat', '-safe', '0', '-i', listFile,
      '-i', musicFile,
      '-vf', 'scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
      '-c:a', 'aac', '-b:a', '128k',
      '-t', musicSecs.toFixed(3), '-shortest', '-movflags', '+faststart', outFile];
    await new Promise((resolve, reject) => {
      const p = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'], env: CHILD_ENV });
      job.proc = p;
      let err = '';
      p.stderr.on('data', d => { err += d; });
      p.on('error', reject);
      p.on('close', code => code === 0 ? resolve() : reject(new Error(err || `ffmpeg exited with code ${code}`)));
    });
    job.proc = null;
    job.progress = 99;
    for (const file of tempFiles) { try { fs.unlinkSync(file); } catch {} }
    finishJob(job, jobDir, null);
  } catch {
    job.proc = null;
    for (const file of tempFiles) { try { fs.unlinkSync(file); } catch {} }
    job.status = 'error';
    job.error = 'The video for this TikTok photo post could not be made. Please try the link again.';
    pumpQueue();
  }
}
async function runLinkedInJob(job, jobDir) {
  try {
    let pageUrl = linkedinPostUrl(job.url);
    if (pageUrl && pageUrl.startsWith('SHORT:')) { pageUrl = linkedinPostUrl(await resolveRedirects(pageUrl.slice(6))); if (pageUrl && pageUrl.startsWith('SHORT:')) pageUrl = null; }
    if (!pageUrl) throw new Error('Not a LinkedIn post link.');
    const info = await getLinkedInInfo(pageUrl);
    const q = job.quality || 'best';
    let fmt;
    if (q === 'audio') fmt = info.formats.find(f => typeof f.height === 'number');
    else if (q === 'best') fmt = info.formats.find(f => typeof f.height === 'number') || info.formats[0];
    else fmt = info.formats.find(f => String(f.height) === String(q));
    if (!fmt) throw new Error('That quality is no longer available for this post.');
    job.duration = info.duration || 0;
    job.title = info.title;
    try { fs.writeFileSync(path.join(jobDir, 'meta.json'), JSON.stringify({ url: job.url, quality: job.quality, duration: job.duration, createdAt: job.createdAt || Date.now() })); } catch {}
    const base = safeName(info.title);
    if (q === 'audio') {
      // Download the best video, then extract MP3 (same as Bilibili).
      const mp4File = path.join(jobDir, `${base}.mp4`);
      await downloadToFile(fmt.fileUrl, mp4File, (got, total) => { if (total) job.progress = Math.min(90, Math.round(got / total * 90)); });
      const mp3File = path.join(jobDir, `${base}.mp3`);
      const c = spawn(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-i', mp4File, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', mp3File], { stdio: ['ignore', 'pipe', 'pipe'], env: CHILD_ENV });
      job.proc = c;
      let cerr = '';
      c.stderr.on('data', d => { cerr += d; });
      c.on('error', e => { job.status = 'error'; job.error = `ffmpeg not found. (${e.message})`; pumpQueue(); });
      c.on('close', ccode => {
        job.proc = null;
        if (job.status === 'cancelled') return;
        if (ccode !== 0) { finishJob(job, jobDir, cerr || `ffmpeg exited with code ${ccode}`); return; }
        try { fs.rmSync(mp4File, { force: true }); } catch {}
        finishJob(job, jobDir, null);
      });
      return;
    }
    const isImage = String(fmt.height).startsWith('image');
    const isDoc = fmt.height === 'doc';
    const outFile = path.join(jobDir, isImage ? `${base}-${fmt.height}.jpg` : `${base}.${isDoc ? 'pdf' : 'mp4'}`);
    const { type } = await downloadToFile(fmt.fileUrl, outFile, (got, total) => { if (total) job.progress = Math.min(99, Math.round(got / total * 100)); else job.progress = 50; });
    // The image CDN always serves JPEG; if it ever says otherwise,
    // rename to the right extension so the file opens correctly.
    if (isImage && type) {
      const realExt = type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : (type.includes('jpeg') || type.includes('jpg')) ? 'jpg' : null;
      if (realExt && realExt !== 'jpg') { try { fs.renameSync(outFile, outFile.replace(/\.jpg$/, '.' + realExt)); } catch {} }
    }
    finishJob(job, jobDir, null);
  } catch (e) {
    job.status = 'error';
    job.error = (e && e.message === 'LI_LOGIN_WALL')
      ? 'LinkedIn is showing a login wall for this post, so it is not public. Only public LinkedIn posts can be downloaded without login.'
      : 'This LinkedIn post could not be downloaded. The link may be wrong, or the post is private.';
    pumpQueue();
  }
}
function isDirectMedia(url) {
  try { const p = new URL(url).pathname.toLowerCase(); return /\.(mp4|webm|mov|mkv|m3u8|mp3|m4a|wav|avi)$/.test(p); } catch { return false; }
}
// Pick the file a job should serve: a real video file first (largest),
// never an audio-only part left behind when a merge did not run. A direct
// audio link (e.g. a pasted .mp3) is fine when its extension matches the URL.
// NEVER pick an unmerged yt-dlp part: when yt-dlp downloads video+audio
// separately it writes "<title>.f<format-id>.mp4" parts and merges them
// into "<title>.mp4". A deploy restart can kill yt-dlp between the
// downloads and the merge, leaving a complete VIDEO-ONLY part on disk
// (2026-11-12: an X video job was marked "ready" from its .fhls-807.mp4
// part while the audio was still a .part file, so the user got a silent
// video). recoverJobs() must resume such a job, not serve the part — so
// part files are invisible here, and only the merged "<title>.mp4" (no
// ".f<id>" segment) counts as finished. The ".f<id>" shape is kept
// tight (digits / hls-… / http-… / sbN) so a title that merely ends in
// ".f…" is not mistaken for a part.
const PART_FILE = /\.f(?:\d+|hls-[\w-]+|http-[\w-]+|sb\d+)\.(mp4|webm|mkv|mov)$/i;
function pickJobFile(job, jobDir) {
  const files = fs.readdirSync(jobDir).filter(f => fs.statSync(path.join(jobDir, f)).isFile() && f !== 'meta.json' && !f.endsWith('.info.json') && !f.endsWith('.part') && !f.endsWith('.ytdl') && !f.endsWith('.temp') && !PART_FILE.test(f));
  if (!files.length) return null;
  const videoExts = ['.mp4', '.webm', '.mkv', '.mov'];
  let pool = files.filter(f => videoExts.includes(path.extname(f).toLowerCase()));
  if (!pool.length) {
    let urlExt = ''; try { urlExt = path.extname(new URL(job.url).pathname).toLowerCase(); } catch {}
    if (urlExt) pool = files.filter(f => path.extname(f).toLowerCase() === urlExt);
  }
  if (!pool.length && job.quality === 'audio') pool = files;
  // LinkedIn image/document jobs: the finished file is a .jpg/.png/
  // .webp image or a .pdf, never a video — so the video pool above is
  // empty by design. (Only these qualities take this branch, so a
  // video job that produced no video still errors instead of serving
  // a stray thumbnail as "ready".)
  if (!pool.length && job.quality === 'images') pool = files.filter(f => path.extname(f).toLowerCase() === '.zip');
  if (!pool.length && (job.quality === 'doc' || /^image\d+$/.test(String(job.quality || '')))) pool = files.filter(f => ['.jpg', '.jpeg', '.png', '.webp', '.pdf'].includes(path.extname(f).toLowerCase()));
  if (!pool.length) return null;
  pool.sort((a, b) => fs.statSync(path.join(jobDir, b)).size - fs.statSync(path.join(jobDir, a)).size);
  return path.join(jobDir, pool[0]);
}
// Audio loudness boost (2026-11-14, Thomas approved): TikTok and other
// platforms serve video audio at ~64 kbps, and the app plays it louder
// than a downloaded file sounds in a browser or gallery. After a
// download finishes, boost the audio (volume 1.8x with a limiter so
// peaks never clip) and re-encode it to AAC 128k; the video stream is
// copied untouched. Measured on a real TikTok (92s): ~2.4s, mean volume
// -15.6 to -10.2 dB, peaks capped at 0 dB. loudnorm was tested first
// and does NOT help (it made the test video quieter, -15.6 to -16.9 dB,
// and took 6s), so it is not used. This step never fails a job: if
// ffmpeg is missing, the file has no audio stream, or the boost fails
// for any reason, the original file is kept as-is.
function boostAudio(file) {
  if (!HAS_FFMPEG) return;
  const ext = path.extname(file).toLowerCase();
  if (!['.mp4', '.webm', '.mkv', '.mov'].includes(ext)) return;
  try {
    if (FFPROBE) {
      const probe = spawnSync(FFPROBE, ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', file], { encoding: 'utf8', timeout: 15000 });
      if (!probe.stdout || !probe.stdout.includes('audio')) return;
    }
    const tmp = file + '.boost' + ext;
    const r = spawnSync(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-i', file, '-map', '0:v', '-map', '0:a', '-c:v', 'copy', '-af', 'volume=1.8,alimiter=limit=0.95', '-c:a', 'aac', '-b:a', '128k', tmp], { encoding: 'utf8', timeout: 180000 });
    if (r.status === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 0) {
      fs.renameSync(tmp, file);
    } else {
      try { fs.unlinkSync(tmp); } catch {}
    }
  } catch { /* keep the original file */ }
}
function finishJob(job, jobDir, errText) {
  if (job.status === 'error') return;
  if (errText) { job.status = 'error'; job.error = friendlyError(errText, job.url); pumpQueue(); return; }
  try {
    // Finished media only: ignore resume state (.part/.ytdl) and meta.json.
    const file = pickJobFile(job, jobDir);
    if (!file) {
      const anyFile = fs.readdirSync(jobDir).some(f => f !== 'meta.json' && !f.endsWith('.info.json') && !f.endsWith('.part') && !f.endsWith('.ytdl') && !f.endsWith('.temp'));
      job.status = 'error';
      job.error = anyFile ? 'The video could not be prepared (merging failed). Please try again.' : 'The download finished but no file was created.';
      pumpQueue(); return;
    }
    // A truncated file must never be served as "ready": ffmpeg can exit
    // 0 with only the first minute of an HLS stream, and a server
    // restart can recover a half-written file the same way. When the
    // expected duration is known, verify the real one; if it is much
    // shorter, drop the partial file and report an error so a retry
    // fetches it fresh.
    if (job.duration > 0) {
      const got = probeDuration(file);
      if (got !== null && got < job.duration * 0.85) {
        try { fs.unlinkSync(file); } catch {}
        job.status = 'error';
        job.error = `The download stopped early (only ${Math.round(got)}s of ${Math.round(job.duration)}s). Please try again.`;
        pumpQueue(); return;
      }
    }
    // Louder audio for the user (TikTok etc. serve ~64 kbps audio that
    // sounds quieter than in the app): boosts the audio in place and
    // never fails the job — boostAudio keeps the original on failure.
    boostAudio(file);
    job.size = fs.statSync(file).size;
    if (job.size > MAX_BYTES) { job.status = 'error'; job.error = 'File is too large to send (over 2 GB).'; pumpQueue(); return; }
    // The saved file is named after the platform title, not the
    // on-disk name (yt-dlp writes "download.<ext>"). Title sources,
    // in order: the runner that fetched it (Beeg / Bilibili /
    // LinkedIn / direct media store it on the job), yt-dlp's
    // info.json, then the on-disk filename as a last resort. A title
    // that already ends in the file's extension ("clip.mp4") is
    // trimmed so the name is not "clip.mp4.mp4". safeName trims from
    // the end, byte-aware, so the start of the title is always kept.
    const ext = path.extname(file).slice(1) || 'mp4';
    let title = job.title || ytDlpTitle(jobDir) || path.basename(file, path.extname(file));
    if (title.toLowerCase().endsWith('.' + ext.toLowerCase())) title = title.slice(0, -(ext.length + 1));
    const newName = safeName(title, ext);
    const newPath = path.join(jobDir, newName);
    job.file = file;
    if (newPath !== file) {
      try { fs.renameSync(file, newPath); job.file = newPath; } catch { /* serve the original file */ }
    }
    job.name = path.basename(job.file);
    job.status = 'ready'; job.progress = 100;
    try { fs.writeFileSync(path.join(jobDir, 'meta.json'), JSON.stringify({ url: job.url, quality: job.quality, createdAt: job.createdAt, duration: job.duration || 0, ready: true, file: job.file, name: job.name, size: job.size })); } catch {}
  } catch (e) { job.status = 'error'; job.error = e.message; }
  pumpQueue();
}

// ---- background jobs ----
const jobs = new Map(); // id -> {id, url, quality, status, progress, error, file, size, name, createdAt}
// Download queue: at most MAX_CONCURRENT downloads run at once, the
// rest wait in line with status 'queued' (oldest first). This keeps
// the site up when many users download at once: a burst of 50 users
// means 5 downloading and 45 waiting, not 50 yt-dlp processes at
// once on shared hosting. The queue lives inside this process: every
// download finishing frees a slot and pumps the queue, and
// recoverJobs() re-queues anything left over after a restart, so no
// cron job is needed to run it.
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT_DOWNLOADS || 5);
function activeDownloads() { let n = 0; for (const j of jobs.values()) if (j.status === 'downloading') n++; return n; }
function queuePositionOf(job) {
  const q = [...jobs.values()].filter(j => j.status === 'queued').sort((a, b) => a.createdAt - b.createdAt);
  return q.findIndex(j => j.id === job.id) + 1;
}
function pumpQueue() {
  while (activeDownloads() < MAX_CONCURRENT) {
    const next = [...jobs.values()].filter(j => j.status === 'queued').sort((a, b) => a.createdAt - b.createdAt)[0];
    if (!next) return;
    next.status = 'downloading';
    dispatchJob(next, path.join(jobsDir, next.id));
  }
}
// One job id per link+quality, so a retry resumes the same .part files.
function jobIdFor(url, quality) { return crypto.createHash('sha256').update(url + '|' + quality).digest('hex').slice(0, 16); }
function parseProgress(job, text) {
  const m = text.match(/\[download\]\s+(\d+(?:\.\d+)?)%/g);
  if (m) { const last = m[m.length - 1].match(/(\d+(?:\.\d+)?)%/); if (last) job.progress = Math.round(parseFloat(last[1])); }
}
function runYtDlpJob(job, jobDir) {
  // Output template: a FIXED name, never the title. The title used to
  // be the filename (truncated to 40 chars in the template), which cut
  // every long title down to a stub and collapsed emoji/non-Latin
  // titles to "video.mp4" — and a raw title can still exceed the
  // 255-byte filesystem limit ("File name too long", 2026-11-13: a
  // Facebook reel with a ~400-char hashtag/emoji title failed every
  // download). yt-dlp's .40s / --trim-filenames count characters, not
  // bytes, so they can never be byte-safe for emoji titles. Instead
  // yt-dlp writes download.<ext> and --write-info-json records the
  // title yt-dlp resolved; finishJob then renames the file to the
  // byte-safe platform title (safeName, trimmed from the end) and
  // serves that exact name. Resume still works: the name is
  // deterministic per job.
  const outTpl = path.join(jobDir, 'download.%(ext)s');
  // A site sometimes briefly refuses this server's IP (TikTok answered
  // HTTP 403 on 2026-11-12 18:25 PKT for vt.tiktok.com/ZSpHogRWk, then
  // the identical download worked 3 minutes later; yt-dlp also warns
  // that no impersonation target is available, so TikTok can 403 on
  // TLS fingerprint). Failing the job at once makes the user tap
  // "Download again" for a block that lifts on its own, so transient
  // failures are retried in the background instead.
  const isTransientError = s => {
    const t = (s || '').toLowerCase();
    return t.includes('403') || t.includes('forbidden') || t.includes('412') || t.includes('precondition failed') || t.includes('429') || t.includes('too many requests') || t.includes('timed out') || t.includes('timeout') || t.includes('connection reset') || t.includes('connection refused') || t.includes('temporary failure') || t.includes('http error 500') || t.includes('http error 502') || t.includes('http error 503') || t.includes('http error 504') || t.includes('bad gateway') || t.includes('service unavailable');
  };
  const JOB_MAX_ATTEMPTS = 3; // first try + 2 retries
  const JOB_RETRY_DELAYS = [30000, 60000]; // wait 30s, then 60s
  job.attempts = (job.attempts || 0) + 1;
  // --referer: the video page itself. Some CDNs refuse fragment
  // requests without a Referer (RedTube's rdtcdn answers 410 Gone,
  // so yt-dlp retries every fragment 10x and the job sits at 0%
  // forever — proven 2026-11-12 on redtube.com/189933211). Sending
  // the page URL as Referer is standard and harmless for other sites.
  const p = spawn(YTDLP, [...BASE_ARGS, ...siteArgs(job.url), '--referer', job.url, '--write-info-json', ...downloadArgs(job.url, job.quality, outTpl)], { stdio: ['ignore', 'pipe', 'pipe'], env: CHILD_ENV });
  job.proc = p;
  let err = '';
  p.stdout.on('data', d => parseProgress(job, d.toString()));
  p.stderr.on('data', d => { err += d; parseProgress(job, err); });
  p.on('error', e => { job.status = 'error'; job.error = `yt-dlp not found at ${YTDLP}. (${e.message})`; pumpQueue(); });
  p.on('close', code => {
    job.proc = null;
    if (job.status === 'error' || job.status === 'cancelled') return;
    if (code !== 0) {
      const msg = err || `yt-dlp exited with code ${code}`;
      if (isFacebookUrl(job.url) && !job.fbFallbackTried) {
        job.fbFallbackTried = true;
        runFacebookFallbackJob(job, jobDir);
        return;
      }
      if (isTransientError(msg) && (job.attempts || 1) < JOB_MAX_ATTEMPTS) {
        const delay = JOB_RETRY_DELAYS[(job.attempts || 1) - 1] || 60000;
        console.log(`[job ${job.id}] transient failure (attempt ${job.attempts}), retrying in ${delay / 1000}s`);
        setTimeout(() => { if (job.status !== 'cancelled') runYtDlpJob(job, jobDir); }, delay);
        return;
      }
      job.status = 'error'; job.error = friendlyError(msg, job.url); pumpQueue(); return;
    }
    finishJob(job, jobDir, null);
  });
}
function runFacebookFallbackJob(job, jobDir) {
  getFacebookInfo(job.url).then(async info => {
    if (job.status === 'cancelled') return;
    const q = String(job.quality || 'best');
    const wantedH = parseInt(q, 10);
    const chosen = (!Number.isNaN(wantedH) && info.formats.find(f => f.height <= wantedH)) || info.formats[0];
    if (!chosen || !chosen.fileUrl) { finishJob(job, jobDir, 'No downloadable Facebook video found.'); return; }
    job.title = info.title;
    job.duration = info.duration || 0;
    try { fs.writeFileSync(path.join(jobDir, 'meta.json'), JSON.stringify({ url: job.url, quality: job.quality, duration: job.duration, createdAt: job.createdAt || Date.now() })); } catch {}
    if (q === 'audio' && FFMPEG) {
      const outFile = path.join(jobDir, safeName(info.title, 'mp3'));
      const p = spawn(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'info', '-user_agent', 'Mozilla/5.0', '-i', chosen.fileUrl, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', outFile], { stdio: ['ignore', 'pipe', 'pipe'], env: CHILD_ENV });
      job.proc = p;
      let err = '';
      p.stderr.on('data', d => { err += d; const m = err.match(/time=(\d+):(\d+):(\d+)/g); if (m) job.progress = Math.min(95, (job.progress || 10) + 10); });
      p.on('error', e => finishJob(job, jobDir, e.message));
      p.on('close', code => { job.proc = null; if (job.status === 'cancelled') return; finishJob(job, jobDir, code === 0 ? null : (err || `ffmpeg exited with code ${code}`)); });
      return;
    }
    const outFile = path.join(jobDir, safeName(info.title, 'mp4'));
    try {
      const r = await fetch(chosen.fileUrl, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36', 'Referer': 'https://www.facebook.com/' }, signal: AbortSignal.timeout(180000) });
      if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
      const total = Number(r.headers.get('content-length') || 0);
      let got = 0;
      const ws = fs.createWriteStream(outFile);
      for await (const chunk of r.body) {
        if (job.status === 'cancelled') { ws.destroy(); return; }
        ws.write(chunk);
        got += chunk.length;
        if (total > 0) job.progress = Math.min(99, Math.round((got / total) * 100));
      }
      await new Promise((res, rej) => { ws.on('finish', res); ws.on('error', rej); ws.end(); });
      finishJob(job, jobDir, null);
    } catch (e) { finishJob(job, jobDir, e.message || 'Facebook download failed.'); }
  }).catch(e => {
    const msg = e && e.message === 'FB_LOGIN_WALL' ? 'This Facebook video is private or needs a login. It cannot be opened without an account.' : 'This Facebook video could not be downloaded. Make sure the post/reel is public and try again.';
    job.status = 'error'; job.error = msg; pumpQueue();
  });
}

// Start the actual download for a job (yt-dlp, or the native Beeg /
// Bilibili / direct-media paths). Called by startJob when a slot is
// free, and by pumpQueue() when a queued job reaches the front.
function dispatchJob(job, jobDir) {
  const url = job.url;
  // Photo qualities are only produced by TikTok's photo-post resolver.
  // Handle them natively instead of sending the `/photo/` URL to yt-dlp.
  // A short TikTok link hides whether it is a photo post. For an MP3
  // request, resolve it first: photo posts take the music path, real
  // videos fall through to yt-dlp below.
  if (isTikTokUrl(url) && tiktokShortUrl(url) && job.quality === 'audio') {
    resolveRedirects(url).then(resolved => {
      if (tiktokPhotoUrl(resolved)) runTikTokPhotoAudioJob(job, jobDir);
      else runYtDlpJob(job, jobDir);
    }).catch(() => runYtDlpJob(job, jobDir));
    return;
  }
  if (isTikTokUrl(url) && (tiktokPhotoUrl(url) || job.quality === 'images' || job.quality === 'slideshow' || /^image\d+$/.test(String(job.quality || '')))) {
    if (job.quality === 'images') runTikTokPhotoZipJob(job, jobDir);
    else if (job.quality === 'slideshow') runTikTokSlideshowJob(job, jobDir);
    else if (job.quality === 'audio') runTikTokPhotoAudioJob(job, jobDir);
    else runTikTokPhotoJob(job, jobDir);
    return;
  }
  // Beeg: native ffmpeg download (yt-dlp cannot do it: broken extractor
  // + CDN 403s fragments without a Referer, which ffmpeg sends).
  const bid = beegId(url);
  if (bid && FFMPEG) {
    getBeegInfo(bid).then(info => {
      const variant = beegVariantFor(info, job.quality);
      job.title = info.title;
      const outFile = path.join(jobDir, safeName(info.title, 'mp4'));
      // Remember the expected duration on the job (and on disk) so
      // finishJob can reject a truncated file — including one recovered
      // after a server restart, where the close handler never runs.
      job.duration = info.duration || 0;
      try { fs.writeFileSync(path.join(jobDir, 'meta.json'), JSON.stringify({ url, quality: job.quality, duration: job.duration, createdAt: job.createdAt || Date.now() })); } catch {}
      const args = ['-y', '-hide_banner', '-loglevel', 'info', '-headers', 'Referer: https://beeg.com/', '-user_agent', 'Mozilla/5.0', '-i', variant.variantUrl, '-c', 'copy', outFile];
      const p = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'], env: CHILD_ENV });
      job.proc = p;
      let err = '';
      const dur = info.duration || 0;
      p.stderr.on('data', d => {
        err += d;
        const m = err.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g);
        if (m && dur) {
          const last = m[m.length - 1].match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
          const secs = (+last[1]) * 3600 + (+last[2]) * 60 + parseFloat(last[3]);
          job.progress = Math.min(99, Math.round(secs / dur * 100));
        } else if (m) job.progress = 50;
      });
      p.on('error', e => { job.status = 'error'; job.error = `ffmpeg not found. (${e.message})`; pumpQueue(); });
      p.on('close', code => {
        job.proc = null; if (job.status === 'cancelled') return;
        if (code !== 0) { finishJob(job, jobDir, err || `ffmpeg exited with code ${code}`); return; }
        // finishJob verifies the real duration against job.duration
        // (set above) and rejects a truncated file, so a retry fetches
        // it fresh instead of serving the partial file as "ready".
        finishJob(job, jobDir, null);
      });
    }).catch(e => { job.status = 'error'; job.error = 'This Beeg video could not be found. The link may be wrong, or the video was removed.'; pumpQueue(); });
    return;
  }
  // Bilibili: native API download (yt-dlp cannot: bilibili.com 412s
  // the webpage from this IP, so it finds no formats at all).
  const bili = bilibiliId(url);
  if (bili && FFMPEG) { runBilibiliJob(job, jobDir); return; }
  // LinkedIn: native direct download (yt-dlp has no LinkedIn
  // extractor, so every LinkedIn link fails there).
  if (isLinkedInHost(url)) { runLinkedInJob(job, jobDir); return; }
  // Direct media: ffmpeg trick, no login/API.
  if (isDirectMedia(url) && FFMPEG) {
    const ext = new URL(url).pathname.split('.').pop().toLowerCase().split('?')[0] || 'mp4';
    // The served name is the URL's filename (same title /api/info
    // reports); finishJob strips a trailing extension so the name
    // is not "clip.mp4.mp4".
    try { job.title = decodeURIComponent(new URL(url).pathname.split('/').pop().split('?')[0] || 'video'); } catch { job.title = 'video'; }
    const outFile = path.join(jobDir, `video.${ext === 'm3u8' ? 'mp4' : ext}`);
    const args = ['-y', '-user_agent', 'Mozilla/5.0', '-i', url, '-c', 'copy', outFile];
    const p = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'], env: CHILD_ENV });
    job.proc = p;
    let err = '';
    p.stderr.on('data', d => { err += d; const m = err.match(/time=(\d+):(\d+):(\d+)/g); if (m) job.progress = 50; });
    p.on('error', e => { job.status = 'error'; job.error = `ffmpeg not found. (${e.message})`; pumpQueue(); });
    p.on('close', code => { job.proc = null; if (job.status === 'cancelled') return; if (code !== 0) finishJob(job, jobDir, err || `ffmpeg exited with code ${code}`); else finishJob(job, jobDir, null); });
    return;
  }
  runYtDlpJob(job, jobDir);
}
function startJob(url, quality) {
  const id = jobIdFor(url, quality);
  const jobDir = path.join(jobsDir, id);
  fs.mkdirSync(jobDir, { recursive: true });
  // Keep the link on disk so a server restart can resume this job.
  try { fs.writeFileSync(path.join(jobDir, 'meta.json'), JSON.stringify({ url, quality, createdAt: Date.now() })); } catch {}
  const existing = jobs.get(id);
  if (existing && (existing.status === 'downloading' || existing.status === 'queued' || existing.status === 'ready')) return existing;
  const job = { id, url, quality, duration: 0, status: 'queued', progress: 0, error: null, file: null, size: 0, name: null, createdAt: Date.now() };
  jobs.set(id, job);
  pumpQueue();
  return job;
}
// Resume jobs that were downloading when the server restarted: the
// .part files are still on disk and yt-dlp --continue picks them up.
// Already-ready jobs are restored straight from meta.json without
// re-running ffmpeg/ffprobe (which used to block cold starts for 30-60s).
function recoverJobs() {
  const now = Date.now();
  try {
    for (const id of fs.readdirSync(jobsDir)) {
      const dir = path.join(jobsDir, id);
      let meta; try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); } catch { continue; }
      if (!meta || !meta.url || jobs.has(id)) continue;
      const age = now - (meta.createdAt || 0);
      if (age > (meta.ready ? 24 * 60 * 60 * 1000 : 60 * 60 * 1000)) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
        continue;
      }
      if (meta.ready && meta.file && fs.existsSync(meta.file)) {
        let size = meta.size || 0;
        if (!size) try { size = fs.statSync(meta.file).size; } catch {}
        jobs.set(id, { id, url: meta.url, quality: meta.quality || 'best', duration: meta.duration || 0, status: 'ready', progress: 100, error: null, file: meta.file, size, name: meta.name || path.basename(meta.file), createdAt: meta.createdAt || now });
        continue;
      }
      const existingFile = pickJobFile({ url: meta.url, quality: meta.quality || 'best' }, dir);
      if (existingFile) {
        let size = 0; try { size = fs.statSync(existingFile).size; } catch {}
        const name = path.basename(existingFile);
        jobs.set(id, { id, url: meta.url, quality: meta.quality || 'best', duration: meta.duration || 0, status: 'ready', progress: 100, error: null, file: existingFile, size, name, createdAt: meta.createdAt || now });
        try { fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ ...meta, ready: true, file: existingFile, name, size })); } catch {}
        continue;
      }
      const job = { id, url: meta.url, quality: meta.quality || 'best', duration: meta.duration || 0, status: 'queued', progress: 0, error: null, file: null, size: 0, name: null, createdAt: meta.createdAt || now };
      jobs.set(id, job);
    }
  } catch {}
  pumpQueue();
}
setImmediate(recoverJobs);
function cleanupJob(id) {
  const job = jobs.get(id); if (!job) return;
  jobs.delete(id);
  if (job.file) { try { fs.rmSync(path.dirname(job.file), { recursive: true, force: true }); } catch {} }
  pumpQueue();
}
// Clean up old jobs every hour. Ready files stay 24 hours so the
// browser queue ("Your downloads") still works on a later visit;
// downloading/error jobs expire after 1 hour.
setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs) {
    const ttl = job.status === 'ready' ? 24 * 60 * 60 * 1000 : 60 * 60 * 1000;
    if (now - job.createdAt > ttl) cleanupJob(id);
  }
}, 60 * 60 * 1000);

// ---- static file serving: gzip + cache headers ----
// Pages and assets used to be served completely uncompressed, and
// images/fonts carried no Cache-Control at all, so every visit (worst
// on mobile) re-downloaded everything at full size. Text assets are
// now gzipped when the browser accepts it, and images/fonts get a
// week of cache; versioned (?v=) JS/CSS keep their year-long
// immutable cache and unversioned code stays no-cache.
const GZIP_TYPES = new Set(['.html', '.css', '.js', '.svg', '.json', '.xml', '.txt']);
function serveFile(req, res, file, cacheControl, status = 200) {
  const ext = path.extname(file).toLowerCase();
  let size = 0;
  try { size = fs.statSync(file).size; } catch {}
  const headers = { 'Content-Type': mime[ext] || 'application/octet-stream', 'Cache-Control': cacheControl };
  const accept = String(req.headers['accept-encoding'] || '');
  const stream = fs.createReadStream(file);
  stream.on('error', () => { if (!res.destroyed) res.destroy(); });
  if (GZIP_TYPES.has(ext) && size > 1024 && /\bgzip\b/.test(accept)) {
    headers['Content-Encoding'] = 'gzip';
    headers['Vary'] = 'Accept-Encoding';
    res.writeHead(status, headers);
    stream.pipe(zlib.createGzip({ level: 6 })).pipe(res);
    return;
  }
  if (size) headers['Content-Length'] = size;
  res.writeHead(status, headers);
  stream.pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, `http://${req.headers.host}`);
    // www -> non-www (SEO: one canonical host; only vidsnap.online,
    // the downsub host keeps serving as-is).
    if (req.headers.host === 'www.vidsnap.online') {
      res.writeHead(301, { Location: 'https://vidsnap.online' + u.pathname + u.search }); res.end(); return;
    }
    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
      serveFile(req, res, path.join(publicDir, 'index.html'), 'no-cache, must-revalidate'); return;
    }
    if (req.method === 'GET' && (u.pathname === '/terms' || u.pathname === '/privacy')) {
      const f = path.join(publicDir, u.pathname.slice(1) + '.html');
      serveFile(req, res, f, 'no-cache, must-revalidate'); return;
    }
    if (req.method === 'GET' && !u.pathname.startsWith('/api/')) {
      // Static assets from public/ (exact template design: /build, /img, /font, /js, /subdown.js)
      const rel = u.pathname === '/' || u.pathname === '/index.html' ? 'index.html' : u.pathname.replace(/^\/+/, '');
      let f = path.resolve(publicDir, rel);
      if (!f.startsWith(publicDir) || !fs.existsSync(f)) {
        // Unknown page: a real branded 404 (SEO: no more soft-404 homepage).
        serveFile(req, res, path.join(publicDir, '404.html'), 'no-cache, must-revalidate', 404); return;
      }
      if (fs.statSync(f).isDirectory()) {
        // /youtube-video-downloader -> /youtube-video-downloader/ (canonical trailing slash)
        if (!u.pathname.endsWith('/')) { res.writeHead(301, { Location: u.pathname + '/' + u.search }); res.end(); return; }
        f = path.join(f, 'index.html');
        if (!fs.existsSync(f)) { serveFile(req, res, path.join(publicDir, '404.html'), 'no-cache, must-revalidate', 404); return; }
      }
      // Versioned assets (?v=) are immutable: the ?v= bump rule guarantees
      // a new URL on every change, so long caching is safe and fast.
      // Unversioned HTML/JS/CSS stay no-cache. Images and fonts are
      // stable template assets: a week of cache, so repeat visits and
      // mobile loads skip re-downloading them.
      let cacheControl = 'no-cache, must-revalidate';
      if (/\.(js|css)$/.test(f) && u.searchParams.has('v')) cacheControl = 'public, max-age=31536000, immutable';
      else if (/\.(png|jpe?g|webp|gif|svg|ico|woff2?|ttf)$/.test(f)) cacheControl = 'public, max-age=604800';
      serveFile(req, res, f, cacheControl); return;
    }
    if (req.method === 'POST' && u.pathname === '/') {
      // A native form submit (JS off) lands here. Redirect (303) to a
      // plain GET so a later refresh never shows Chrome's
      // "Confirm Form Resubmission" dialog.
      res.writeHead(303, { Location: '/' }); res.end(); return;
    }
    if (req.method === 'POST' && u.pathname === '/api/info') {
      const { url } = JSON.parse(await readBody(req) || '{}');
      if (!url || !validUrl(url)) return sendJson(res, 400, { error: 'Paste a valid http(s) video link.' });
      if (isDirectMedia(url)) {
        const name = decodeURIComponent(new URL(url).pathname.split('/').pop() || 'video');
        return sendJson(res, 200, { title: name, uploader: '', duration: 0, thumbnail: '', platform: 'Direct file', formats: [{ label: 'Original', height: 720 }], hasAudio: true, ffmpeg: HAS_FFMPEG });
      }
      // A TikTok share link may resolve to a photo post. Check the short
      // redirect before yt-dlp so the user sees the actual limitation,
      // rather than the generic unsupported-video error.
      if (tiktokPhotoUrl(url) || tiktokShortUrl(url)) {
        let ttResolved = url;
        try { if (tiktokShortUrl(url)) ttResolved = await resolveRedirects(url); } catch {}
        if (tiktokPhotoUrl(ttResolved)) {
          try {
            const info = await getTikTokPhotoInfo(url);
            if (!info || !info.formats.length) return sendJson(res, 400, { error: tiktokPhotoError() });
            return sendJson(res, 200, { title: info.title, uploader: info.uploader, duration: info.duration || 0, thumbnail: info.thumbnail, platform: 'TikTok', formats: info.formats.map(f => ({ label: f.label, height: f.height })), hasAudio: !!info.musicUrl, ffmpeg: HAS_FFMPEG, mediaKind: 'image', noAudio: !info.musicUrl });
          } catch { return sendJson(res, 502, { error: 'TikTok photo could not be opened right now. Please try the link again.' }); }
        }
      }
      // Beeg: native resolution (yt-dlp's Beeg extractor is broken).
      const bid = beegId(url);
      if (bid) {
        try {
          const info = await getBeegInfo(bid);
          return sendJson(res, 200, { title: info.title, uploader: '', duration: info.duration, thumbnail: info.thumbnail || '', platform: 'Beeg', formats: info.formats.map(f => ({ label: f.label, height: f.height })), hasAudio: true, ffmpeg: HAS_FFMPEG });
        } catch (e) { return sendJson(res, 500, { error: 'This Beeg video could not be found. The link may be wrong, or the video was removed.' }); }
      }
      // Bilibili: native resolution (yt-dlp finds no formats: the
      // video webpage 412s from this server's IP).
      const bili = bilibiliId(url);
      if (bili) {
        try {
          const info = await getBilibiliInfo(bili);
          if (info.duration && info.duration > MAX_DURATION) return sendJson(res, 400, { error: `Video is too long (${Math.round(info.duration / 60)} min). Limit is ${MAX_DURATION / 60} min.` });
          return sendJson(res, 200, { title: info.title, uploader: '', duration: info.duration, thumbnail: info.thumbnail || '', platform: 'Bilibili', formats: info.formats.map(f => ({ label: f.label, height: f.height })), hasAudio: true, ffmpeg: HAS_FFMPEG });
        } catch (e) { return sendJson(res, 500, { error: 'This Bilibili video could not be found. The link may be wrong, or the video was removed.' }); }
      }
      // LinkedIn: native resolution (yt-dlp has no LinkedIn extractor,
      // so every LinkedIn link failed with "unsupported URL"). lnkd.in
      // short links are resolved to the real post first.
      let liPage = linkedinPostUrl(url);
      if (liPage && liPage.startsWith('SHORT:')) {
        try { liPage = linkedinPostUrl(await resolveRedirects(liPage.slice(6))); if (liPage && liPage.startsWith('SHORT:')) liPage = null; } catch { liPage = null; }
      }
      if (isLinkedInHost(url) && !liPage) {
        // A LinkedIn / lnkd.in link that did not resolve to a post
        // (incomplete short link, private post, login wall) must get
        // this clear message, never yt-dlp's "unsupported URL".
        return sendJson(res, 400, { error: 'This LinkedIn link could not be opened. Copy the full post link again from LinkedIn, the short link may be incomplete, or the post is private.' });
      }
      if (liPage) {
        try {
          const info = await getLinkedInInfo(liPage);
          if (info.duration && info.duration > MAX_DURATION) return sendJson(res, 400, { error: `Video is too long (${Math.round(info.duration / 60)} min). Limit is ${MAX_DURATION / 60} min.` });
          return sendJson(res, 200, { title: info.title, uploader: '', duration: info.duration, thumbnail: info.thumbnail || '', platform: 'LinkedIn', formats: info.formats.map(f => ({ label: f.label, height: f.height })), hasAudio: info.mediaKind === 'video', ffmpeg: HAS_FFMPEG, mediaKind: info.mediaKind, noAudio: info.mediaKind !== 'video' });
        } catch (e) {
          if (e && e.message === 'LI_LOGIN_WALL') return sendJson(res, 400, { error: 'LinkedIn is showing a login wall for this post, so it is not public (connections-only or restricted visibility). Only public LinkedIn posts can be downloaded without login.' });
          return sendJson(res, 500, { error: 'This LinkedIn post could not be opened. It may be private, or the link may be wrong.' });
        }
      }
      let checkUrl = url;
      if (isFacebookUrl(url)) {
        checkUrl = cleanFacebookUrl(url);
        if (/fb\.watch|\/share\//i.test(checkUrl)) {
          try { checkUrl = cleanFacebookUrl(await resolveRedirects(checkUrl)); } catch {}
        }
      }
      let j = null;
      try {
        const out = await runYtDlp(['--no-playlist', '--dump-json', '--no-download', '--extractor-retries', '1', '--socket-timeout', '15', checkUrl], checkUrl, 50000);
        j = JSON.parse(out);
      } catch (ytErr) {
        if (isFacebookUrl(checkUrl)) {
          try {
            const fb = await getFacebookInfo(checkUrl);
            return sendJson(res, 200, { title: fb.title, uploader: '', duration: fb.duration, thumbnail: fb.thumbnail || '', platform: 'Facebook', formats: fb.formats.map(f => ({ label: f.label, height: f.height })), hasAudio: true, ffmpeg: HAS_FFMPEG });
          } catch (fbErr) {
            if (fbErr && fbErr.message === 'FB_LOGIN_WALL') return sendJson(res, 400, { error: 'This Facebook video is private or requires a login. Only public Facebook videos and reels can be downloaded.' });
            throw ytErr;
          }
        }
        throw ytErr;
      }
      if (j.duration && j.duration > MAX_DURATION) return sendJson(res, 400, { error: `Video is too long (${Math.round(j.duration / 60)} min). Limit is ${MAX_DURATION / 60} min.` });
      // Labels use the shorter side mapped to the nearest standard
      // resolution (a 1080x1300 portrait clip is "1080p", not "1300p").
      // The real height is kept for the download filter; labels dedupe.
      const STD = [2160, 1440, 1080, 720, 480, 360, 240];
      const nearestStd = v => STD.reduce((a, b) => Math.abs(b - v) < Math.abs(a - v) ? b : a);
      const formats = [];
      for (const f of (j.formats || [])) {
        if (!f.height || f.height < 144 || !f.ext || !['mp4', 'webm'].includes(f.ext) || f.vcodec === 'none') continue;
        const short = (f.width && f.height) ? Math.min(f.width, f.height) : f.height;
        const label = `${nearestStd(short)}p`;
        const prev = formats.find(x => x.label === label);
        if (prev) { if (f.height > prev.height) prev.height = f.height; continue; }
        formats.push({ label, height: f.height });
      }
      formats.sort((a, b) => b.height - a.height);
      // Audio-only media (SoundCloud, Mixcloud, podcasts): yt-dlp finds
      // only audio streams (vcodec none, no height), so the video list
      // above is empty. Offer an MP3 download instead of an empty list
      // (an empty list makes the frontend show a "Download" button that
      // can never work, because there is no video format to fetch).
      let audioOnly = false;
      if (!formats.length && (j.formats || []).some(f => f.vcodec === 'none' && f.acodec && f.acodec !== 'none')) {
        audioOnly = true;
        formats.push({ label: 'MP3 Audio', height: 'audio' });
      }
      sendJson(res, 200, { title: j.title, uploader: j.uploader || j.channel || '', duration: j.duration || 0, thumbnail: j.thumbnail || '', platform: detectPlatform(url), formats: formats.slice(0, 6), hasAudio: true, ffmpeg: HAS_FFMPEG, audioOnly });
      return;
    }
    // Job-based download (Hostinger-safe)
    if (req.method === 'POST' && u.pathname === '/api/jobs') {
      const { url, quality } = JSON.parse(await readBody(req) || '{}');
      if (!url || !validUrl(url)) return sendJson(res, 400, { error: 'Paste a valid http(s) video link.' });
      const job = startJob(url, quality || 'best');
      sendJson(res, 200, { jobId: job.id, status: job.status, queuePosition: job.status === 'queued' ? queuePositionOf(job) : 0 });
      return;
    }
    if (req.method === 'GET' && u.pathname.startsWith('/api/jobs/')) {
      const parts = u.pathname.split('/').filter(Boolean); // api, jobs, id, [file]
      const job = jobs.get(parts[2]);
      if (!job) return parts[3] ? sendJson(res, 404, { error: 'Job not found or expired. Start a new download.' }) : sendJson(res, 200, { jobId: parts[2], status: 'expired' });
      if (parts[3] === 'file') {
        if (job.status !== 'ready' || !job.file) return sendJson(res, 400, { error: job.status === 'error' ? (job.error || 'Download failed.') : 'File is not ready yet.' });
        const size = job.size;
        const inline = u.searchParams.get('inline') === '1';
        const ctype = !inline && job.quality === 'audio' && !HAS_FFMPEG ? 'application/octet-stream' : fileContentType(job.file);
        const disp = contentDisposition(job.name, inline);
        const cacheHdr = inline ? { 'Cache-Control': 'private, max-age=3600' } : {};
        const range = req.headers.range;
        if (range) {
          const m = range.match(/bytes=(\d+)-(\d*)/);
          const start = m ? parseInt(m[1], 10) : 0;
          // Cap open-ended inline Range responses to 4 MB chunks so LiteSpeed/Passenger
          // proxies do not stall long-lived media streams; browsers pipeline the next range.
          const STREAM_CHUNK = 4 * 1024 * 1024;
          const requestedEnd = m && m[2] ? parseInt(m[2], 10) : (inline ? start + STREAM_CHUNK - 1 : size - 1);
          const end = Math.min(requestedEnd, size - 1);
          if (start >= size || start > end || Number.isNaN(start) || Number.isNaN(end)) {
            res.writeHead(416, { 'Content-Range': `bytes */${size}` });
            res.end();
            return;
          }
          res.writeHead(206, { 'Content-Type': ctype, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, 'Content-Disposition': disp, ...cacheHdr });
          const stream = fs.createReadStream(job.file, { start, end, highWaterMark: 256 * 1024 });
          req.on('close', () => stream.destroy());
          stream.on('error', () => { if (!res.destroyed) res.destroy(); });
          stream.pipe(res);
          return;
        }
        res.writeHead(200, { 'Content-Type': ctype, 'Content-Length': size, 'Accept-Ranges': 'bytes', 'Content-Disposition': disp, ...cacheHdr });
        const stream = fs.createReadStream(job.file, { highWaterMark: 256 * 1024 });
        req.on('close', () => stream.destroy());
        stream.on('error', () => { if (!res.destroyed) res.destroy(); });
        stream.pipe(res);
        return;
      }
      sendJson(res, 200, { jobId: job.id, status: job.status, progress: job.progress, error: job.error, size: job.size, name: job.name, queuePosition: job.status === 'queued' ? queuePositionOf(job) : 0 });
      return;
    }
    // Cancel a download: stop the running yt-dlp/ffmpeg and delete its files.
    if (req.method === 'DELETE' && u.pathname.startsWith('/api/jobs/')) {
      const parts = u.pathname.split('/').filter(Boolean);
      const job = jobs.get(parts[2]);
      if (!job) return sendJson(res, 404, { error: 'Job not found or expired.' });
      job.status = 'cancelled';
      try { if (job.proc) job.proc.kill('SIGKILL'); } catch {}
      const dir = path.join(jobsDir, job.id);
      jobs.delete(job.id);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      pumpQueue();
      sendJson(res, 200, { ok: true, status: 'cancelled' });
      return;
    }
    // Direct download (local / VPS use; may hit Hostinger's 120s limit on big files — prefer /api/jobs)
    if (req.method === 'GET' && u.pathname === '/api/download') {
      const url = u.searchParams.get('url') || '';
      const quality = u.searchParams.get('quality') || 'best';
      if (!validUrl(url)) return sendJson(res, 400, { error: 'Paste a valid http(s) video link.' });
      const job = startJob(url, quality);
      const wait = setInterval(() => {
        if (job.status === 'ready') {
          clearInterval(wait);
          res.writeHead(200, { 'Content-Type': fileContentType(job.file), 'Content-Length': job.size, 'Content-Disposition': contentDisposition(job.name) });
          const s = fs.createReadStream(job.file); s.pipe(res);
        } else if (job.status === 'error') { clearInterval(wait); if (!res.headersSent) sendJson(res, 500, { error: job.error || 'Download failed.' }); }
      }, 1000);
      return;
    }
    // Video cover through our server: some thumbnail CDNs are blocked
    // in the user's country, so the browser loads the cover from here.
    if (req.method === 'GET' && u.pathname === '/api/thumb') {
      const thumbUrl = u.searchParams.get('url') || '';
      const page = u.searchParams.get('page') || '';
      let host = '';
      try { host = new URL(thumbUrl).hostname; } catch {}
      if (!thumbUrl || !thumbHostOk(host)) { sendJson(res, 400, { error: 'Bad thumbnail URL' }); return; }
      const key = crypto.createHash('sha256').update(thumbUrl).digest('hex');
      const file = path.join(thumbsDir, key);
      const typeFile = file + '.type';
      try {
        const st = fs.statSync(file);
        if (Date.now() - st.mtimeMs < 7 * 24 * 60 * 60 * 1000) {
          const type = fs.readFileSync(typeFile, 'utf8');
          res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400' });
          fs.createReadStream(file).pipe(res); return;
        }
      } catch {}
      try {
        const img = await fetchImage(thumbUrl, page || undefined, 3);
        try { fs.writeFileSync(file + '.tmp', img.buf); fs.renameSync(file + '.tmp', file); fs.writeFileSync(typeFile, img.type); } catch {}
        // Bound the cache: drop the oldest files past 1000.
        try {
          const files = fs.readdirSync(thumbsDir).filter(f => !f.endsWith('.type') && !f.endsWith('.tmp')).map(f => ({ f, t: fs.statSync(path.join(thumbsDir, f)).mtimeMs })).sort((a, b) => a.t - b.t);
          for (const old of files.slice(0, Math.max(0, files.length - 1000))) { try { fs.rmSync(path.join(thumbsDir, old.f), { force: true }); fs.rmSync(path.join(thumbsDir, old.f + '.type'), { force: true }); } catch {} }
        } catch {}
        res.writeHead(200, { 'Content-Type': img.type, 'Cache-Control': 'public, max-age=86400' });
        res.end(img.buf);
      } catch (e) { if (!res.headersSent) sendJson(res, 404, { error: 'Thumbnail unavailable' }); }
      return;
    }
    res.writeHead(404).end('Not found');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJson(res, 500, { error: e.message || 'Server error' });
  }
});

server.listen(PORT, HOST, () => console.log(`SubDown live at http://${HOST}:${PORT}/ (ffmpeg: ${HAS_FFMPEG})`));
