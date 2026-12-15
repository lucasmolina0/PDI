// TOTP RFC 6238 (base del proyecto original, TotpService.ts).
// Mejoras: comparación en tiempo constante y devolución del paso usado,
// para impedir que el mismo código QR se use dos veces (anti-replay).

import { igualesTiempoConstante } from "./cripto";

const ALFABETO = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function generarSecreto(bytes = 20): string {
  const r = crypto.getRandomValues(new Uint8Array(bytes));
  let bits = 0,
    valor = 0,
    out = "";
  for (const b of r) {
    valor = (valor << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALFABETO[(valor >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALFABETO[(valor << (5 - bits)) & 31];
  return out;
}

function base32(s: string): Uint8Array {
  let bits = 0,
    valor = 0;
  const out: number[] = [];
  for (const ch of s.toUpperCase().replace(/=+$/, "")) {
    const v = ALFABETO.indexOf(ch);
    if (v < 0) throw new Error("Base32 inválido");
    valor = (valor << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((valor >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

export async function codigoParaPaso(secreto: string, paso: number, digitos = 6): Promise<string> {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setBigUint64(0, BigInt(paso), false);
  const k = await crypto.subtle.importKey("raw", base32(secreto) as BufferSource, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const h = new Uint8Array(await crypto.subtle.sign("HMAC", k, buf));
  const o = h[h.length - 1]! & 0x0f;
  const bin = ((h[o]! & 0x7f) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!;
  return (bin % 10 ** digitos).toString().padStart(digitos, "0");
}

export const pasoActual = (ms = Date.now(), periodo = 30) => Math.floor(ms / 1000 / periodo);

export async function generarCodigo(secreto: string, ms = Date.now()): Promise<string> {
  return codigoParaPaso(secreto, pasoActual(ms));
}

/**
 * Verifica el código con tolerancia ±ventana. Devuelve el paso aceptado o null.
 * `ultimoPasoUsado`: pasos <= a este se rechazan (el código ya se usó).
 */
export async function verificarCodigo(
  codigo: string,
  secreto: string,
  opts: { ms?: number; ventana?: number; ultimoPasoUsado?: number | null } = {}
): Promise<number | null> {
  if (!/^\d{6}$/.test(codigo)) return null;
  const actual = pasoActual(opts.ms ?? Date.now());
  const ventana = opts.ventana ?? 1;
  let aceptado: number | null = null;
  for (let d = -ventana; d <= ventana; d++) {
    const paso = actual + d;
    // se evalúan todos los pasos para no filtrar información por tiempo
    if (igualesTiempoConstante(await codigoParaPaso(secreto, paso), codigo)) aceptado = paso;
  }
  if (aceptado === null) return null;
  if (opts.ultimoPasoUsado != null && aceptado <= opts.ultimoPasoUsado) return null;
  return aceptado;
}
