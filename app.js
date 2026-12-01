// app.js — 唯一入口：加载 .env → 校验配置 → 建 OSS client → 探测 → 监听 3000
// 应用本身的构造在 lib/app.js（createApp），便于测试引用而不触网、不监听端口。
'use strict';

const OSS = require('ali-oss');
const path = require('path');
const { createApp } = require('./lib/app');
require('dotenv').config();

const port = 3000; // 本地端口（硬编码，改端口需同步 Nginx 反代）
const categoriesPath = path.join(__dirname, 'categories.json');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';

// --- 1. 校验阿里云 OSS 配置 ---
const ossConfig = {
  region: process.env.OSS_REGION, // 例如: oss-cn-shanghai
  accessKeyId: process.env.OSS_ACCESS_KEY_ID,
  accessKeySecret: process.env.OSS_ACCESS_KEY_SECRET,
  bucket: process.env.OSS_BUCKET,
};

const missingOssConfig = Object.entries(ossConfig)
  .filter(([, value]) => !value)
  .map(([key]) => key);

if (missingOssConfig.length > 0) {
  console.error('❌ OSS 配置缺失，请检查 .env 或环境变量：');
  for (const key of missingOssConfig) console.error(`   - ${key}`);
  process.exit(1);
}

// --- 2. 建 client ---
const client = new OSS(ossConfig);

// --- 3. 启动前先探测 OSS，凭据错误时不要先占住端口 ---
async function testConnection() {
  try {
    console.log('⏳ 正在尝试连接阿里云 OSS...');
    // 尝试获取 bucket 信息，这是最轻量的测试
    await client.getBucketInfo();
    console.log('✅ OSS 连接成功！配置正确。');
  } catch (e) {
    console.error('❌ OSS 连接失败！请检查配置：');
    console.error('错误代码:', e.code); // 比如 AccessDenied, InvalidAccessKeyId
    console.error('错误信息:', e.message);
    process.exit(1); // 停止程序
  }
}

async function main() {
  await testConnection();

  // --- 4. 探测通过后再监听 ---
  const app = createApp({ client, categoriesPath, adminPassword: ADMIN_PASSWORD });

  app.listen(port, () => {
    if (!ADMIN_PASSWORD) {
      console.warn('⚠️  ADMIN_PASSWORD 未配置：写接口 PUT /api/categories 与登录接口均返回 503（fail-closed）。');
      console.warn('    如需在线管理分类，请在 .env 配置 ADMIN_PASSWORD 后重启。');
    } else {
      console.log('🔒 写接口已启用鉴权（X-Auth-Token / ?token=）');
    }
    console.log(`🚀 服务器已启动: http://localhost:${port}`);
  });
}

main();
