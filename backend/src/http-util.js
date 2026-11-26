'use strict';

/**
 * Kleine HTTP-Helfer auf Basis von node:http. Das Backend braucht damit keine
 * Fremdpakete (kein Express): nichts zu installieren, nichts aktuell zu halten.
 */

const fs = require('node:fs');
const path = require('node:path');
const { HttpError } = require('./http-error');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

/** Liest einen JSON-Body mit Größenbegrenzung. Ein leerer Body ergibt {}. */
function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (declared > limit) {
      reject(new HttpError(413, 'Die Anfrage ist zu groß.'));
      return;
    }
    const chunks = [];
    let size = 0;
    let finished = false;
    req.on('data', (chunk) => {
      if (finished) return;
      size += chunk.length;
      if (size > limit) {
        finished = true;
        reject(new HttpError(413, 'Die Anfrage ist zu groß.'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (finished) return;
      finished = true;
      if (!size) { resolve({}); return; }
      if (!/^application\/json/i.test(String(req.headers['content-type'] || ''))) {
        reject(new HttpError(415, 'Es werden nur JSON-Anfragen akzeptiert.'));
        return;
      }
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(value && typeof value === 'object' && !Array.isArray(value) ? value : {});
      } catch (_) {
        reject(new HttpError(400, 'Ungültige Anfrage.'));
      }
    });
    req.on('error', (err) => { if (!finished) { finished = true; reject(err); } });
  });
}

/** Schickt eine Datei als Stream. Wirft HttpError 404, wenn es sie nicht gibt. */
async function sendFile(req, res, absPath, mime, headers) {
  const stat = await fs.promises.stat(absPath).catch(() => null);
  if (!stat || !stat.isFile()) throw new HttpError(404, 'Nicht gefunden.');
  res.writeHead(200, { 'Content-Type': mime, 'Content-Length': stat.size, ...(headers || {}) });
  if (req.method === 'HEAD') { res.end(); return; }
  fs.createReadStream(absPath).on('error', () => res.destroy()).pipe(res);
}

/** Liefert Dateien aus dem Frontend-Ordner aus (nur lesend, keine versteckten Dateien). */
async function serveStatic(req, res, pathname, dir) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Methode nicht erlaubt.');
  let rel;
  try { rel = decodeURIComponent(pathname); } catch (_) { throw new HttpError(400, 'Ungültige Adresse.'); }
  if (rel.includes('\0')) throw new HttpError(400, 'Ungültige Adresse.');
  if (rel.endsWith('/')) rel += 'index.html';
  if (rel.split('/').some((segment) => segment.startsWith('.'))) throw new HttpError(404, 'Nicht gefunden.');

  const root = path.resolve(dir);
  const abs = path.join(root, path.normalize(rel));
  if (!abs.startsWith(root + path.sep)) throw new HttpError(404, 'Nicht gefunden.');
  await sendFile(req, res, abs, MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream', {
    'Cache-Control': 'no-cache',
  });
}

module.exports = { sendJson, readJsonBody, sendFile, serveStatic };
