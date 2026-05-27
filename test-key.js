/**
 * Standalone Zen API key tester.
 *
 * Usage:
 *   node test-key.js <YOUR_ZEN_API_KEY>
 *
 * Runs three checks:
 *   1) GET  /zen/v1/models                (expect 200 with model list)
 *   2) POST /zen/v1/messages   x-api-key  (expect 200 streaming response)
 *   3) POST /zen/v1/chat/completions Bearer (expect 200)
 *
 * If 1 fails -> key is wrong / not activated / no balance.
 * If 1 passes but 2 fails -> Anthropic-style endpoint specific issue.
 * If 1+2 pass -> the proxy + Cline path should also work.
 */

'use strict';

const https = require('https');

const key = process.argv[2];
if (!key) {
  console.error('Usage: node test-key.js <YOUR_ZEN_API_KEY>');
  process.exit(1);
}

function request({ method, path, headers, body }) {
  return new Promise((resolve, reject) => {
    const opts = {
      hostname: 'opencode.ai',
      port: 443,
      method,
      path,
      headers: { ...headers },
    };
    if (body) {
      opts.headers['content-length'] = Buffer.byteLength(body);
    }
    const req = https.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function head(s, n = 300) {
  if (!s) return '<empty>';
  return s.length > n ? s.slice(0, n) + ' ... (truncated)' : s;
}

(async () => {
  const masked = key.slice(0, 6) + '...' + key.slice(-4) + ` (len=${key.length})`;
  console.log(`Using key: ${masked}\n`);

  // ---- 1. Model list (cheapest auth check) ----
  console.log('== Test 1: GET /zen/v1/models with Authorization: Bearer ==');
  try {
    const r = await request({
      method: 'GET',
      path: '/zen/v1/models',
      headers: { authorization: `Bearer ${key}` },
    });
    console.log(`  status: ${r.status}`);
    if (r.status === 200) {
      try {
        const j = JSON.parse(r.body);
        console.log(`  ok, ${j.data ? j.data.length : '?'} models available`);
      } catch (_) {
        console.log(`  body (non-json): ${head(r.body)}`);
      }
    } else {
      console.log(`  body: ${head(r.body)}`);
    }
  } catch (e) { console.log(`  ERR: ${e.message}`); }
  console.log('');

  // ---- 2. Anthropic-style /v1/messages with x-api-key ----
  console.log('== Test 2: POST /zen/v1/messages with x-api-key ==');
  try {
    const r = await request({
      method: 'POST',
      path: '/zen/v1/messages',
      headers: {
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5',
        max_tokens: 20,
        messages: [{ role: 'user', content: 'Say "ok" and nothing else.' }],
      }),
    });
    console.log(`  status: ${r.status}`);
    console.log(`  body: ${head(r.body, 500)}`);
  } catch (e) { console.log(`  ERR: ${e.message}`); }
  console.log('');

  // ---- 3. OpenAI-style /v1/chat/completions with Bearer ----
  console.log('== Test 3: POST /zen/v1/chat/completions with Bearer ==');
  try {
    const r = await request({
      method: 'POST',
      path: '/zen/v1/chat/completions',
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5',
        max_tokens: 20,
        messages: [{ role: 'user', content: 'Say "ok" and nothing else.' }],
      }),
    });
    console.log(`  status: ${r.status}`);
    console.log(`  body: ${head(r.body, 500)}`);
  } catch (e) { console.log(`  ERR: ${e.message}`); }
  console.log('');

  console.log('Done.');
})().catch((e) => {
  console.error('Fatal:', e);
  process.exit(1);
});
