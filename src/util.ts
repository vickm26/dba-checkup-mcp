/** Small formatting helpers shared by the checks. */
export const n = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
export const plural = (k: number, word: string) => `${k} ${word}${k === 1 ? "" : "s"}`;
export const mins = (s: number) => (s >= 3600 ? `${(s / 3600).toFixed(1)} h` : s >= 60 ? `${Math.round(s / 60)} min` : `${s} s`);
export const fmt = (v: unknown) => n(v).toLocaleString("en-US");
