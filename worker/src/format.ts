/** Склонение витов: 1 вит, 2 вита, 25 витов. Общее для бота и уведомлений. */
export function fmtAmount(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return `${n} вит`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${n} вита`;
  return `${n} витов`;
}
