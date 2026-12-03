const crypto = require('node:crypto');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const ALLOWED_HOST = /(^|\.)(embed69\.org|uqload\.[a-z]{2,}|uqlink\.[a-z]{2,})$/i;
const TIMEOUT_MS = 18000;

function json(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(body));
}

function safeUrl(value) {
  let u;
  try { u = new URL(value); } catch { return null; }
  if (!['http:', 'https:'].includes(u.protocol) || !ALLOWED_HOST.test(u.hostname)) return null;
  if (u.username || u.password) return null;
  return u;
}

async function getText(url, referer) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      redirect: 'follow', signal: controller.signal,
      headers: {
        'User-Agent': UA,
        'Accept': 'text/html,application/xhtml+xml,application/json,text/plain,*/*',
        'Accept-Language': 'es-MX,es;q=0.9,en;q=0.8',
        ...(referer ? { Referer: referer } : {})
      }
    });
    const text = await response.text();
    return { response, text };
  } finally { clearTimeout(timer); }
}

function unpackPacker(source) {
  const re = /eval\(function\(p,a,c,k,e,[dr]\)\{[\s\S]*?\}\('((?:\\.|[^'\\])*)'\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*'((?:\\.|[^'\\])*)'\.split\('\|'\)/;
  const m = source.match(re);
  if (!m) return '';
  const chars = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const base = Number(m[2]), count = Number(m[3]), words = m[4].split('|');
  if (!base || base > chars.length || count > 10000) return '';
  function radix(n) {
    if (!n) return '0';
    let out = '';
    while (n > 0) { out = chars[n % base] + out; n = Math.floor(n / base); }
    return out;
  }
  let out = m[1];
  for (let i = count - 1; i >= 0; i--) {
    if (!words[i]) continue;
    const token = radix(i);
    out = out.replace(new RegExp('\\b' + token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'g'), words[i]);
  }
  return out;
}

function findStreams(source, base) {
  const text = source.replace(/\\\//g, '/');
  const streams = {};
  const block = text.match(/links\s*=\s*(\{[\s\S]*?\})\s*[;,]/);
  if (block) {
    for (const key of ['hls4', 'hls3', 'hls2', 'hls1']) {
      const m = block[1].match(new RegExp(`["\\']?${key}["\\']?\\s*:\\s*["\\']([^"\\']+)`, "i"));
      if (m) streams[key] = new URL(m[1], base).toString();
    }
  }
  const matches = text.match(/https?:\/\/[^\s"'<>\\]+\.(?:m3u8|mp4)(?:\?[^\s"'<>\\]*)?/gi) || [];
  for (const link of [...new Set(matches)]) if (!Object.values(streams).includes(link)) streams['media_' + (Object.keys(streams).length + 1)] = link;
  return streams;
}

function aesKey(scripts) {
  const challenge = scripts.match(/const\s+LINK_CHALLENGE\s*=\s*['"]([^'"]+)['"]/);
  const salt = scripts.match(/const\s+LINK_SALT\s*=\s*['"]([^'"]+)['"]/);
  if (!challenge || !salt) throw new Error('No se encontraron los parámetros de cifrado de Embed69.');
  return crypto.createHash('sha256').update(challenge[1] + salt[1], 'utf8').digest();
}

function extractDataLink(scripts) {
  const start = scripts.search(/let\s+dataLink\s*=\s*\[/);
  if (start < 0) throw new Error('No se encontró dataLink en Embed69.');
  const open = scripts.indexOf('[', start);
  let depth = 0, quote = '', escaped = false;
  for (let i = open; i < scripts.length; i++) {
    const c = scripts[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '[') depth++;
    if (c === ']' && --depth === 0) return JSON.parse(scripts.slice(open, i + 1));
  }
  throw new Error('El bloque dataLink está incompleto.');
}

function decryptLink(encoded, key) {
  const raw = Buffer.from(encoded, 'base64');
  if (raw.length < 32 || raw.length % 16 !== 0) throw new Error('Enlace cifrado inválido.');
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, raw.subarray(0, 16));
  return Buffer.concat([decipher.update(raw.subarray(16)), decipher.final()]).toString('utf8').replace(/`/g, '').trim();
}

async function resolveUqload(input) {
  const first = await getText(input.toString(), input.origin + '/');
  if (!first.response.ok) return { ok: false, status: first.response.status, error: 'El proveedor rechazó la petición inicial.' };
  let target = first.response.url;
  if (!/uqload/i.test(target)) {
    const html = first.text.replace(/\\\//g, '/');
    const m = html.match(/https?:\/\/[^\s"'<>]*uqload\.[a-z]+\/(?:embed-|)[^\s"'<>]+|(?:window\.location(?:\.href)?|location\.href|location\.replace|location\.assign)\s*=\s*["']([^"']+)["']/i);
    if (m) target = new URL(m[1] || m[0], first.response.url).toString();
  }
  const targetUrl = safeUrl(target);
  if (!targetUrl) return { ok: false, status: 400, error: 'El destino resuelto no pertenece a un proveedor permitido.' };
  const second = await getText(targetUrl.toString(), '');
  if (!second.response.ok) return { ok: false, status: second.response.status, error: 'UQLoad rechazó la petición al reproductor.' };
  if (/Just a moment|cf-chl-|challenge-platform|Attention Required|Cloudflare/i.test(second.text.slice(0, 12000))) {
    return { ok: false, status: 403, blocked: true, error: 'El proveedor respondió con una verificación de Cloudflare; no es posible resolverlo desde esta petición del servidor.' };
  }
  const unpacked = unpackPacker(second.text);
  const streams = findStreams(unpacked || second.text, second.response.url);
  return Object.keys(streams).length ? { ok: true, streams, final_url: second.response.url } : { ok: false, status: 404, error: 'No se encontró un stream directo; se puede intentar abrir el embed.' };
}

async function resolveEmbed69(input) {
  const first = await getText(input.toString(), input.origin + '/');
  if (!first.response.ok) return { ok: false, status: first.response.status, error: 'Embed69 rechazó la petición.' };
  if (/Just a moment|cf-chl-|challenge-platform|Attention Required|Cloudflare/i.test(first.text.slice(0, 12000))) {
    return { ok: false, status: 403, blocked: true, error: 'Embed69 respondió con una verificación de Cloudflare; no es posible resolverlo desde esta petición del servidor.' };
  }
  const scripts = [...first.text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]).join('\n');
  const key = aesKey(scripts);
  const data = extractDataLink(scripts);
  for (const item of data) {
    for (const server of item.sortedEmbeds || []) {
      try {
        const target = decryptLink(server.link || '', key);
        const targetUrl = safeUrl(target);
        if (!targetUrl) continue;
        const host = targetUrl.hostname.toLowerCase();
        const result = /uqload|uqlink/.test(host) ? await resolveUqload(targetUrl) : null;
        if (result && result.ok) return { ok: true, provider: server.servername || 'Embed69', language: item.video_language || '', ...result };
      } catch (_) { /* probar el siguiente servidor del mismo contenedor */ }
    }
  }
  return { ok: false, status: 404, error: 'No se encontró un servidor compatible con extracción directa.' };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'Método no permitido.' });
  const input = safeUrl(String(req.query.url || ''));
  if (!input) return json(res, 400, { ok: false, error: 'URL inválida o dominio no permitido.' });
  try {
    const host = input.hostname.toLowerCase();
    const result = /embed69\.org$/.test(host) ? await resolveEmbed69(input) : await resolveUqload(input);
    return json(res, result.ok ? 200 : (result.status || 422), result);
  } catch (error) {
    const message = error && error.name === 'AbortError' ? 'Tiempo de espera agotado al contactar al proveedor.' : String(error && error.message || error);
    return json(res, 502, { ok: false, error: message });
  }
};
