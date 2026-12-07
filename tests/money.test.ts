import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMoney, formatMoney, moneyInput } from '../client/src/lib/money.ts';

test('元转分精确处理浮点易错金额和两位小数', () => {
  assert.equal(parseMoney('0.29'), 29);
  assert.equal(parseMoney('1.01'), 101);
  assert.equal(parseMoney('123456.78'), 12345678);
  assert.equal(parseMoney(' 00012.3 '), 1230);
  assert.equal(parseMoney('90000000000.00'), 9000000000000);
});

test('拒绝非正数、三位小数、科学计数法和超范围金额', () => {
  for (const value of ['', '0', '-1', '1.001', '1e3', 'Infinity', 'NaN', '1,234.00', '90000000000.01']) {
    assert.throws(() => parseMoney(value), undefined, value);
  }
});

test('编辑输入不引入浮点误差，金额展示保留两位小数', () => {
  for (const cents of [1, 29, 101, 12345678, 9000000000000]) {
    assert.equal(parseMoney(moneyInput(cents)), cents);
  }
  assert.match(formatMoney(123456), /1,234\.56/);
  assert.match(formatMoney(-101), /-.*1\.01/);
});
