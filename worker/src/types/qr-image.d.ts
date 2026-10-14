declare module "qr-image" {
  interface QrOptions {
    /** Тип вывода: png (по умолчанию), svg, eps. */
    type?: "png" | "svg" | "eps";
    /** Размер модуля в пикселях (png). */
    size?: number;
    /** Отступ вокруг кода в модулях. */
    margin?: number;
    /** Уровень коррекции ошибок: L, M, Q, H. */
    ec_level?: "L" | "M" | "Q" | "H";
  }
  /** Синхронная генерация. Возвращает Buffer (png) или строку (svg/eps). */
  export function imageSync(text: string, options?: QrOptions): Buffer | string;
  /** Асинхронная генерация через Readable stream. */
  export function image(text: string, options?: QrOptions): unknown;
  const _default: { imageSync: typeof imageSync; image: typeof image };
  export default _default;
}
