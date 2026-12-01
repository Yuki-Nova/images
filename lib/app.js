// lib/app.js — 构造 Express 应用（不 listen、不读 .env、不 process.exit）
// 入口 app.js 负责加载 .env / 校验配置 / 建 OSS client / 探测 / 监听 3000。
'use strict';

const express = require('express');
const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { listAllImages } = require('./images');
const { createListingCache, DEFAULT_TTL_MS } = require('./listing-cache');

const VIEWS_DIR = path.join(__dirname, '..', 'views');
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const DEFAULT_CATEGORIES_PATH = path.join(__dirname, '..', 'categories.json');

const AUTH_SALT = '_SALT_GALLERY_V1';
const MAX_OBJECT_KEY_LENGTH = 1024;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// 常量时间比较：先各自 sha256 再比，长度不泄漏、timingSafeEqual 也不因长度不等抛错
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function isValidObjectKey(objectKey) {
  return typeof objectKey === 'string'
    && objectKey.length > 0
    && objectKey.length <= MAX_OBJECT_KEY_LENGTH
    && !CONTROL_CHARS.test(objectKey);
}

function resolveCacheTtl(cacheTtlMs) {
  if (cacheTtlMs !== undefined && cacheTtlMs !== null) return cacheTtlMs;
  const fromEnv = Number(process.env.LIST_CACHE_TTL_MS);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_TTL_MS;
}

// Express 4 不会自动接住 async 处理器的 rejection，这里显式转交 next(err)
function asyncRoute(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

/**
 * @param {object} options
 * @param {object} options.client          ali-oss 实例（或其等价假实现）
 * @param {string} [options.categoriesPath] categories.json 路径
 * @param {string} [options.adminPassword]  管理密码，空字符串表示未配置（fail-closed）
 * @param {number} [options.cacheTtlMs]     图片清单缓存 TTL（毫秒）
 * @returns {import('express').Express}
 */
function createApp({ client, categoriesPath, adminPassword = '', cacheTtlMs } = {}) {
  if (!client || typeof client.list !== 'function') {
    throw new TypeError('createApp: client must implement list()');
  }
  if (typeof client.delete !== 'function') {
    // 删除接口需要 delete()，但列表/页面不依赖；缺了只在调用时失败，这里仅提醒
    console.warn('⚠️  createApp: client 未实现 delete()，DELETE /api/images 将不可用');
  }

  const categoriesFile = categoriesPath || DEFAULT_CATEGORIES_PATH;
  const ttlMs = resolveCacheTtl(cacheTtlMs);
  const listingCache = createListingCache({ list: () => listAllImages(client), ttlMs });

  const hasAuth = () => !!adminPassword;
  const sessionToken = () => 'web_' + crypto.createHash('sha256').update(adminPassword + AUTH_SALT).digest('hex').slice(0, 48);

  // fail-closed：未配置 ADMIN_PASSWORD 时一律判为无权限
  function tokenValid(req) {
    if (!hasAuth()) return false;
    const expected = sessionToken();
    const header = req.headers['x-auth-token'];
    const query = req.query && req.query.token;
    return (typeof header === 'string' && safeEqual(header, expected))
      || (typeof query === 'string' && safeEqual(query, expected));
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

  // 原子写：先落临时文件再 rename，避免中途崩溃留下被截断的 categories.json
  async function writeCategories(categories) {
    const payload = `${JSON.stringify(categories, null, 2)}\n`;
    const tmpPath = path.join(
      path.dirname(categoriesFile),
      `.${path.basename(categoriesFile)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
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
  app.use(express.json({ limit: '1mb' }));

  // CORS 支持
  app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, X-Auth-Token');
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(200);
    next();
  });

  app.use('/assets', express.static(PUBLIC_DIR));

  app.get('/', asyncRoute(async (req, res) => {
    try {
      const images = await listingCache.get();
      const categories = await readCategories();
      res.render('index', { images, initialCategories: categories });
    } catch (e) {
      console.error('❌ 获取 OSS 列表失败：', e.code || '-', e.message);
      const details = {
        code: e.code,
        status: e.status,
        requestId: e.requestId,
        message: e.message,
      };
      const body = JSON.stringify(details, null, 2);
      res.status(500).send(`<!DOCTYPE html>
<html lang="zh">
  <head>
    <meta charset="UTF-8" />
    <title>Failed to load images</title>
    <style>body{font-family:Arial, sans-serif;padding:20px;background:#f5f5f5;}pre{background:#fff;padding:12px;border-radius:6px;}</style>
  </head>
  <body>
    <h1>Failed to load images</h1>
    <p>OSS 访问失败，详情如下：</p>
    <pre>${escapeHtml(body)}</pre>
  </body>
</html>`);
    }
  }));

  app.post('/api/auth/login', (req, res) => {
    if (!hasAuth()) {
      return res.status(503).json({ error: 'auth not configured on server (ADMIN_PASSWORD missing); write API disabled' });
    }
    const { password } = req.body || {};
    if (safeEqual(password, adminPassword)) return res.json({ token: sessionToken() });
    return res.status(401).json({ error: '密码错误' });
  });

  // 读取失败（含 categories.json 语法错误）交给全局错误处理器 → JSON 500 + requestId
  app.get('/api/categories', asyncRoute(async (req, res) => {
    const categories = await readCategories();
    res.json({ categories });
  }));

  app.put('/api/categories', asyncRoute(async (req, res) => {
    if (!hasAuth()) {
      // fail-closed：没有密码就不提供写能力，而不是无条件放行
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

  // 实时获取 OSS 全部图片列表 + 当前分类（清单走缓存）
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
      return res.json({ ok: true, images: merged, categories });
    } catch (e) {
      console.error('❌ 获取 OSS 实时图片失败：', e.code || '-', e.message);
      return res.status(500).json({ error: 'Failed to list images from OSS.' });
    }
  }));

  // 在线删除 OSS 图片（需要管理员鉴权）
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

      // 删除成功后立即失效清单缓存，避免后续请求继续吐出已删对象
      listingCache.invalidate();

      // 同步从 categories.json 中移除（空字符串分类同样要清掉，不能用真值判断）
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

  // 404：API 走 JSON，其余返回简单 HTML
  app.use((req, res) => {
    const isApi = req.path === '/api' || req.path.startsWith('/api/');
    if (isApi) return res.status(404).json({ error: 'Not Found' });
    res.status(404).type('html').send(`<!DOCTYPE html>
<html lang="zh">
  <head><meta charset="UTF-8" /><title>404 Not Found</title></head>
  <body><h1>404 Not Found</h1><p>请求的页面不存在。</p></body>
</html>`);
  });

  // 全局错误处理：不向响应泄漏堆栈，只回 requestId 供日志对照
  app.use((err, req, res, next) => {
    const requestId = crypto.randomUUID();
    const status = Number(err.status || err.statusCode) || 500;

    // express.json 解析失败等客户端错误保持 4xx，不要被吞成 500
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
  safeEqual,
  isValidObjectKey,
  resolveCacheTtl,
  AUTH_SALT,
  MAX_OBJECT_KEY_LENGTH,
};
