'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  publicBaseUrl,
  PROCESS_SUFFIX,
  OSS_SYNC_PROCESS_MAX_BYTES,
  IMAGE_EXTENSIONS,
  buildPublicUrl,
  hasImageExtension,
  canSyncProcess,
  listAllImages,
} = require('../lib/images');

test('buildPublicUrl 逐段编码，保留路径分隔符', () => {
  assert.equal(buildPublicUrl('a/b.jpg'), `${publicBaseUrl}a/b.jpg`);
  assert.equal(buildPublicUrl('相册/图片 1.jpg'),
    `${publicBaseUrl}%E7%9B%B8%E5%86%8C/%E5%9B%BE%E7%89%87%201.jpg`);
});

test('buildPublicUrl 对 emoji 与特殊字符编码，但不编码斜杠', () => {
  const url = buildPublicUrl('emoji/😀 图#1?.png');
  assert.ok(url.startsWith(publicBaseUrl));
  const rest = url.slice(publicBaseUrl.length);
  assert.equal(rest.split('/').length, 2); // 斜杠未被编码
  assert.equal(rest.split('/')[0], 'emoji');
  assert.equal(rest.split('/')[1], encodeURIComponent('😀 图#1?.png'));
  assert.ok(!rest.includes('😀'));
  assert.ok(!rest.includes('#'));
});

test('IMAGE_EXTENSIONS 涵盖要求的全部图片格式', () => {
  for (const ext of ['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'svg', 'heic', 'heif']) {
    assert.ok(IMAGE_EXTENSIONS.has(ext), ext);
    assert.ok(hasImageExtension(`x.${ext.toUpperCase()}`), `${ext} 大写应被接受`);
  }
});

test('hasImageExtension 拒绝非图片与无扩展名对象', () => {
  assert.equal(hasImageExtension('list.json'), false);
  assert.equal(hasImageExtension('notes.txt'), false);
  assert.equal(hasImageExtension('folder/sub/'), false);
  assert.equal(hasImageExtension('README'), false);
  assert.equal(hasImageExtension('.hidden'), false);
  assert.equal(hasImageExtension('a.JpEg'), true);
});

test('canSyncProcess：恰好等于上限可处理，超过上限不可处理，体积未知一律按可处理走', () => {
  assert.equal(OSS_SYNC_PROCESS_MAX_BYTES, 20971520, 'OSS 同步处理原图上限 = 20 MiB');
  assert.equal(canSyncProcess(OSS_SYNC_PROCESS_MAX_BYTES), true, '恰好等于上限仍可同步处理');
  assert.equal(canSyncProcess(OSS_SYNC_PROCESS_MAX_BYTES + 1), false, '超出上限不可同步处理');
  assert.equal(canSyncProcess(undefined), true, '体积未知按能处理走');
  assert.equal(canSyncProcess('5'), true, '非数字体积按能处理走');
  assert.equal(canSyncProcess(NaN), true, 'NaN 按能处理走');
});

function fakeClient(pages) {
  const calls = [];
  return {
    calls,
    async list(options) {
      calls.push(options);
      const page = pages[calls.length - 1];
      if (!page) throw new Error(`unexpected.list call #${calls.length}`);
      return page;
    },
  };
}

test('listAllImages 处理分页、跳过文件夹占位、按 lastModified 降序、过滤非图片', async () => {
  const client = fakeClient([
    {
      objects: [
        { name: 'album/', lastModified: '2026-01-05T00:00:00Z' }, // 文件夹占位
        { name: 'album/old.jpg', lastModified: '2020-01-01T00:00:00.000Z' },
        { name: 'album/config.json', lastModified: '2026-01-04T00:00:00Z' }, // 非图片
        { name: 'album/notes.txt', lastModified: '2026-01-04T00:00:00Z' }, // 非图片
      ],
      nextMarker: 'album/old.jpg',
    },
    {
      objects: [
        { name: 'album/newest.PNG', lastModified: '2026-02-01T00:00:00.000Z' },
        { name: 'album/mid.webp', lastModified: '2025-06-01T00:00:00.000Z', },
      ],
      nextMarker: null,
    },
  ]);

  const images = await listAllImages(client);

  assert.equal(client.calls.length, 2, '应根据 nextMarker 请求两页');
  assert.equal(client.calls[0]['max-keys'], 1000);
  assert.equal(client.calls[1].marker, 'album/old.jpg');

  assert.deepEqual(images.map((i) => i.objectKey), [
    'album/newest.PNG',
    'album/mid.webp',
    'album/old.jpg',
  ]);
  assert.equal(images.length, 3, '文件夹、.json、.txt 都应被排除');

  const first = images[0];
  assert.equal(first.name, 'newest.PNG');
  assert.equal(first.url, `${publicBaseUrl}album/newest.PNG`);
  assert.equal(first.thumbUrl, first.url + PROCESS_SUFFIX);
  assert.ok(first.thumbUrl.includes('resize,w_600'));
});

test('listAllImages 按体积区分：超 OSS 同步处理上限的对象用原图当缩略图', async () => {
  const client = fakeClient([{
    objects: [
      // 恰好等于上限：仍可同步处理
      { name: 'big/exact.jpg', size: OSS_SYNC_PROCESS_MAX_BYTES, lastModified: '2026-03-01T00:00:00.000Z' },
      // 超出上限：任何 x-oss-process 参数都会 400 ImageTooLarge
      { name: 'big/over.jpg', size: OSS_SYNC_PROCESS_MAX_BYTES + 1, lastModified: '2026-02-01T00:00:00.000Z' },
      // 不带 size 字段：体积未知按能处理走
      { name: 'small/no-size.jpg', lastModified: '2026-01-01T00:00:00.000Z' },
    ],
    nextMarker: null,
  }]);

  const images = await listAllImages(client);
  assert.equal(images.length, 3);
  const byKey = new Map(images.map((i) => [i.objectKey, i]));

  const exact = byKey.get('big/exact.jpg');
  assert.equal(exact.url, `${publicBaseUrl}big/exact.jpg`, 'url 照常走 buildPublicUrl');
  assert.equal(exact.thumbUrl, exact.url + PROCESS_SUFFIX, '恰好等于上限仍拼处理参数');

  const over = byKey.get('big/over.jpg');
  assert.equal(over.url, `${publicBaseUrl}big/over.jpg`, 'url 照常走 buildPublicUrl');
  assert.equal(over.thumbUrl, over.url, '超限对象直接用原图当缩略图');
  assert.ok(!over.thumbUrl.includes('x-oss-process'), '超限对象的缩略图不得带处理参数');

  const noSize = byKey.get('small/no-size.jpg');
  assert.equal(noSize.url, `${publicBaseUrl}small/no-size.jpg`, 'url 照常走 buildPublicUrl');
  assert.equal(noSize.thumbUrl, noSize.url + PROCESS_SUFFIX, '体积未知按能处理走');
});

test('listAllImages 容忍缺字段与无时间戳的对象', async () => {
  const client = fakeClient([{ objects: [{ name: 'a/无时间.png' }, {}], nextMarker: null }]);
  const images = await listAllImages(client);
  assert.equal(images.length, 1);
  assert.equal(images[0].lastModified, null);
  assert.equal(images[0].name, '无时间.png');
});

test('listAllImages 空桶返回空数组', async () => {
  const client = fakeClient([{ objects: [], nextMarker: null }]);
  assert.deepEqual(await listAllImages(client), []);
});
