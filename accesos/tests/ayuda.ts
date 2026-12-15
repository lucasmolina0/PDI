// Utilidades de prueba: entorno en memoria y rostros sintéticos (nunca rostros reales).
import { cargarConfig } from "../src/config";
import { conectar, migrar } from "../src/db";
import { Cifrador } from "../src/cripto";
import { Repositorio } from "../src/repositorio";
import { crearApp } from "../src/servidor";
import type { Muestra } from "../src/biometria";

export const ORIGEN = "https://accesos.prueba.cl";
const clave = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");

export function configPrueba(extra: Record<string, string> = {}) {
  return cargarConfig({
    URL_PUBLICA: ORIGEN,
    BASE_DATOS: process.env.PRUEBAS_PG ?? "sqlite://:memory:",
    CLAVE_SESIONES: clave(),
    CLAVE_AUDITORIA: clave(),
    CLAVES_DATOS: `k1:${clave()}`,
    CORREOS_ADMIN: "jefa@pdi-prueba.cl",
    CORREOS_AUDITOR: "auditor@pdi-prueba.cl",
    GOOGLE_CLIENT_ID: "cliente-prueba.apps.googleusercontent.com",
    ...extra,
  });
}

export async function entorno(extra: Record<string, string> = {}) {
  // REPETICION_MS=0 para poder simular entrada y salida seguidas; hay una prueba aparte con 60 s.
  const cfg = configPrueba({ REPETICION_MS: "0", ...extra });
  const db = conectar(cfg.baseDatos);
  if (process.env.PRUEBAS_PG) {
    for (const t of ["auditoria", "eventos_acceso", "sesiones", "desafios", "dispositivos", "presencia", "permisos", "puertas", "credenciales_qr", "plantillas", "personas"])
      await db.unsafe(`DROP TABLE IF EXISTS ${t} CASCADE`);
  }
  await migrar(db);
  const repo = new Repositorio(db, new Cifrador(cfg.claveDatos, cfg.claveDatosActiva), cfg.claveAuditoria);
  const app = await crearApp(cfg, repo, { clienteJs: "// cliente" });
  return { cfg, db, repo, app };
}

// --- rostros sintéticos ---
function normal(): number {
  return Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
}
/** Vector "persona": distancia típica entre dos personas ≈ 1,0 (como face-api). */
export function persona(): number[] {
  return Array.from({ length: 128 }, () => normal() * 0.0625);
}
/** Variación de la misma persona (distancia ≈ ruido·√128). */
export function variar(base: number[], ruido = 0.012): number[] {
  return base.map((x) => x + normal() * ruido);
}
/** Mezcla dos personas: sirve para simular a alguien muy parecido (gemelo, pariente). */
export function mezclar(a: number[], b: number[], w: number) {
  return a.map((x, i) => x * (1 - w) + b[i]! * w);
}

/** Serie de muestras de ~2 s con parpadeo (o giro) como las que manda el kiosko. */
export function sesion(base: number[], opts: { parpadeo?: boolean; giro?: "IZQ" | "DER"; n?: number; durMs?: number } = {}): Muestra[] {
  const n = opts.n ?? 14;
  const dur = opts.durMs ?? 2000;
  return Array.from({ length: n }, (_, i) => {
    const f = i / (n - 1);
    const ear = opts.parpadeo !== false && f > 0.4 && f < 0.55 ? 0.15 : 0.31;
    const yaw = opts.giro && f > 0.5 ? (opts.giro === "IZQ" ? -0.35 : 0.35) : 0.02;
    return { t: Math.round(f * dur), descriptor: variar(base), ear, yaw, score: 0.93, ancho: 180 };
  });
}

/** Cliente HTTP de prueba con cookies y Origin correcto. */
export function cliente(app: { fetch: (r: Request, ip?: string) => Promise<Response> }, cookieInicial = "") {
  let cookies = cookieInicial;
  return {
    get cookies() {
      return cookies;
    },
    async pedir(metodo: string, ruta: string, cuerpo?: unknown, encabezados: Record<string, string> = {}) {
      const h: Record<string, string> = { cookie: cookies, ...encabezados };
      if (metodo !== "GET") h.origin ??= ORIGEN;
      if (cuerpo !== undefined) h["content-type"] = "application/json";
      const r = await app.fetch(new Request(ORIGEN + ruta, { method: metodo, headers: h, body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo) }));
      for (const sc of r.headers.getSetCookie()) {
        const [par] = sc.split(";");
        const [nombre] = par!.split("=");
        cookies = [...cookies.split("; ").filter((c) => c && !c.startsWith(nombre + "=")), par].join("; ");
      }
      const texto = await r.text();
      let datos: any = texto;
      try {
        datos = JSON.parse(texto);
      } catch {}
      return { estado: r.status, datos, r };
    },
  };
}
