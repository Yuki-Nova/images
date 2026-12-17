'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { createApp } = require('../lib/app');
const { PROCESS_SUFFIX, OSS_SYNC_PROCESS_MAX_BYTES } = require('../lib/images');

// 所有 categories 写入都落在临时目录，绝不碰仓库里的 categories.json
function tempCategoriesPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gallery-test-'));
  return path.join(dir, 'categories.json');
}

function fakeOssClient({ pages, onDelete } = {}) {
  const state = { listCalls: 0, deleted: [] };
  const pageList = pages || [{
    objects: [
      { name: 'album/', lastModified: '2026-01-01T00:00:00Z' },
      { name: 'album/一 张图.jpg', lastModified: '2026-01-02T00:00:00.000Z' },
      { name: 'album/other.png', lastModified: '2026-01-03T00:00:00.000Z' },
      { name: 'album/ignore.json', lastModified: '2026-01-04T00:00:00.000Z' },
    ],
    nextMarker: null,
  }];

  return {
    state,
    async list(options) {
      state.listCalls += 1;
      const page = pageList[Math.min(state.listCalls - 1, pageList.length - 1)];
      return page;
    },
    async delete(objectKey) {
      state.deleted.push(objectKey);
      if (onDelete) return onDelete(objectKey);
      return {};
    },
  };
}

async function startServer(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function withServer(app, fn) {
  const srv = await startServer(app);
  try {
    return await fn(srv);
  } finally {
    await srv.close();
  }
}

const jsonHeaders = (extra = {}) => ({ 'Content-Type': 'application/json', ...extra });

test('GET / 渲染出 #gallery-data 数据岛，且只含图片', async () => {
  const client = fakeOssClient();
  const app = createApp({
    client,
    categoriesPath: tempCategoriesPath(),
    adminPassword: 'pw',
    cacheTtlMs: 1000,
  });

  await withServer(app, async ({ origin }) => {
    const res = await fetch(`${origin}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/html/);

    const html = await res.text();
    const match = html.match(/<script id="gallery-data" type="application\/json">([\s\S]*?)<\/script>/);
    assert.ok(match, '页面应包含 #gallery-data 数据岛');

    const data = JSON.parse(match[1]);
    assert.deepEqual(data.map((d) => d.key), ['album/other.png', 'album/一 张图.jpg']);
    assert.equal(data[0].thumb, data[0].url + PROCESS_SUFFIX);

    const categoriesIsland = html.match(/<script id="initial-categories" type="application\/json">([\s\S]*?)<\/script>/);
    assert.ok(categoriesIsland, '分类岛仍随页面输出');
    assert.deepEqual(JSON.parse(categoriesIsland[1]), {}, 'categories.json 不存在时为空对象');
  });
});

test('GET /api/images 响应形状保持不变', async () => {
  const client = fakeOssClient();
  const categoriesPath = tempCategoriesPath();
  await fsp.writeFile(categoriesPath, JSON.stringify({ 'album/other.png': '' }), 'utf8');

  const app = createApp({ client, categoriesPath, adminPassword: '', cacheTtlMs: 1000 });

  await withServer(app, async ({ origin }) => {
    const res = await fetch(`${origin}/api/images`);
    assert.equal(res.status, 200);
    const body = await res.json();

    assert.equal(body.ok, true);
    assert.ok(Array.isArray(body.images));
    assert.equal(body.images.length, 2);
    assert.deepEqual(Object.keys(body.images[0]).sort(), ['category', 'key', 'name', 'thumb', 'time', 'url']);
    assert.equal(body.images[0].key, 'album/other.png');
    assert.equal(body.images[0].name, 'other.png');
    assert.equal(body.images[0].thumb, body.images[0].url + PROCESS_SUFFIX);
    assert.equal(body.images[0].category, '未分类', '空字符串分类回落为未分类');
    assert.deepEqual(body.categories, { 'album/other.png': '' });
  });
});

test('GET / 与 GET /api/images 共享同一份缓存', async () => {
  const client = fakeOssClient();
  const app = createApp({
    client,
    categoriesPath: tempCategoriesPath(),
    adminPassword: '',
    cacheTtlMs: 60_000,
  });

  await withServer(app, async ({ origin }) => {
    await (await fetch(`${origin}/`)).text();
    await (await fetch(`${origin}/api/images`)).json();
    assert.equal(client.state.listCalls, 1, 'TTL 内两次请求只应列举一次');
  });
});

// 超 OSS 同步处理上限（20 MiB）的原图，任何 x-oss-process 参数都会 400 ImageTooLarge
function oversizedPages() {
  return [{
    objects: [
      { name: 'album/huge.jpg', size: OSS_SYNC_PROCESS_MAX_BYTES + 1, lastModified: '2026-02-01T00:00:00.000Z' },
      { name: 'album/small.jpg', size: 12345, lastModified: '2026-01-01T00:00:00.000Z' },
    ],
    nextMarker: null,
  }];
}

test('GET /api/images：超限对象缩略图为原图，字段集合保持不变', async () => {
  const app = createApp({
    client: fakeOssClient({ pages: oversizedPages() }),
    categoriesPath: tempCategoriesPath(),
    adminPassword: '',
    cacheTtlMs: 1000,
  });

  await withServer(app, async ({ origin }) => {
    const res = await fetch(`${origin}/api/images`);
    assert.equal(res.status, 200);
    const body = await res.json();

    assert.equal(body.images.length, 2);
    for (const img of body.images) {
      assert.deepEqual(Object.keys(img).sort(), ['category', 'key', 'name', 'thumb', 'time', 'url'],
        '响应字段集合不得新增');
    }

    const huge = body.images.find((i) => i.key === 'album/huge.jpg');
    const small = body.images.find((i) => i.key === 'album/small.jpg');
    assert.ok(huge && small, '两类对象都应返回');

    assert.equal(huge.thumb, huge.url, '超限对象直接用原图当缩略图');
    assert.ok(!huge.thumb.includes('x-oss-process'), '超限对象不得带处理参数');
    assert.equal(small.thumb, small.url + PROCESS_SUFFIX, '正常对象仍拼处理参数');
  });
});

test('GET /：数据岛里超限对象 thumb 为原图，正常对象仍带处理参数', async () => {
  const app = createApp({
    client: fakeOssClient({ pages: oversizedPages() }),
    categoriesPath: tempCategoriesPath(),
    adminPassword: '',
    cacheTtlMs: 1000,
  });

  await withServer(app, async ({ origin }) => {
    const res = await fetch(`${origin}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    const match = html.match(/<script id="gallery-data" type="application\/json">([\s\S]*?)<\/script>/);
    assert.ok(match, '页面应包含 #gallery-data 数据岛');
    const data = JSON.parse(match[1]);

    const huge = data.find((d) => d.key === 'album/huge.jpg');
    const small = data.find((d) => d.key === 'album/small.jpg');
    assert.ok(huge && small, '两类对象都应渲染进数据岛');

    assert.equal(huge.thumb, huge.url, '超限对象直接用原图当缩略图');
    assert.ok(!huge.thumb.includes('x-oss-process'), '超限对象不得带处理参数');
    assert.equal(small.thumb, small.url + PROCESS_SUFFIX, '正常对象仍拼处理参数');
    assert.ok(small.thumb.includes('x-oss-process'));
  });
});

test('登录三态：未配置 503 / 错密码 401 / 对密码 200 且 token 可用', async () => {
  const noAuthApp = createApp({
    client: fakeOssClient(),
    categoriesPath: tempCategoriesPath(),
    adminPassword: '',
  });
  await withServer(noAuthApp, async ({ origin }) => {
    const res = await fetch(`${origin}/api/auth/login`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ password: 'anything' }),
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.match(body.error, /auth not configured/);
  });

  const client = fakeOssClient();
  const categoriesPath = tempCategoriesPath();
  const app = createApp({ client, categoriesPath, adminPassword: 'secret-pw', cacheTtlMs: 1000 });

  await withServer(app, async ({ origin }) => {
    const bad = await fetch(`${origin}/api/auth/login`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ password: 'nope' }),
    });
    assert.equal(bad.status, 401);

    const empty = await fetch(`${origin}/api/auth/login`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({}),
    });
    assert.equal(empty.status, 401, '缺 password 不应崩溃，也不应通过');

    const ok = await fetch(`${origin}/api/auth/login`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ password: 'secret-pw' }),
    });
    assert.equal(ok.status, 200);
    const { token } = await ok.json();
    assert.match(token, /^web_[0-9a-f]{48}$/, 'token 格式必须与既有方案一致');

    // token 作为 X-Auth-Token
    const viaHeader = await fetch(`${origin}/api/categories`, {
      method: 'PUT',
      headers: jsonHeaders({ 'X-Auth-Token': token }),
      body: JSON.stringify({ categories: { 'album/other.png': '风景' } }),
    });
    assert.equal(viaHeader.status, 200);
    assert.equal((await viaHeader.json()).count, 1);

    // token 作为 ?token=
    const viaQuery = await fetch(`${origin}/api/categories?token=${token}`, {
      method: 'PUT',
      headers: jsonHeaders(),
      body: JSON.stringify({ categories: { 'album/other.png': '风景' } }),
    });
    assert.equal(viaQuery.status, 200);
  });
});

test('PUT /api/categories：无 token 401、非法载荷 400、成功则原子落盘', async () => {
  const categoriesPath = tempCategoriesPath();
  const app = createApp({
    client: fakeOssClient(),
    categoriesPath,
    adminPassword: 'secret-pw',
    cacheTtlMs: 1000,
  });

  await withServer(app, async ({ origin }) => {
    const tokenRes = await fetch(`${origin}/api/auth/login`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ password: 'secret-pw' }),
    });
    const { token } = await tokenRes.json();

    const noToken = await fetch(`${origin}/api/categories`, {
      method: 'PUT',
      headers: jsonHeaders(),
      body: JSON.stringify({ categories: { a: 'b' } }),
    });
    assert.equal(noToken.status, 401);

    const wrongToken = await fetch(`${origin}/api/categories`, {
      method: 'PUT',
      headers: jsonHeaders({ 'X-Auth-Token': `${token}x` }),
      body: JSON.stringify({ categories: { a: 'b' } }),
    });
    assert.equal(wrongToken.status, 401);

    for (const bad of [
      JSON.stringify({ categories: ['not', 'object'] }),
      JSON.stringify({ categories: { key: 42 } }),
      JSON.stringify('scalar'),
    ]) {
      const res = await fetch(`${origin}/api/categories`, {
        method: 'PUT',
        headers: jsonHeaders({ 'X-Auth-Token': token }),
        body: bad,
      });
      assert.equal(res.status, 400, `载荷应被拒绝: ${bad}`);
    }

    const ok = await fetch(`${origin}/api/categories`, {
      method: 'PUT',
      headers: jsonHeaders({ 'X-Auth-Token': token }),
      body: JSON.stringify({ categories: { 'album/other.png': '风景', 'album/一 张图.jpg': '' } }),
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, count: 2 });

    const written = JSON.parse(await fsp.readFile(categoriesPath, 'utf8'));
    assert.deepEqual(written, { 'album/other.png': '风景', 'album/一 张图.jpg': '' });

    const dirFiles = await fsp.readdir(path.dirname(categoriesPath));
    assert.deepEqual(dirFiles, ['categories.json'], '原子写的临时文件不应残留');
  });
});

test('DELETE /api/images：无 token 401 / 有 token 200 / 修剪分类（含空字符串）/ 失效缓存', async () => {
  const categoriesPath = tempCategoriesPath();
  await fsp.writeFile(categoriesPath, JSON.stringify({
    'album/other.png': '',           // 空字符串分类：旧的真值判断会漏删
    'album/一 张图.jpg': '风景',
    'album/keep.jpg': '保留',
  }), 'utf8');

  const client = fakeOssClient();
  const app = createApp({ client, categoriesPath, adminPassword: 'secret-pw', cacheTtlMs: 60_000 });

  await withServer(app, async ({ origin }) => {
    const noToken = await fetch(`${origin}/api/images`, {
      method: 'DELETE',
      headers: jsonHeaders(),
      body: JSON.stringify({ objectKey: 'album/other.png' }),
    });
    assert.equal(noToken.status, 401);

    const tokenRes = await fetch(`${origin}/api/auth/login`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ password: 'secret-pw' }),
    });
    const { token } = await tokenRes.json();

    // 先填充缓存
    await (await fetch(`${origin}/api/images`)).json();
    assert.equal(client.state.listCalls, 1);

    const ok = await fetch(`${origin}/api/images`, {
      method: 'DELETE',
      headers: jsonHeaders({ 'X-Auth-Token': token }),
      body: JSON.stringify({ objectKey: 'album/other.png' }),
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, deleted: 'album/other.png' });
    assert.deepEqual(client.state.deleted, ['album/other.png']);

    const written = JSON.parse(await fsp.readFile(categoriesPath, 'utf8'));
    assert.equal(Object.prototype.hasOwnProperty.call(written, 'album/other.png'), false,
      '空字符串分类的键必须被删除');
    assert.equal(written['album/一 张图.jpg'], '风景');
    assert.equal(written['album/keep.jpg'], '保留');

    await (await fetch(`${origin}/api/images`)).json();
    assert.equal(client.state.listCalls, 2, '删除成功后缓存应被失效，下一次请求重新列举');
  });
});

test('DELETE /api/images 的 objectKey 校验：空值/超长/控制字符 → 400', async (t) => {
  t.mock.method(console, 'log', () => {}); // 边界用例会打印 1024 字符的 key，测试里静音
  const client = fakeOssClient();
  const app = createApp({
    client,
    categoriesPath: tempCategoriesPath(),
    adminPassword: 'secret-pw',
    cacheTtlMs: 1000,
  });

  await withServer(app, async ({ origin }) => {
    const tokenRes = await fetch(`${origin}/api/auth/login`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ password: 'secret-pw' }),
    });
    const { token } = await tokenRes.json();

    const cases = [
      {},
      { objectKey: '' },
      { objectKey: 123 },
      { objectKey: 'a'.repeat(1025) },
      { objectKey: 'bad\nkey.jpg' },
      { objectKey: 'bad\u0000key.jpg' },
    ];
    for (const body of cases) {
      const res = await fetch(`${origin}/api/images`, {
        method: 'DELETE',
        headers: jsonHeaders({ 'X-Auth-Token': token }),
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 400, `应拒绝: ${JSON.stringify(body).slice(0, 40)}`);
    }

    const edge = await fetch(`${origin}/api/images`, {
      method: 'DELETE',
      headers: jsonHeaders({ 'X-Auth-Token': token }),
      body: JSON.stringify({ objectKey: 'a'.repeat(1024) }),
    });
    assert.equal(edge.status, 200, '1024 长度应允许');
    assert.equal(client.state.deleted.length, 1);
  });
});

test('404：/api/* 返回 JSON，非 API 返回 HTML', async () => {
  const app = createApp({
    client: fakeOssClient(),
    categoriesPath: tempCategoriesPath(),
    adminPassword: '',
  });

  await withServer(app, async ({ origin }) => {
    const api = await fetch(`${origin}/api/nope`);
    assert.equal(api.status, 404);
    assert.match(api.headers.get('content-type') || '', /application\/json/);
    assert.deepEqual(await api.json(), { error: 'Not Found' });

    const page = await fetch(`${origin}/nope`);
    assert.equal(page.status, 404);
    assert.match(page.headers.get('content-type') || '', /text\/html/);
    assert.match(await page.text(), /404 Not Found/);
  });
});

test('/api/* 未捕获异常返回 JSON 500 + requestId，不泄漏堆栈', async () => {
  const categoriesPath = tempCategoriesPath();
  await fsp.writeFile(categoriesPath, '{ this is not json', 'utf8');
  const app = createApp({
    client: fakeOssClient(),
    categoriesPath,
    adminPassword: '',
    cacheTtlMs: 1000,
  });

  await withServer(app, async ({ origin }) => {
    const res = await fetch(`${origin}/api/categories`);
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.error, 'Internal Server Error');
    assert.match(body.requestId, /^[0-9a-f-]{36}$/);
    assert.equal(body.stack, undefined);
    assert.ok(!JSON.stringify(body).includes('this is not json'));
  });
});

test('GET / 出错时错误信息被 HTML 转义', async () => {
  const client = fakeOssClient();
  client.list = async () => {
    throw Object.assign(new Error('<script>alert(1)</script>'), { code: 'AccessDenied' });
  };
  const app = createApp({ client, categoriesPath: tempCategoriesPath(), adminPassword: '' });

  await withServer(app, async ({ origin }) => {
    const res = await fetch(`${origin}/`);
    assert.equal(res.status, 500);
    const html = await res.text();
    assert.ok(!html.includes('<script>alert(1)</script>'), '原始标签不能出现在页面里');
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), '应被转义');
  });
});

test('CORS 与 OPTIONS 预检保持不变', async () => {
  const app = createApp({ client: fakeOssClient(), categoriesPath: tempCategoriesPath(), adminPassword: '' });

  await withServer(app, async ({ origin }) => {
    const res = await fetch(`${origin}/api/images`, { method: 'OPTIONS' });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.match(res.headers.get('access-control-allow-headers') || '', /X-Auth-Token/);
    assert.match(res.headers.get('access-control-allow-methods') || '', /DELETE/);
  });
});

test('/assets 静态资源仍可用', async () => {
  const app = createApp({ client: fakeOssClient(), categoriesPath: tempCategoriesPath(), adminPassword: '' });
  await withServer(app, async ({ origin }) => {
    const res = await fetch(`${origin}/assets/js/gallery.js`);
    assert.equal(res.status, 200);
    assert.ok((await res.text()).length > 0);
  });
});

test('createApp 拒绝没有 list() 的 client', () => {
  assert.throws(() => createApp({ client: {}, adminPassword: '' }), TypeError);
});

test('PATCH /api/categories：增量更新与删除单条分类，且防 </script> XSS 逃逸', async () => {
  const categoriesPath = tempCategoriesPath();
  await fsp.writeFile(categoriesPath, JSON.stringify({ 'album/keep.jpg': '保留' }), 'utf8');
  const client = fakeOssClient();
  const app = createApp({ client, categoriesPath, adminPassword: 'secret-pw', cacheTtlMs: 1000 });

  await withServer(app, async ({ origin }) => {
    const tokenRes = await fetch(`${origin}/api/auth/login`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ password: 'secret-pw' }),
    });
    const { token } = await tokenRes.json();

    const p1 = await fetch(`${origin}/api/categories`, {
      method: 'PATCH',
      headers: jsonHeaders({ 'X-Auth-Token': token }),
      body: JSON.stringify({ key: 'album/other.png', category: '</script><script>alert(1)</script>' }),
    });
    assert.equal(p1.status, 200);

    const written = JSON.parse(await fsp.readFile(categoriesPath, 'utf8'));
    assert.equal(written['album/keep.jpg'], '保留');
    assert.equal(written['album/other.png'], '</script><script>alert(1)</script>');

    const htmlRes = await fetch(`${origin}/`);
    const html = await htmlRes.text();
    assert.ok(!html.includes('</script><script>alert(1)</script>'), '内联 JSON 必须转义 </script>');

    const p2 = await fetch(`${origin}/api/categories`, {
      method: 'PATCH',
      headers: jsonHeaders({ 'X-Auth-Token': token }),
      body: JSON.stringify({ key: 'album/other.png', category: '未分类' }),
    });
    assert.equal(p2.status, 200);
    const written2 = JSON.parse(await fsp.readFile(categoriesPath, 'utf8'));
    assert.equal(written2['album/other.png'], undefined);
  });
});
