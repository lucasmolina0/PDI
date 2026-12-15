// Conexión con Bun.SQL: la misma consulta funciona en SQLite (local / pruebas)
// y en PostgreSQL (Cloud SQL en producción). En contenedores (Cloud Run) un archivo
// SQLite se pierde al reiniciar, por eso producción exige postgres://.

import { SQL } from "bun";

export type Db = InstanceType<typeof SQL>;

export function conectar(url: string, ca?: string): Db {
  if (url.startsWith("sqlite://")) return new SQL(url);
  if (url.startsWith("postgres://") || url.startsWith("postgresql://")) {
    // PROD (IP privada por TCP): TLS verificado contra la CA de la instancia de Cloud SQL.
    // Su certificado no lleva la IP, así que se verifica la cadena pero no el nombre.
    if (ca) return new SQL(url, { max: 10, tls: { ca, checkServerIdentity: () => undefined } } as any);
    return new SQL(url, { max: 10 });
  }
  throw new Error("BASE_DATOS debe ser sqlite://... o postgres://...");
}

export const esPostgres = (db: Db) => (db as any).options?.adapter === "postgres";

// Esquema compatible con ambos motores: ids de texto, fechas ISO en texto, enteros.
const ESQUEMA = [
  `CREATE TABLE IF NOT EXISTS personas (
    id TEXT PRIMARY KEY,
    identificador TEXT UNIQUE NOT NULL,
    nombre TEXT NOT NULL,
    rol TEXT NOT NULL CHECK (rol IN ('FUNCIONARIO','JEFATURA','VISITA')),
    estado TEXT NOT NULL CHECK (estado IN ('ACTIVA','SUSPENDIDA')),
    consentimiento_biometrico TEXT,
    creado TEXT NOT NULL,
    actualizado TEXT NOT NULL)`,
  // rostro cifrado (AES-GCM, AAD = rostro:<persona>), nunca sale del servidor
  `CREATE TABLE IF NOT EXISTS plantillas (
    id TEXT PRIMARY KEY,
    persona_id TEXT NOT NULL REFERENCES personas(id) ON DELETE CASCADE,
    cifrado TEXT NOT NULL,
    modelo TEXT NOT NULL,
    creado TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS credenciales_qr (
    persona_id TEXT PRIMARY KEY REFERENCES personas(id) ON DELETE CASCADE,
    secreto_cifrado TEXT NOT NULL,
    ultimo_paso INTEGER,
    creado TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS puertas (
    id TEXT PRIMARY KEY,
    nombre TEXT NOT NULL,
    nivel TEXT NOT NULL CHECK (nivel IN ('COMUN','SENSIBLE')),
    sentido TEXT NOT NULL CHECK (sentido IN ('ENTRADA','SALIDA','AMBOS')))`,
  `CREATE TABLE IF NOT EXISTS permisos (
    persona_id TEXT NOT NULL REFERENCES personas(id) ON DELETE CASCADE,
    puerta_id TEXT NOT NULL REFERENCES puertas(id) ON DELETE CASCADE,
    PRIMARY KEY (persona_id, puerta_id))`,
  `CREATE TABLE IF NOT EXISTS presencia (
    persona_id TEXT PRIMARY KEY REFERENCES personas(id) ON DELETE CASCADE,
    estado TEXT NOT NULL CHECK (estado IN ('DENTRO','FUERA')),
    actualizado TEXT NOT NULL)`,
  // dispositivos (torniquetes / teléfonos): se guarda solo el hash del token
  `CREATE TABLE IF NOT EXISTS dispositivos (
    id TEXT PRIMARY KEY,
    tipo TEXT NOT NULL CHECK (tipo IN ('TORNIQUETE','TELEFONO')),
    puerta_id TEXT REFERENCES puertas(id),
    persona_id TEXT REFERENCES personas(id) ON DELETE CASCADE,
    nombre TEXT NOT NULL,
    token_hash TEXT UNIQUE,
    codigo_hash TEXT UNIQUE,
    codigo_expira TEXT,
    expira TEXT,
    revocado INTEGER NOT NULL DEFAULT 0,
    creado TEXT NOT NULL,
    ultimo_uso TEXT)`,
  `CREATE TABLE IF NOT EXISTS desafios (
    id TEXT PRIMARY KEY,
    dispositivo_id TEXT NOT NULL REFERENCES dispositivos(id) ON DELETE CASCADE,
    reto TEXT NOT NULL,
    persona_id TEXT,
    expira TEXT NOT NULL,
    usado INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS sesiones (
    id_hash TEXT PRIMARY KEY,
    correo TEXT NOT NULL,
    rol TEXT NOT NULL,
    creada TEXT NOT NULL,
    expira TEXT NOT NULL,
    ultimo_uso TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS eventos_acceso (
    id TEXT PRIMARY KEY,
    persona_id TEXT,
    puerta_id TEXT,
    dispositivo_id TEXT,
    metodo TEXT NOT NULL,
    sentido TEXT,
    resultado TEXT NOT NULL CHECK (resultado IN ('CONCEDIDO','DENEGADO','PENDIENTE_REVISION')),
    codigo TEXT NOT NULL,
    detalle TEXT,
    distancia REAL,
    fuera_de_linea INTEGER NOT NULL DEFAULT 0,
    ocurrido TEXT NOT NULL,
    registrado TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS ix_eventos_ocurrido ON eventos_acceso (ocurrido)`,
  // auditoría administrativa encadenada por hash: borrar o editar una fila rompe la cadena
  `CREATE TABLE IF NOT EXISTS auditoria (
    seq INTEGER PRIMARY KEY,
    ocurrido TEXT NOT NULL,
    actor TEXT NOT NULL,
    accion TEXT NOT NULL,
    objeto TEXT,
    detalle TEXT,
    hash_previo TEXT NOT NULL,
    hash TEXT NOT NULL)`,
];

export async function migrar(db: Db): Promise<void> {
  for (const sql of ESQUEMA) await db.unsafe(sql);
}
