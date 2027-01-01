// 请浏览器不要自动清理本站资料。能不能答应由浏览器决定，界面只如实转述。
export async function isKept(): Promise<boolean | null> {
  try { return navigator.storage?.persisted ? await navigator.storage.persisted() : null; } catch { return null; }
}
export async function askToKeep(): Promise<void> {
  try { if (await isKept() !== true) await navigator.storage?.persist?.(); } catch { /* 不影响导入 */ }
}
