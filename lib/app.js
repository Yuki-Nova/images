// lib/app.js — 构造 Express 应用（不 listen、不读 .env、不 process.exit）
'use strict';

const express = require('express');
const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { listAllImages, hasImageExtension } = require('./images');
const { createListingCache, DEFAULT_TTL_MS } = require('./listing-cache');

const VIEWS_DIR = path.join(__dirname, '..', 'views');
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const DEFAULT_CATEGORIES_PATH = path.join(__dirname, '..', 'categories.json');

const AUTH_SALT = '_SALT_GALLERY_V1';
const MAX_OBJECT_KEY_LENGTH = 1024;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILS = 15;

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function isValidObjectKey(objectKey) {
  if (
    typeof objectKey !== 'string'
    || objectKey.length === 0
    || objectKey.length > MAX_OBJECT_KEY_LENGTH
    || CONTROL_CHARS.test(objectKey)
  ) {
    return false;
  }
  const segments = objectKey.split('/');
  if (segments.includes('..')) return false;
  const ext = path.extname(objectKey);
  if (ext && !hasImageExtension(objectKey)) return false;
  return true;
}

function resolveCacheTtl(cacheTtlMs) {
  if (cacheTtlMs !== undefined && cacheTtlMs !== null) return cacheTtlMs;
  const fromEnv = Number(process.env.LIST_CACHE_TTL_MS);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_TTL_MS;
}

function asyncRoute(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

function createLoginLimiter() {
  const attempts = new Map();
  return {
    isBlocked(ip) {
      const now = Date.now();
      const rec = attempts.get(ip);
      if (!rec) return false;
      if (now - rec.firstAt > LOGIN_WINDOW_MS) {
        attempts.delete(ip);
        return false;
      }
      return rec.count >= LOGIN_MAX_FAILS;
    },
    recordFail(ip) {
      const now = Date.now();
      const rec = attempts.get(ip);
      if (!rec || now - rec.firstAt > LOGIN_WINDOW_MS) {
        attempts.set(ip, { count: 1, firstAt: now });
      } else {
        rec.count += 1;
      }
    },
    clear(ip) {
      attempts.delete(ip);
    },
  };
}

function createApp({ client, categoriesPath, adminPassword = '', cacheTtlMs } = {}) {
  if (!client || typeof client.list !== 'function') {
    throw new TypeError('createApp: client must implement list()');
  }
  if (typeof client.delete !== 'function') {
    console.warn('⚠️  createApp: client 未实现 delete()，DELETE /api/images 将不可用');
  }

  const categoriesFile = categoriesPath || DEFAULT_CATEGORIES_PATH;
  const ttlMs = resolveCacheTtl(cacheTtlMs);
  const listingCache = createListingCache({ list: () => listAllImages(client), ttlMs });
  const loginLimiter = createLoginLimiter();

  const hasAuth = () => !!adminPassword;
  const sessionToken = () =>
    'web_' + crypto.createHash('sha256').update(adminPassword + AUTH_SALT).digest('hex').slice(0, 48);

  function tokenValid(req) {
    if (!hasAuth()) return false;
    const expected = sessionToken();
    const header = req.headers['x-auth-token'];
    const query = req.query && req.query.token;
    return (
      (typeof header === 'string' && safeEqual(header, expected))
      || (typeof query === 'string' && safeEqual(query, expected))
    );
  }

  async function readCategories() {
    let text;
    try {
      text = await fs.readFile(categoriesFile, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return {};
      throw e;
    }
    let parsed;
    try {
      parsed = JSON.parse(text || '{}');
    } catch (e) {
      const error = new Error(`分类文件不是合法 JSON（${categoriesFile}）：${e.message}`);
      error.code = 'INVALID_CATEGORIES_JSON';
      error.cause = e;
      throw error;
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    return {};
  }

  async function writeCategories(categories) {
    const payload = `${JSON.stringify(categories, null, 2)}\n`;
    const tmpPath = path.join(
      path.dirname(categoriesFile),
      `.${path.basename(categoriesFile)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
    );
    try {
      await fs.writeFile(tmpPath, payload, 'utf8');
      await fs.rename(tmpPath, categoriesFile);
    } catch (e) {
      await fs.unlink(tmpPath).catch(() => {});
      throw e;
    }
  }

  const app = express();

  app.set('views', VIEWS_DIR);
  app.set('view engine', 'ejs');
  app.locals.safeJsonForScript = safeJsonForScript;
  app.use(express.json({ limit: '1mb' }));

  app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, X-Auth-Token');
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(200);
    next();
  });

  app.use('/assets', express.static(PUBLIC_DIR));

  app.get('/', asyncRoute(async (req, res) => {
    try {
      const images = await listingCache.get();
      const categories = await readCategories();
      res.render('index', { images, initialCategories: categories, isStatic: false });
    } catch (e) {
      console.error('❌ 获取 OSS 列表失败：', e.code || '-', e.message);
      res.status(500).send(`<!DOCTYPE html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <title>Failed to load images</title>
    <style>body{font-family:system-ui,sans-serif;padding:24px;background:#090e1a;color:#edf2f7;}pre{background:#111827;padding:14px;border-radius:8px;border:1px solid rgba(148,163,184,.2);}</style>
  </head>
  <body>
    <h1>影像服务暂不可用</h1>
    <p>OSS 访问失败，请稍后重试：</p>
    <pre>${escapeHtml(e.message || 'OSS request failed')}</pre>
  </body>
</html>`);
    }
  }));

  app.post('/api/auth/login', (req, res) => {
    if (!hasAuth()) {
      return res.status(503).json({ error: 'auth not configured on server (ADMIN_PASSWORD missing); write API disabled' });
    }
    const ip = req.ip || 'unknown';
    if (loginLimiter.isBlocked(ip)) {
      return res.status(429).json({ error: '尝试次数过多，请稍后再试' });
    }
    const { password } = req.body || {};
    if (safeEqual(password, adminPassword)) {
      loginLimiter.clear(ip);
      return res.json({ token: sessionToken() });
    }
    loginLimiter.recordFail(ip);
    return res.status(401).json({ error: '密码错误' });
  });

  app.get('/api/categories', asyncRoute(async (req, res) => {
    const categories = await readCategories();
    res.set('Cache-Control', 'no-cache');
    res.json({ categories });
  }));

  app.patch('/api/categories', asyncRoute(async (req, res) => {
    if (!hasAuth()) {
      return res.status(503).json({ error: 'auth not configured on server (ADMIN_PASSWORD missing); write API disabled' });
    }
    if (!tokenValid(req)) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    const { key, category } = req.body || {};
    if (!isValidObjectKey(key) || typeof category !== 'string') {
      return res.status(400).json({ error: 'Invalid key or category.' });
    }
    const trimmed = category.trim();
    const categories = await readCategories();
    if (!trimmed || trimmed === '未分类') {
      delete categories[key];
    } else {
      categories[key] = trimmed;
    }
    await writeCategories(categories);
    return res.json({ ok: true, key, category: trimmed || '未分类', count: Object.keys(categories).length });
  }));

  app.put('/api/categories', asyncRoute(async (req, res) => {
    if (!hasAuth()) {
      return res.status(503).json({ error: 'auth not configured on server (ADMIN_PASSWORD missing); write API disabled' });
    }
    if (!tokenValid(req)) {
      return res.status(401).json({ error: 'unauthorized' });
    }

    const payload = req.body && typeof req.body === 'object'
      ? (req.body.categories || req.body)
      : null;

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return res.status(400).json({ error: 'Invalid categories payload.' });
    }

    for (const [key, value] of Object.entries(payload)) {
      if (typeof key !== 'string' || typeof value !== 'string') {
        return res.status(400).json({ error: 'Categories must be string pairs.' });
      }
    }

    try {
      await writeCategories(payload);
      return res.json({ ok: true, count: Object.keys(payload).length });
    } catch (e) {
      console.error('❌ 写入分类失败：', e.code || '-', e.message);
      return res.status(500).json({ error: 'Failed to write categories.' });
    }
  }));

  app.get('/api/images', asyncRoute(async (req, res) => {
    try {
      const images = await listingCache.get();
      const categories = await readCategories();
      const merged = images.map((img) => ({
        key: img.objectKey,
        name: img.name,
        url: img.url,
        thumb: img.thumbUrl,
        time: img.lastModified,
        category: categories[img.objectKey] || '未分类',
      }));
      res.set('Cache-Control', 'no-cache');
      return res.json({ ok: true, images: merged, categories });
    } catch (e) {
      console.error('❌ 获取 OSS 实时图片失败：', e.code || '-', e.message);
      return res.status(500).json({ error: 'Failed to list images from OSS.' });
    }
  }));

  app.delete('/api/images', asyncRoute(async (req, res) => {
    if (!hasAuth()) {
      return res.status(503).json({ error: 'auth not configured on server (ADMIN_PASSWORD missing); delete API disabled' });
    }
    if (!tokenValid(req)) {
      return res.status(401).json({ error: 'unauthorized' });
    }

    const { objectKey } = req.body || {};
    if (!isValidObjectKey(objectKey)) {
      return res.status(400).json({ error: 'Missing or invalid objectKey.' });
    }

    try {
      console.log(`🗑️ 正在从 OSS 删除文件: ${objectKey}`);
      await client.delete(objectKey);
      listingCache.invalidate();

      const categories = await readCategories();
      if (Object.prototype.hasOwnProperty.call(categories, objectKey)) {
        delete categories[objectKey];
        await writeCategories(categories);
      }

      return res.json({ ok: true, deleted: objectKey });
    } catch (e) {
      console.error('❌ 删除 OSS 图片失败：', e.code || '-', e.message);
      return res.status(500).json({ error: 'Failed to delete object from OSS.' });
    }
  }));

  app.use((req, res) => {
    const isApi = req.path === '/api' || req.path.startsWith('/api/');
    if (isApi) return res.status(404).json({ error: 'Not Found' });
    res.status(404).type('html').send(`<!DOCTYPE html>
<html lang="zh">
  <head><meta charset="UTF-8" /><title>404 Not Found</title></head>
  <body><h1>404 Not Found</h1><p>请求的页面不存在。</p></body>
</html>`);
  });

  app.use((err, req, res, next) => {
    const requestId = crypto.randomUUID();
    const status = Number(err.status || err.statusCode) || 500;

    if (status >= 400 && status < 500) {
      console.error(`⚠️  请求错误 [requestId=${requestId}] code=${err.code || '-'} message=${err.message || err}`);
      if (res.headersSent) return next(err);
      const isApiPath = req.path === '/api' || req.path.startsWith('/api/');
      if (isApiPath) {
        return res.status(status).json({ error: 'Bad Request', requestId });
      }
      return res.status(status).type('html').send('<!DOCTYPE html>\n<html lang="zh"><head><meta charset="UTF-8" /><title>400 Bad Request</title></head><body><h1>400 Bad Request</h1></body></html>');
    }

    console.error(`❌ 未捕获异常 [requestId=${requestId}] code=${err.code || '-'} message=${err.message || err}`);
    if (res.headersSent) return next(err);

    const isApi = req.path === '/api' || req.path.startsWith('/api/');
    if (isApi) {
      return res.status(500).json({ error: 'Internal Server Error', requestId });
    }
    res.status(500).type('html').send(`<!DOCTYPE html>
<html lang="zh">
  <head><meta charset="UTF-8" /><title>500 Internal Server Error</title></head>
  <body><h1>500 Internal Server Error</h1><p>服务器内部错误，请稍后重试。</p></body>
</html>`);
  });

  return app;
}

module.exports = {
  createApp,
  escapeHtml,
  safeJsonForScript,
  safeEqual,
  isValidObjectKey,
  resolveCacheTtl,
  AUTH_SALT,
  MAX_OBJECT_KEY_LENGTH,
};
