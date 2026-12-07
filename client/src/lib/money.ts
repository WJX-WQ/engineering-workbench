const currency = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY', minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const formatMoney = (cents: number): string => currency.format(cents / 100);
export const money = formatMoney;

/** 十进制字符串精确换算成分，中间不使用浮点乘法。 */
export function parseMoney(text: string): number {
  const clean = text.trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(clean)) throw new Error('金额请输入正数，最多保留两位小数。');
  const [whole, fraction = ''] = clean.split('.');
  const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  if (cents <= 0n) throw new Error('金额必须大于 0 元。');
  if (cents > 9_000_000_000_000n) throw new Error('金额超过允许范围（900 亿元）。');
  return Number(cents);
}

export function moneyInput(cents: number | undefined): string {
  if (cents === undefined) return '';
  const value = BigInt(cents);
  return `${value / 100n}.${String(value % 100n).padStart(2, '0')}`;
}
