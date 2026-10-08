/** Алфавит без визуально похожих знаков: O, 0, I, L, 1 исключены. */
export function generateLogin(rand: () => number, length: number, alphabet: string): string {
  let out = "";
  for (let i = 0; i < length; i++) {
    out += alphabet[Math.floor(rand() * alphabet.length) % alphabet.length];
  }
  return out;
}

/** crypto.getRandomValues есть и в воркере, и в Node 22. */
export function secureRand(): () => number {
  return () => crypto.getRandomValues(new Uint32Array(1))[0]! / 0x100000000;
}

export function generateCode(rand: () => number, length = 8): string {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < length; i++) out += alphabet[Math.floor(rand() * alphabet.length) % alphabet.length];
  return out;
}
