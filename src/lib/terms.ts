// 关键词抽取：全部为确定性规则，不依赖模型
const STOP_TERMS = new Set([
  '例如',
  '比如',
  '注意',
  '说明',
  '提示',
  '备注',
  '总结',
  '结论',
  '问题',
  '答案',
  '原因',
  '方法',
  '示例',
  '第一步',
  '第二步',
  '第三步',
  '前提',
  '要点',
]);

function acceptable(term: string): boolean {
  if (term.length < 2 || term.length > 8) return false;
  if (STOP_TERMS.has(term)) return false;
  if (/[的了是要把在和与或就都也很不没这那]/.test(term)) return false;
  return true;
}

export function extractTermsLoose(text: string): string[] {
  const out = new Set<string>();
  const push = (raw: string) => {
    const t = raw.replace(/[\s，。、；：！？,.;:!?]/g, '');
    if (acceptable(t)) out.add(t);
  };

  // Markdown 粗体词
  for (const m of text.matchAll(/\*\*([^*\n]{2,12})\*\*/g)) push(m[1]);

  // 「术语」
  for (const m of text.matchAll(/「([^」\n]{2,10})」/g)) push(m[1]);

  // 叫做 X / 称为 X / X 是指 / X 指的是
  for (const m of text.matchAll(/叫做([\u4e00-\u9fa5]{2,6})/g)) push(m[1]);
  for (const m of text.matchAll(/称为([\u4e00-\u9fa5]{2,6})/g)) push(m[1]);
  for (const m of text.matchAll(/([\u4e00-\u9fa5]{2,6})(?:是指|指的是)/g)) push(m[1]);

  // 行首“术语：”定义
  for (const m of text.matchAll(/(?:^|\n)\s*([\u4e00-\u9fa5]{2,5})[：:]/g)) push(m[1]);

  return [...out];
}
