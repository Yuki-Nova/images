'use strict';

// 专门守护 writeCategories 的原子写：临时文件 + rename，失败不留残留、不破坏原文件。
// 注意：lib/app.js 用的是 require('fs/promises')，与 require('fs').promises 是同一对象，
// 所以这里把 spy / monkeypatch 挂在 require('fs').promises 上即可生效。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createApp } = require('../lib/app');

const fsp = require('fs').promises;
const REAL = {
  writeFile: fsp.writeFile,
  rename: fsp.rename,
  unlink: fsp.unlink,
};

function restoreAll() {
  fsp.writeFile = REAL.writeFile;
  fsp.rename = REAL.rename;
  fsp.unlink = REAL.unlink;
}

function tempCategoriesPath(initialContent) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gallery-atomic-'));
  const file = path.join(dir, 'categories.json');
  if (initialContent !== undefined) fs.writeFileSync(file, initialContent, 'utf8');
  return { dir, file };
}

function listTmpFiles(dir) {
  return fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
}

function fakeClient() {
  return {
    async list() {
      return {
        objects: [{ name: 'album/a.jpg', lastModified: '2026-01-01T00:00:00.000Z' }],
        nextMarker: null,
      };
    },
    async delete() {
      return {};
    },
  };
}

async function withServer(app, fn) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function login(origin, password = 'secret-pw') {
  const res = await fetch(`${origin}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  const { token } = await res.json();
  return token;
}

function putCategories(origin, token, payload) {
  return fetch(`${origin}/api/categories`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Auth-Token': token },
    body: JSON.stringify({ categories: payload }),
  });
}

test('原子写 (a)：成功路径 rename 恰好一次，源与目标同目录且不同名，无 .tmp 残留', async () => {
  const { dir, file } = tempCategoriesPath('{"OLD":"旧"}\n');
  const app = createApp({
    client: fakeClient(),
    categoriesPath: file,
    adminPassword: 'secret-pw',
    cacheTtlMs: 1000,
  });

  const renameCalls = [];
  fsp.rename = async (from, to) => {
    renameCalls.push({ from, to });
    return REAL.rename(from, to);
  };

  try {
    await withServer(app, async (origin) => {
      const token = await login(origin);
      const res = await putCategories(origin, token, { 'album/a.jpg': '风景' });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true, count: 1 });
    });

    assert.equal(renameCalls.length, 1, 'rename 必须恰好调用 1 次');
    const [{ from, to }] = renameCalls;
    assert.equal(to, file, 'rename 的目标必须是 categories.json');
    assert.notEqual(path.resolve(from), path.resolve(to), '源路径不能等于目标路径（否则不是原子写）');
    assert.equal(path.dirname(path.resolve(from)), path.dirname(path.resolve(to)), '临时文件必须与目标同目录');
    assert.ok(from.endsWith('.tmp'), `临时文件应带 .tmp 后缀，实际: ${from}`);
    assert.deepEqual(listTmpFiles(dir), [], '不应有 .tmp 残留');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { 'album/a.jpg': '风景' },
      '目标文件内容应为新内容');
  } finally {
    restoreAll();
  }
});

test('原子写 (b)：rename 抛错时返回 500，原文件逐字节不变，无 .tmp 残留', async () => {
  const original = '{\n  "album/keep.jpg": "保留"\n}\n';
  const { dir, file } = tempCategoriesPath(original);

  const app = createApp({
    client: fakeClient(),
    categoriesPath: file,
    adminPassword: 'secret-pw',
    cacheTtlMs: 1000,
  });

  const before = fs.readFileSync(file);

  let writeFileCalls = 0;
  fsp.writeFile = async (...args) => {
    writeFileCalls += 1;
    return REAL.writeFile(...args); // 临时文件真实写成功，失败点放在 rename
  };
  fsp.rename = async () => {
    throw Object.assign(new Error('EXDEV: simulated rename failure'), { code: 'EXDEV' });
  };

  try {
    await withServer(app, async (origin) => {
      const token = await login(origin);
      const res = await putCategories(origin, token, { 'album/a.jpg': '新分类' });
      assert.equal(res.status, 500);
      assert.deepEqual(await res.json(), { error: 'Failed to write categories.' });
    });

    assert.equal(writeFileCalls, 1, '应写的是临时文件（writeFile 被调用一次）');
    assert.ok(fs.readFileSync(file).equals(before), '原文件必须逐字节不变');
    assert.equal(fs.readFileSync(file, 'utf8'), original, '原文件内容不应被截断或改写');
    assert.deepEqual(listTmpFiles(dir), [], 'rename 失败后临时文件必须被清理');
  } finally {
    restoreAll();
  }
});

test('原子写 (c)：writeFile 抛错时返回 500，原文件不变，无 .tmp 残留', async () => {
  const original = '{"album/keep.jpg":"保留"}\n';
  const { dir, file } = tempCategoriesPath(original);

  const app = createApp({
    client: fakeClient(),
    categoriesPath: file,
    adminPassword: 'secret-pw',
    cacheTtlMs: 1000,
  });

  const before = fs.readFileSync(file);

  let renameCalls = 0;
  fsp.writeFile = async () => {
    throw Object.assign(new Error('ENOSPC: simulated write failure'), { code: 'ENOSPC' });
  };
  fsp.rename = async (...args) => {
    renameCalls += 1;
    return REAL.rename(...args);
  };

  try {
    await withServer(app, async (origin) => {
      const token = await login(origin);
      const res = await putCategories(origin, token, { 'album/a.jpg': '新分类' });
      assert.equal(res.status, 500);
      assert.deepEqual(await res.json(), { error: 'Failed to write categories.' });
    });

    assert.equal(renameCalls, 0, '写临时文件失败时不应尝试 rename');
    assert.ok(fs.readFileSync(file).equals(before), '原文件必须逐字节不变');
    assert.deepEqual(listTmpFiles(dir), [], '不应有 .tmp 残留');
  } finally {
    restoreAll();
  }
});

test('原子写 (d)：DELETE 修剪分类时同样走原子写，无 .tmp 残留', async () => {
  const { dir, file } = tempCategoriesPath(JSON.stringify({
    'album/a.jpg': '',
    'album/keep.jpg': '保留',
  }, null, 2) + '\n');

  const app = createApp({
    client: fakeClient(),
    categoriesPath: file,
    adminPassword: 'secret-pw',
    cacheTtlMs: 60_000,
  });

  const renameCalls = [];
  fsp.rename = async (from, to) => {
    renameCalls.push({ from, to });
    return REAL.rename(from, to);
  };

  try {
    await withServer(app, async (origin) => {
      const token = await login(origin);
      const res = await fetch(`${origin}/api/images`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', 'X-Auth-Token': token },
        body: JSON.stringify({ objectKey: 'album/a.jpg' }),
      });
      assert.equal(res.status, 200);
    });

    assert.equal(renameCalls.length, 1, 'DELETE 路径也应走一次 rename');
    assert.notEqual(path.resolve(renameCalls[0].from), path.resolve(renameCalls[0].to));
    assert.deepEqual(listTmpFiles(dir), []);
    const written = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(written, { 'album/keep.jpg': '保留' });
  } finally {
    restoreAll();
  }
});
