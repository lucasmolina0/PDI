// Configuración del servicio de accesos. Ningún secreto tiene valor por defecto:
// si falta, el servicio no arranca (fallar cerrado).

export interface Config {
  puerto: number;
  entorno: "local" | "produccion";
  urlPublica: string; // ej. https://accesos.ejemplo.cl (se usa para Origin y redirect OAuth)
  baseDatos: string; // sqlite://archivo.db o postgres://...
  baseDatosCa?: string; // PEM de la CA de Cloud SQL (conexión por IP privada)
  claveSesiones: Uint8Array; // 32 bytes: firma de cookies y derivación
  claveAuditoria: Uint8Array; // 32 bytes: sella la cadena de auditoría (HMAC), sin ella no se puede rehacer
  proxiesConfiables: number; // saltos de proxy delante del servicio (Cloud Run directo = 1)
  ipsTorniquetes: string[]; // prefijos de IP desde donde pueden operar los torniquetes (vacío = cualquiera)
  claveDatos: Map<string, Uint8Array>; // id -> 32 bytes: cifrado de rostros y secretos TOTP
  claveDatosActiva: string;
  google: { clientId: string; clientSecret: string };
  correosAdmin: Set<string>;
  correosAuditor: Set<string>;
  dominiosPermitidos: Set<string>; // claim hd de Google (vacío = solo lista de correos)
  biometria: {
    umbral: number; // distancia euclidiana máxima (face-api 128D)
    margen: number; // diferencia mínima con la 2ª persona más parecida
    muestrasMin: number;
    duracionMinMs: number;
  };
  retencionEventosDias: number;
  repeticionMs: number; // tras pasar, la misma persona no se reprocesa en esa puerta durante este tiempo
}

function exigir(nombre: string, env: Record<string, string | undefined>): string {
  const v = env[nombre]?.trim();
  if (!v) throw new Error(`Falta la variable de entorno ${nombre}`);
  return v;
}

function clave32(nombre: string, valor: string): Uint8Array {
  const b = Uint8Array.from(Buffer.from(valor, "base64"));
  if (b.length !== 32) throw new Error(`${nombre} debe ser 32 bytes en base64 (openssl rand -base64 32)`);
  return b;
}

function lista(v?: string): Set<string> {
  return new Set(
    (v ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

export function cargarConfig(env: Record<string, string | undefined> = process.env): Config {
  const entorno = env.ENTORNO === "produccion" ? "produccion" : "local";
  const urlPublica = exigir("URL_PUBLICA", env).replace(/\/$/, "");
  if (entorno === "produccion" && !urlPublica.startsWith("https://")) {
    throw new Error("En producción URL_PUBLICA debe ser https://");
  }

  // CLAVES_DATOS="k2:base64,k1:base64" -> la primera es la activa; las otras solo descifran (rotación).
  const claveDatos = new Map<string, Uint8Array>();
  let activa = "";
  for (const par of exigir("CLAVES_DATOS", env).split(",")) {
    const [id, b64] = par.split(":");
    if (!id || !b64 || !/^[a-z0-9]{1,8}$/.test(id)) throw new Error("CLAVES_DATOS mal formado (id:base64,...)");
    claveDatos.set(id, clave32(`CLAVES_DATOS[${id}]`, b64));
    if (!activa) activa = id;
  }

  const correosAdmin = lista(exigir("CORREOS_ADMIN", env));
  const num = (n: string, d: number) => (env[n] ? Number(env[n]) : d);

  return {
    puerto: num("PORT", 8080),
    entorno,
    urlPublica,
    baseDatos: exigir("BASE_DATOS", env),
    baseDatosCa: env.BASE_DATOS_CA?.trim() || undefined,
    claveSesiones: clave32("CLAVE_SESIONES", exigir("CLAVE_SESIONES", env)),
    claveAuditoria: clave32("CLAVE_AUDITORIA", exigir("CLAVE_AUDITORIA", env)),
    proxiesConfiables: Math.max(1, num("PROXIES_CONFIABLES", 1)),
    ipsTorniquetes: (env.IPS_TORNIQUETES ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    claveDatos,
    claveDatosActiva: activa,
    google: { clientId: env.GOOGLE_CLIENT_ID ?? "", clientSecret: env.GOOGLE_CLIENT_SECRET ?? "" },
    correosAdmin,
    correosAuditor: lista(env.CORREOS_AUDITOR),
    dominiosPermitidos: lista(env.DOMINIOS_PERMITIDOS),
    biometria: {
      umbral: num("BIO_UMBRAL", 0.45),
      margen: num("BIO_MARGEN", 0.08),
      muestrasMin: num("BIO_MUESTRAS_MIN", 5),
      duracionMinMs: num("BIO_DURACION_MIN_MS", 1500),
    },
    retencionEventosDias: num("RETENCION_EVENTOS_DIAS", 730),
    repeticionMs: num("REPETICION_MS", 60_000),
  };
}
