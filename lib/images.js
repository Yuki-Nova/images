// lib/images.js — shared OSS image listing & URL building (app.js + build-static.js)
'use strict';

const path = require('path');

const publicBaseUrl = 'https://img.yukinova.top/';
const PROCESS_SUFFIX = '?x-oss-process=image/auto-orient,1/resize,w_600/quality,q_30/format,webp';

// OSS 同步图片处理（x-oss-process）对原图有硬上限：20 MiB（20971520 字节）。
// 超出上限的对象带任何处理参数都会返回 400 ImageTooLarge，不带参数取原图则正常。
const OSS_SYNC_PROCESS_MAX_BYTES = 20 * 1024 * 1024;

// 相册只收真正的图片：桶里同时放着 .json / .txt 等非图片对象，
// 之前它们也会被渲染成打不开的坏卡片。
const IMAGE_EXTENSIONS = new Set([
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'svg', 'heic', 'heif',
]);

function buildPublicUrl(objectName) {
  return objectName
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
    .replace(/^/, publicBaseUrl);
}

// 扩展名大小写不敏感；无扩展名 / 以点开头的隐藏对象一律不算图片
function hasImageExtension(objectName) {
  return IMAGE_EXTENSIONS.has(path.extname(objectName).slice(1).toLowerCase());
}

// 该体积的原图能否走 OSS 同步图片处理：超过上限返回 false；
// 体积未知（size 缺失 / 非数字 / NaN）时按「能处理」走 —— 现有绝大多数图片都能同步处理，
// 未知体积保持现状，万一真超限由前端的 @error 兜底回退原图。
function canSyncProcess(size) {
  return !(typeof size === 'number' && size > OSS_SYNC_PROCESS_MAX_BYTES);
}

// client = ali-oss instance (injected so both app.js and build-static.js share one impl)
async function listAllImages(client) {
  const images = [];
  let marker = null;

  do {
    const result = await client.list({ marker, 'max-keys': 1000 });
    const objects = result.objects || [];

    for (const obj of objects) {
      if (!obj || typeof obj.name !== 'string') continue;
      if (obj.name.endsWith('/')) continue; // 文件夹占位对象
      if (!hasImageExtension(obj.name)) continue;
      const originalUrl = buildPublicUrl(obj.name);
      // 超过 OSS 同步处理上限的原图，任何 x-oss-process 参数都会 400，
      // 直接用原图（不带查询串）当缩略图
      const thumbUrl = canSyncProcess(obj.size)
        ? originalUrl + PROCESS_SUFFIX
        : originalUrl;
      images.push({
        name: path.basename(obj.name),
        objectKey: obj.name,
        lastModified: obj.lastModified || null,
        url: originalUrl,
        thumbUrl,
      });
    }

    marker = result.nextMarker;
  } while (marker);

  images.sort((a, b) => {
    const timeA = a.lastModified ? Date.parse(a.lastModified) : 0;
    const timeB = b.lastModified ? Date.parse(b.lastModified) : 0;
    return timeB - timeA;
  });

  return images;
}

module.exports = {
  publicBaseUrl,
  PROCESS_SUFFIX,
  OSS_SYNC_PROCESS_MAX_BYTES,
  IMAGE_EXTENSIONS,
  buildPublicUrl,
  hasImageExtension,
  canSyncProcess,
  listAllImages,
};
