import test from 'node:test';
import assert from 'node:assert/strict';
import { ingestDocument } from '../src/worker/parser.ts';

for (const [name, input, expected = input] of [
  ['显著性判断', '若 p<0.05 则拒绝原假设，若 p>0.05 则不拒绝。'],
  ['公式之间的正文', '当 $x<1$ 且利润率不变时，$y>2$ 才成立。'],
  ['标签名之后的中文', 'a<b 且 c>d'],
  ['不能把单个字母当作属性', 'a<b c>d'],
  ['未闭合小于号', '<0.05'],
  ['完整换行标签', '甲<br>乙', '甲乙'],
  ['带引号属性的完整标签', '<span style="…">重点</span>', '重点'],
]) {
  test('H0 Markdown · ' + name, async () => {
    const result = await ingestDocument('doc', '边界', 'md', input);
    assert.equal(result.readerText, expected);
    assert.equal(result.blocks[0].text, expected);
    assert.equal(result.chunks[0].text, expected);
  });
}
