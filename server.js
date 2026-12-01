const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT_DIR = path.resolve(__dirname);
const ROOT_DIR_WITH_SEP = ROOT_DIR.endsWith(path.sep) ? ROOT_DIR : ROOT_DIR + path.sep;
const SUPABASE_HOST = 'bvstmtteutzfwqdiovrm.supabase.co';
const MAX_AUTH_REQUEST_SIZE = 8 * 1024;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let tooLarge = false;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      if (tooLarge) return;
      body += chunk;
      if (Buffer.byteLength(body, 'utf8') > MAX_AUTH_REQUEST_SIZE) {
        tooLarge = true;
        body = '';
      }
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(Object.assign(new Error('Request body is too large.'), { status: 413 }));
        return;
      }
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(Object.assign(new Error('Malformed JSON payload.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

async function handlePasswordLogin(req, res) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  const leadersPassword = process.env.LEADERS_PASSWORD;
  const sessionSecret = process.env.SESSION_SECRET;
  if (!leadersPassword || !sessionSecret || sessionSecret.length < 32) {
    sendJson(res, 503, { error: 'Password sign-in is not configured on the server.' });
    return;
  }

  let input;
  try {
    input = await readJsonBody(req);
  } catch (error) {
    sendJson(res, error.status || 400, { error: error.message || 'Invalid request.' });
    return;
  }

  if (!input || typeof input !== 'object' || Array.isArray(input)
    || typeof input.email !== 'string' || input.email.length > 320 || !EMAIL_PATTERN.test(input.email)
    || typeof input.password !== 'string' || input.password.length < 1 || input.password.length > 256) {
    sendJson(res, 400, { error: 'Enter a valid email address and password.' });
    return;
  }

  const suppliedDigest = crypto.createHash('sha256').update(input.password, 'utf8').digest();
  const expectedDigest = crypto.createHash('sha256').update(leadersPassword, 'utf8').digest();
  if (!crypto.timingSafeEqual(suppliedDigest, expectedDigest)) {
    sendJson(res, 401, { error: 'Incorrect password.' });
    return;
  }

  try {
    const { createPasswordAssertion } = await import('./supabase/functions/pursue-directory/password-assertion.mjs');
    const assertion = await createPasswordAssertion(input.email.trim().toLowerCase(), sessionSecret);
    sendJson(res, 200, { password_assertion: assertion });
  } catch (error) {
    console.error('Could not create password verification assertion:', error);
    sendJson(res, 500, { error: 'Could not complete sign-in. Please try again.' });
  }
}

function createServer() {
  return http.createServer((req, res) => {
  const [rawPath, rawQuery] = (req.url || '').split('?');

  if (rawPath === '/api/auth/password') {
    void handlePasswordLogin(req, res);
    return;
  }

  // Proxy Edge Function calls specifically to the directory endpoint.
  if (rawPath === '/functions/v1/pursue-directory') {
    if (req.method === 'OPTIONS') {
      res.writeHead(200, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
        'Vary': 'Origin',
      });
      res.end('ok');
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method not allowed.' }));
      return;
    }

    // Filter hop-by-hop headers
    const forwardedHeaders = { ...req.headers };
    delete forwardedHeaders['host'];
    delete forwardedHeaders['connection'];
    delete forwardedHeaders['keep-alive'];
    delete forwardedHeaders['transfer-encoding'];

    const proxyReq = https.request({
      hostname: SUPABASE_HOST,
      port: 443,
      path: '/functions/v1/pursue-directory' + (rawQuery ? `?${rawQuery}` : ''),
      method: 'POST',
      headers: {
        ...forwardedHeaders,
        host: SUPABASE_HOST,
      },
    }, (proxyRes) => {
      const headers = { ...proxyRes.headers };
      headers['access-control-allow-origin'] = '*';
      delete headers['content-security-policy'];
      res.writeHead(proxyRes.statusCode || 500, headers);
      proxyRes.pipe(res);
    });

    proxyReq.on('error', (err) => {
      console.error('Proxy error:', err);
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Proxy error: ${err.message}` }));
    });

    req.pipe(proxyReq);
    return;
  }

  // Serve static files with strict path normalization and directory traversal defense.
  let decodedPath = '';
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('Bad Request: Invalid URL encoding');
    return;
  }

  // Reject null bytes and directory traversal probes
  if (decodedPath.includes('\0')) {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('Bad Request');
    return;
  }

  let safeRelPath = path.normalize(decodedPath);
  if (safeRelPath === '/' || safeRelPath === '\\') safeRelPath = '/index.html';
  const filePath = path.resolve(ROOT_DIR, '.' + safeRelPath);

  // Strict boundary check against ROOT_DIR
  if (filePath !== ROOT_DIR && !filePath.startsWith(ROOT_DIR_WITH_SEP)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Forbidden');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'X-Content-Type-Options': 'nosniff',
    });
    fs.createReadStream(filePath).pipe(res);
  });
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const server = createServer();
  server.listen(port, '0.0.0.0', () => {
    console.log(`Pursue | Leader Directory running on port ${port}`);
  });
  console.log(`Local development proxy enabled for Supabase Edge Functions.`);
}

module.exports = { createServer };
