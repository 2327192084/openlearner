#!/usr/bin/env node
/**
 * 打包前清掉「不该进安装包」的残留。
 *
 * 为什么需要：在源码树里直接跑 `npx electron .`（验收脚本、手工调试都这么干）时，
 * 应用找不到 --user-data-dir，就会落到「exe 旁边」的兜底数据目录 —— 而源码树的 exe
 * 在 node_modules/electron/dist 里，于是那里长出一个 openleaner-data/（Chromium
 * profile，20MB 级：Cache、IndexedDB、Local Storage…）。
 *
 * electron-builder 的 electronDist 就是指这个目录，会把整个 dist 复制进
 * release/win-unpacked —— 结果用户装到的包里躺着一份调试用的浏览器数据。
 * 2026-12-10 打 0.42.2 时实测到（安装包里有 20MB 的 openleaner-data）。
 *
 * 这里只删「数据目录」，不碰任何程序文件。
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const TARGETS = [
  path.join(ROOT, 'node_modules', 'electron', 'dist', 'openleaner-data'),
  path.join(ROOT, 'release', 'win-unpacked', 'openleaner-data'),
];

let removed = 0;
for (const target of TARGETS) {
  if (!fs.existsSync(target)) continue;
  fs.rmSync(target, { recursive: true, force: true });
  console.log(`已清理打包残留：${path.relative(ROOT, target)}`);
  removed += 1;
}
if (removed === 0) console.log('打包残留：无（openleaner-data 不存在）');
