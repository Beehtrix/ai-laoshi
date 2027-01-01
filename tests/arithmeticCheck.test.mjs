import test from 'node:test';
import assert from 'node:assert/strict';
import { checkArithmetic } from '../src/lib/arithmeticCheck.ts';

test('P0 支持运算顺序、括号、百分比、千分位、常用单位及连等式', () => {
  for (const line of [
    '命中率为 15 条 ÷ 20 条 = 0.75 = 75%。',
    '（1,200 元 − 200 元）× 2 + 5 = 2,005 元',
    '按人数计算：30人 / 60人 = 50%',
    '2 * (3 + 1) - 5 = 3', '-3 + 2 = -1', '0.75 = 75%',
    '10 × 10% = 1', '3+4*2=11', '12÷4=3，4+5=9。',
  ]) assert.equal(checkArithmetic(line)?.ok, true, line);
});

test('P0 只按结果末位的半个单位容差判，逐个核对中间结果', () => {
  for (const line of ['1/3=33%', '1/3=0.33', '1/8=0.13', '2/3=66.7%', '0.1 + 0.2 = 0.3']) {
    assert.equal(checkArithmetic(line)?.ok, true, line);
  }
  for (const line of ['1/3=33.0%', '1/3=0.3=30%', '2/3=66.6%', '2+2=4.4', '3+4=7，5-1=8。']) {
    assert.equal(checkArithmetic(line)?.ok, false, line);
  }
  assert.deepEqual(checkArithmetic('15 ÷ 20 = 85%'), { ok: false, expected: '75%' });
  assert.equal(checkArithmetic('15 ÷ 20 = 0.8 = 75%')?.ok, true);
  assert.equal(checkArithmetic('15 ÷ 20 = 0.80 = 75%')?.ok, false);
  assert.equal(checkArithmetic('3 / (4 - 4) = 0%')?.expected, '未定义');
});

test('P0 对变量、混合单位、残缺表达式、排版分数和非算式不做裁决', () => {
  for (const line of [
    '利润增加了30%。', '1万 + 1亿 = 2', 'x + 2 = 3', '2×n + 1 = 4',
    '100 - 3x = 7', '7+3=10x', '3×(3+4 = 9', '3 / 0 = 未定义',
    '\\frac{2}{3}+1=4', '2^3 = 9', '2+3≈6', '2+2=4=', '1,20+1=4',
    '2+3=5/2', '2 + 3 = 5 + x', '5 = 2 + 3', '2/3=66.6…%',
    '2 + 3 = 5; window.alert(1) = x', '3+4'.repeat(5000) + '=0',
  ]) assert.equal(checkArithmetic(line), null, line.slice(0, 50));
});
