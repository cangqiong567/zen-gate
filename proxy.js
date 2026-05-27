/**
 * Zen Proxy for Cline (VSCode)  --  diagnostic build
 * ----------------------------------------------------------------
 * Findings (verified 2026-05-04 with curl):
 *   - POST /zen/v1/messages       wants  x-api-key  (Bearer => "Missing API key")
 *   - POST /zen/v1/chat/completions wants Authorization: Bearer
 *   - GET  /zen/v1/models         accepts both
 *
 * Strategy: PASSTHROUGH whatever the client sent.
 *   - If the request already has x-api-key   -> forward x-api-key
 *   - If the request only has Authorization  -> forward Authorization
 *   - If both missing -> still forward; Zen will respond with a clear error
 *
 * On 4xx/5xx upstream responses we dump the body to console for diagnosis.
 *
 * Usage:
 *   node proxy.js
 *
 * Cline settings:
 *   API Provider:    Anthropic
 *   API Key:         <your OpenCode Zen API key>
 *   Custom Base URL: http://127.0.0.1:8787
 *   Model:           claude-opus-4-7  (or claude-sonnet-4-6 etc.)
 *
 * No external dependencies. Requires Node.js >= 18.
 * ----------------------------------------------------------------
 */

'use strict';

const http = require('http');
const https = require('https');

// ---- Config (override via env vars if you want) ------------------
const LISTEN_HOST = process.env.ZEN_PROXY_HOST || '127.0.0.1';
const LISTEN_PORT = parseInt(process.env.ZEN_PROXY_PORT || '8787', 10);
const UPSTREAM_HOST = 'opencode.ai';
const UPSTREAM_BASE_PATH = '/zen'; // requests to /v1/messages -> /zen/v1/messages
const VERBOSE = process.env.ZEN_PROXY_VERBOSE === '1';
// ------------------------------------------------------------------

function ts() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

function log(...args) {
  console.log(`[${ts()}]`, ...args);
}

function warn(...args) {
  console.warn(`[${ts()}] WARN`, ...args);
}

function error(...args) {
  console.error(`[${ts()}] ERROR`, ...args);
}

// Hop-by-hop headers we should not forward
// (per RFC 7230) plus a couple Node will manage itself.
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length', // let Node recompute / use chunked
]);

function maskKey(k) {
  if (!k || typeof k !== 'string') return '<none>';
  if (k.length <= 10) return k.slice(0, 2) + '***';
  return k.slice(0, 6) + '...' + k.slice(-4) + ` (len=${k.length})`;
}

function buildUpstreamHeaders(reqHeaders, reqUrl) {
  const out = {};
  let apiKey = null;
  let authSource = [];

  for (const [k, v] of Object.entries(reqHeaders)) {
    const lk = k.toLowerCase();
    if (HOP_BY_HOP.has(lk)) continue;
    if (lk === 'x-api-key') {
      apiKey = Array.isArray(v) ? v[0] : v;
      authSource.push('x-api-key');
      out['x-api-key'] = apiKey; // PASS THROUGH as-is
      continue;
    }
    if (lk === 'authorization') {
      const val = Array.isArray(v) ? v[0] : v;
      const m = /^Bearer\s+(.+)$/i.exec(val);
      if (m) {
        apiKey = m[1];
        authSource.push('authorization-bearer');
      } else {
        authSource.push('authorization-other');
      }
      out['authorization'] = val; // PASS THROUGH as-is
      continue;
    }
    out[k] = v;
  }

  // ZEN /v1/messages requires x-api-key. If client only sent Bearer,
  // synthesize x-api-key so the request actually authenticates.
  // ZEN /v1/chat/completions requires Bearer. If client only sent x-api-key,
  // synthesize Authorization: Bearer.
  const isMessages = /\/v1\/messages(\?|$|\/)/.test(reqUrl || '');
  const isChat = /\/v1\/chat\/completions(\?|$|\/)/.test(reqUrl || '');

  if (apiKey) {
    if (isMessages && !out['x-api-key']) {
      out['x-api-key'] = apiKey;
      authSource.push('+x-api-key(synth)');
    }
    if (isChat && !out['authorization']) {
      out['authorization'] = `Bearer ${apiKey}`;
      authSource.push('+bearer(synth)');
    }
  }

  if (!out['accept']) out['accept'] = 'application/json, text/event-stream';

  return { headers: out, apiKey, authSource: authSource.join(',') || '<none>' };
}

const server = http.createServer((req, res) => {
  // Health check
  if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      proxy: 'zen-proxy',
      upstream: `https://${UPSTREAM_HOST}${UPSTREAM_BASE_PATH}`,
    }));
    return;
  }

  const targetPath = UPSTREAM_BASE_PATH + (req.url || '/');
  const { headers, apiKey, authSource } = buildUpstreamHeaders(req.headers, req.url);

  log(`${req.method} ${req.url}  ->  https://${UPSTREAM_HOST}${targetPath}`);
  log(`  auth: source=${authSource || '<none>'}  key=${maskKey(apiKey)}`);

  // Show notable client headers we care about
  const interesting = ['user-agent', 'anthropic-version', 'anthropic-beta', 'content-type'];
  const interestingPairs = interesting
    .filter((h) => req.headers[h] !== undefined)
    .map((h) => `${h}=${req.headers[h]}`);
  if (interestingPairs.length) log('  client hdr:', interestingPairs.join('  '));

  if (VERBOSE) {
    const masked = { ...headers };
    if (masked.authorization) masked.authorization = 'Bearer ' + maskKey(apiKey);
    log('  upstream hdr:', JSON.stringify(masked));
  }

  const upstreamReq = https.request({
    hostname: UPSTREAM_HOST,
    port: 443,
    path: targetPath,
    method: req.method,
    headers,
  }, (upstreamRes) => {
    const status = upstreamRes.statusCode || 0;
    log(`  <- ${status} ${upstreamRes.statusMessage || ''}`);

    // Forward status & headers as-is
    res.writeHead(status || 502, upstreamRes.headers);

    if (status >= 400) {
      // Buffer the error body so we can dump it to console for diagnosis,
      // while still forwarding to the client.
      const chunks = [];
      upstreamRes.on('data', (chunk) => {
        chunks.push(chunk);
        res.write(chunk);
      });
      upstreamRes.on('end', () => {
        res.end();
        const body = Buffer.concat(chunks).toString('utf8');
        const trimmed = body.length > 2000 ? body.slice(0, 2000) + '... (truncated)' : body;
        error(`  upstream ${status} body:\n  ${trimmed.replace(/\n/g, '\n  ')}`);
      });
      upstreamRes.on('error', (err) => {
        error('upstream response stream error:', err.message);
        try { res.destroy(err); } catch (_) {}
      });
    } else {
      // Success: stream straight through
      upstreamRes.pipe(res);
      upstreamRes.on('error', (err) => {
        error('upstream response stream error:', err.message);
        try { res.destroy(err); } catch (_) {}
      });
    }
  });

  upstreamReq.on('error', (err) => {
    error('upstream request error:', err.message);
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'proxy_error', message: err.message },
      }));
    } else {
      try { res.destroy(err); } catch (_) {}
    }
  });

  req.on('aborted', () => {
    warn('client aborted, killing upstream request');
    upstreamReq.destroy();
  });

  req.on('error', (err) => {
    error('client request error:', err.message);
    upstreamReq.destroy();
  });

  // Buffer body so we can rewrite the model ID before forwarding.
  // Cline sends versioned model IDs (e.g. claude-haiku-4-5-20251001)
  // but Zen only accepts the short IDs (e.g. claude-haiku-4-5).
  const bodyChunks = [];
  req.on('data', (chunk) => bodyChunks.push(chunk));
  req.on('end', () => {
    let bodyBuf = Buffer.concat(bodyChunks);
    const ct = (req.headers['content-type'] || '').toLowerCase();
    if (ct.includes('application/json') && bodyBuf.length > 0) {
      try {
        const obj = JSON.parse(bodyBuf.toString('utf8'));
        if (typeof obj.model === 'string') {
          // Strip trailing date suffix: -YYYYMMDD (8 digits)
          const rewritten = obj.model.replace(/-\d{8}$/, '');
          if (rewritten !== obj.model) {
            log(`  model rewrite: ${obj.model} -> ${rewritten}`);
            obj.model = rewritten;
            bodyBuf = Buffer.from(JSON.stringify(obj), 'utf8');
          } else {
            log(`  model: ${obj.model} (no rewrite needed)`);
          }
        }
      } catch (e) {
        warn('body JSON parse failed, forwarding as-is:', e.message);
      }
    }
    // Update content-length to match (possibly rewritten) body
    upstreamReq.setHeader('content-length', bodyBuf.length);
    upstreamReq.write(bodyBuf);
    upstreamReq.end();
  });
});

server.on('clientError', (err, socket) => {
  error('clientError:', err.message);
  try {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  } catch (_) {}
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log('================================================');
  console.log(' Zen Proxy for Cline');
  console.log('================================================');
  console.log(` Listening : http://${LISTEN_HOST}:${LISTEN_PORT}`);
  console.log(` Forwarding: https://${UPSTREAM_HOST}${UPSTREAM_BASE_PATH}`);
  console.log('');
  console.log(' Cline settings:');
  console.log('   API Provider    : Anthropic');
  console.log(`   Custom Base URL : http://${LISTEN_HOST}:${LISTEN_PORT}`);
  console.log('   API Key         : <your OpenCode Zen API key>');
  console.log('   Model           : claude-opus-4-7  (or sonnet/haiku)');
  console.log('');
  console.log(' Press Ctrl+C to stop.');
  console.log('================================================');
});

function shutdown(signal) {
  console.log(`\n[${ts()}] received ${signal}, shutting down...`);
  server.close(() => process.exit(0));
  // Force exit if hanging connections refuse to close
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (err) => {
  error('uncaughtException:', err.stack || err.message);
});
