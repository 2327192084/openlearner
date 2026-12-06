/**
 * 触发浏览器下载。
 *
 * 从设置页（P0 备份导出）挪过来的：多处导出（备份、复习全书、闪卡）
 * 要用同一份实现，复制一份会出现「备份能下载、别的下载不了」这种
 * 一半好一半坏的问题——那类 bug 排查起来最费时间，因为两处代码看起来一样。
 *
 * Electron 里同样走 Blob + a.click()，会弹系统保存对话框。
 */
export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
  // 立刻 revoke 会让部分浏览器来不及读到 blob，让出一个宏任务再释放
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}