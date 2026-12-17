// scripts/build-static.js
require('dotenv').config();
const path = require('path');
const fs = require('fs');
const OSS = require('ali-oss');
const ejs = require('ejs');
const { listAllImages } = require('../lib/images');
const { safeJsonForScript } = require('../lib/app');

const requiredEnv = ['OSS_REGION', 'OSS_ACCESS_KEY_ID', 'OSS_ACCESS_KEY_SECRET', 'OSS_BUCKET'];
const missingEnv = requiredEnv.filter((k) => !process.env[k]);
if (missingEnv.length > 0) {
  console.error('❌ 缺少 OSS 环境变量：', missingEnv.join(', '));
  process.exit(1);
}

const client = new OSS({
  region: process.env.OSS_REGION,
  accessKeyId: process.env.OSS_ACCESS_KEY_ID,
  accessKeySecret: process.env.OSS_ACCESS_KEY_SECRET,
  bucket: process.env.OSS_BUCKET,
});

function countFiles(dir) {
  let n = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    n += entry.isDirectory() ? countFiles(path.join(dir, entry.name)) : 1;
  }
  return n;
}

function missingAssetRefs(html, outDir) {
  const refs = new Set();
  const re = /(?:src|href)\s*=\s*["'](assets\/[^"']+)["']/g;
  let m;
  while ((m = re.exec(html)) !== null) refs.add(m[1]);
  return [...refs].filter((rel) => !fs.existsSync(path.join(outDir, rel)));
}

async function main() {
  const images = await listAllImages(client);
  let initialCategories = {};
  const catPath = path.join(__dirname, '..', 'categories.json');
  try {
    const raw = fs.readFileSync(catPath, 'utf8');
    initialCategories = JSON.parse(raw || '{}');
    if (!initialCategories || typeof initialCategories !== 'object' || Array.isArray(initialCategories)) {
      throw new Error('categories.json 必须是 JSON 对象');
    }
  } catch (e) {
    if (e.code !== 'ENOENT') {
      console.error('❌ 读取 categories.json 失败：', e.message);
      process.exit(1);
    }
  }

  const html = await ejs.renderFile(
    path.join(__dirname, '..', 'views', 'index.ejs'),
    { images, initialCategories, isStatic: true, safeJsonForScript }
  );

  const outDir = path.join(__dirname, '..', 'docs');
  fs.mkdirSync(outDir, { recursive: true });

  const publicDir = path.join(__dirname, '..', 'public');
  const assetDir = path.join(outDir, 'assets');
  fs.rmSync(assetDir, { recursive: true, force: true });
  fs.cpSync(publicDir, assetDir, { recursive: true });
  console.log(`Copied ${countFiles(assetDir)} asset file(s): public/ -> docs/assets/`);

  const missing = missingAssetRefs(html, outDir);
  if (missing.length > 0) {
    console.error('❌ 静态快照引用了不存在的资源，已中止：');
    for (const rel of missing) console.error('   -', rel);
    process.exit(1);
  }

  const snapshot = images.map((img) => ({
    key: img.objectKey,
    name: img.name,
    url: img.url,
    thumb: img.thumbUrl,
    time: img.lastModified || '',
    category: initialCategories[img.objectKey] || '未分类',
  }));
  fs.writeFileSync(path.join(outDir, 'gallery-snapshot.json'), `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(outDir, 'index.html'), html, 'utf8');
  console.log(`Generated docs/index.html + docs/gallery-snapshot.json (${snapshot.length} items)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
