// lib/images.js — shared OSS image listing & URL building (app.js + build-static.js)
'use strict';

const path = require('path');

const publicBaseUrl = 'https://img.yukinova.top/';
const PROCESS_SUFFIX = '?x-oss-process=image/auto-orient,1/resize,w_600/quality,q_30/format,webp';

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
      images.push({
        name: path.basename(obj.name),
        objectKey: obj.name,
        lastModified: obj.lastModified || null,
        url: originalUrl,
        thumbUrl: originalUrl + PROCESS_SUFFIX,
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
  IMAGE_EXTENSIONS,
  buildPublicUrl,
  hasImageExtension,
  listAllImages,
};
