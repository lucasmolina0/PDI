// Primitivas criptográficas (Web Crypto nativa de Bun).
// Cambios respecto a la versión anterior:
//  - Cada uso tiene su propia clave (sesiones, datos en reposo); ninguna sale del servidor.
//  - AES-256-GCM con AAD: un cifrado hecho para un usuario/campo no sirve para otro.
//  - Prefijo de versión de clave (k1:...) para poder rotar sin perder datos.

const enc = new TextEncoder();
const dec = new TextDecoder();

export const b64u = {
  de: (b: Uint8Array) => Buffer.from(b).toString("base64url"),
  a: (s: string) => Uint8Array.from(Buffer.from(s, "base64url")),
};

export function aleatorio(bytes = 32): string {
  return b64u.de(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256(texto: string): Promise<string> {
  const h = await crypto.subtle.digest("SHA-256", enc.encode(texto));
  return Buffer.from(h).toString("hex");
}

export function igualesTiempoConstante(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  let dif = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) dif |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return dif === 0;
}

export async function hmac(clave: Uint8Array, texto: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", clave as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u.de(new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(texto))));
}

/** Cifrador de datos en reposo con anillo de claves. */
export class Cifrador {
  private cache = new Map<string, CryptoKey>();
  constructor(
    private claves: Map<string, Uint8Array>,
    private activa: string
  ) {}

  private async clave(id: string): Promise<CryptoKey> {
    let k = this.cache.get(id);
    if (!k) {
      const raw = this.claves.get(id);
      if (!raw) throw new Error("Clave de datos desconocida");
      k = await crypto.subtle.importKey("raw", raw as BufferSource, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
      this.cache.set(id, k);
    }
    return k;
  }

  /** contexto = AAD, p.ej. "rostro:<userId>". Formato: id.iv.cifrado */
  async cifrar(texto: string, contexto: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const c = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: enc.encode(contexto) },
      await this.clave(this.activa),
      enc.encode(texto)
    );
    return `${this.activa}.${b64u.de(iv)}.${b64u.de(new Uint8Array(c))}`;
  }

  async descifrar(sobre: string, contexto: string): Promise<string> {
    const [id, iv, c] = sobre.split(".");
    if (!id || !iv || !c) throw new Error("Formato cifrado inválido");
    const p = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: b64u.a(iv), additionalData: enc.encode(contexto) },
      await this.clave(id),
      b64u.a(c)
    );
    return dec.decode(p);
  }

  necesitaRecifrar(sobre: string): boolean {
    return !sobre.startsWith(this.activa + ".");
  }
}
