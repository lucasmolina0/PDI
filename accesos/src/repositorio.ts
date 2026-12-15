// Acceso a datos. Todo dato sensible (rostros, secretos QR) se cifra antes de guardarse.
// Las operaciones con carreras (QR reutilizado, anti-passback, desafíos, códigos de un uso)
// son UPDATE condicionales atómicos: si dos torniquetes procesan lo mismo, solo uno gana.

import { type Db, esPostgres } from "./db";
import { Cifrador, aleatorio, hmac, sha256 } from "./cripto";
import { generarSecreto } from "./totp";
import type { Reto } from "./biometria";

const ahora = () => new Date().toISOString();
const enMs = (ms: number) => new Date(Date.now() + ms).toISOString();
const uuid = () => crypto.randomUUID();
const afectadas = (r: any): number => Number(r?.affectedRows ?? r?.count ?? 0);

export type Rol = "FUNCIONARIO" | "JEFATURA" | "VISITA";
export type Sentido = "ENTRADA" | "SALIDA";

export interface Persona {
  id: string;
  identificador: string;
  nombre: string;
  rol: Rol;
  estado: "ACTIVA" | "SUSPENDIDA";
  consentimiento_biometrico: string | null;
}

export interface Puerta {
  id: string;
  nombre: string;
  nivel: "COMUN" | "SENSIBLE";
  sentido: "ENTRADA" | "SALIDA" | "AMBOS";
}

export interface Dispositivo {
  id: string;
  tipo: "TORNIQUETE" | "TELEFONO";
  puerta_id: string | null;
  persona_id: string | null;
  nombre: string;
}

// Códigos de activación legibles (sin 0/O/1/I para evitar confusiones al dictarlos)
function codigoHumano(): string {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const r = crypto.getRandomValues(new Uint8Array(10));
  const s = Array.from(r, (b) => A[b % A.length]).join("");
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}

export class Repositorio {
  constructor(
    readonly db: Db,
    private cif: Cifrador,
    private claveAuditoria: Uint8Array
  ) {}

  /** Sello de una fila de auditoría: HMAC con clave propia (quien solo tenga la BD no puede rehacer la cadena). */
  private sello(previo: string, f: { seq: number; ocurrido: string; actor: string; accion: string; objeto: string | null; detalle: string | null }) {
    return hmac(this.claveAuditoria, JSON.stringify([previo, f.seq, f.ocurrido, f.actor, f.accion, f.objeto, f.detalle]));
  }

  // ---------------- personas ----------------
  async crearPersona(p: { identificador: string; nombre: string; rol: Rol }): Promise<Persona> {
    const fila = { id: uuid(), ...p, estado: "ACTIVA", consentimiento_biometrico: null, creado: ahora(), actualizado: ahora() };
    await this.db`INSERT INTO personas ${this.db(fila)}`;
    return fila as Persona;
  }

  async persona(id: string): Promise<Persona | null> {
    const [p] = await this.db`SELECT * FROM personas WHERE id = ${id}`;
    return (p as Persona) ?? null;
  }

  async personaPorIdentificador(identificador: string): Promise<Persona | null> {
    const [p] = await this.db`SELECT * FROM personas WHERE identificador = ${identificador}`;
    return (p as Persona) ?? null;
  }

  async listarPersonas() {
    return this.db`
      SELECT p.id, p.identificador, p.nombre, p.rol, p.estado, p.consentimiento_biometrico,
        (SELECT COUNT(*) FROM plantillas t WHERE t.persona_id = p.id) AS plantillas,
        (SELECT COUNT(*) FROM credenciales_qr q WHERE q.persona_id = p.id) AS tiene_qr,
        COALESCE((SELECT estado FROM presencia pr WHERE pr.persona_id = p.id), 'FUERA') AS presencia
      FROM personas p ORDER BY p.nombre`;
  }

  async cambiarEstado(id: string, estado: "ACTIVA" | "SUSPENDIDA") {
    await this.db`UPDATE personas SET estado = ${estado}, actualizado = ${ahora()} WHERE id = ${id}`;
    if (estado === "SUSPENDIDA") {
      // suspender corta todo: revoca teléfonos y borra el secreto QR (al reactivar se emite uno nuevo)
      await this.db`UPDATE dispositivos SET revocado = 1 WHERE persona_id = ${id}`;
      await this.db`DELETE FROM credenciales_qr WHERE persona_id = ${id}`;
    }
  }

  async eliminarPersona(id: string) {
    // borrado explícito (además del CASCADE) para no depender del PRAGMA en SQLite
    await this.db`DELETE FROM plantillas WHERE persona_id = ${id}`;
    await this.db`DELETE FROM credenciales_qr WHERE persona_id = ${id}`;
    await this.db`DELETE FROM permisos WHERE persona_id = ${id}`;
    await this.db`DELETE FROM presencia WHERE persona_id = ${id}`;
    await this.db`DELETE FROM dispositivos WHERE persona_id = ${id}`;
    await this.db`DELETE FROM personas WHERE id = ${id}`;
  }

  // ---------------- rostros (cifrados) ----------------
  async guardarPlantillas(personaId: string, descriptores: number[][], modelo: string, consentimiento: string) {
    await this.db.begin(async (tx) => {
      await tx`DELETE FROM plantillas WHERE persona_id = ${personaId}`;
      for (const d of descriptores) {
        const cifrado = await this.cif.cifrar(JSON.stringify(d.map((x) => Math.round(x * 1e6) / 1e6)), `rostro:${personaId}`);
        await tx`INSERT INTO plantillas ${tx({ id: uuid(), persona_id: personaId, cifrado, modelo, creado: ahora() })}`;
      }
      await tx`UPDATE personas SET consentimiento_biometrico = ${consentimiento}, actualizado = ${ahora()} WHERE id = ${personaId}`;
    });
  }

  async eliminarPlantillas(personaId: string) {
    await this.db`DELETE FROM plantillas WHERE persona_id = ${personaId}`;
    await this.db`UPDATE personas SET consentimiento_biometrico = NULL WHERE id = ${personaId}`;
  }

  async plantillasDe(personaIds: string[]): Promise<{ usuarioId: string; plantillas: number[][] }[]> {
    if (personaIds.length === 0) return [];
    const filas = await this.db`SELECT persona_id, cifrado FROM plantillas WHERE persona_id IN ${this.db(personaIds)}`;
    const mapa = new Map<string, number[][]>();
    for (const f of filas as any[]) {
      const v = JSON.parse(await this.cif.descifrar(f.cifrado, `rostro:${f.persona_id}`));
      mapa.set(f.persona_id, [...(mapa.get(f.persona_id) ?? []), v]);
    }
    return [...mapa].map(([usuarioId, plantillas]) => ({ usuarioId, plantillas }));
  }

  // ---------------- credencial QR (TOTP) ----------------
  async emitirSecretoQR(personaId: string): Promise<string> {
    const secreto = generarSecreto();
    const cifrado = await this.cif.cifrar(secreto, `totp:${personaId}`);
    await this.db`DELETE FROM credenciales_qr WHERE persona_id = ${personaId}`;
    await this.db`INSERT INTO credenciales_qr ${this.db({ persona_id: personaId, secreto_cifrado: cifrado, ultimo_paso: null, creado: ahora() })}`;
    return secreto;
  }

  async secretoQR(personaId: string): Promise<{ secreto: string; ultimoPaso: number | null } | null> {
    const [f] = (await this.db`SELECT * FROM credenciales_qr WHERE persona_id = ${personaId}`) as any[];
    if (!f) return null;
    return { secreto: await this.cif.descifrar(f.secreto_cifrado, `totp:${personaId}`), ultimoPaso: f.ultimo_paso == null ? null : Number(f.ultimo_paso) };
  }

  /** Marca el paso TOTP como usado. false = alguien ya lo usó (QR reutilizado). */
  async consumirPasoQR(personaId: string, paso: number): Promise<boolean> {
    const r = await this.db`UPDATE credenciales_qr SET ultimo_paso = ${paso}
      WHERE persona_id = ${personaId} AND (ultimo_paso IS NULL OR ultimo_paso < ${paso})`;
    return afectadas(r) === 1;
  }

  // ---------------- puertas y permisos ----------------
  async crearPuerta(p: Omit<Puerta, "id">): Promise<Puerta> {
    const fila = { id: uuid(), ...p };
    await this.db`INSERT INTO puertas ${this.db(fila)}`;
    return fila;
  }
  async puerta(id: string): Promise<Puerta | null> {
    const [p] = await this.db`SELECT * FROM puertas WHERE id = ${id}`;
    return (p as Puerta) ?? null;
  }
  listarPuertas() {
    return this.db`SELECT * FROM puertas ORDER BY nombre`;
  }
  async darPermiso(personaId: string, puertaId: string) {
    await this.db`INSERT INTO permisos (persona_id, puerta_id) VALUES (${personaId}, ${puertaId}) ON CONFLICT (persona_id, puerta_id) DO NOTHING`;
  }
  listarPermisos() {
    return this.db`SELECT persona_id, puerta_id FROM permisos`;
  }
  async quitarPermiso(personaId: string, puertaId: string) {
    await this.db`DELETE FROM permisos WHERE persona_id = ${personaId} AND puerta_id = ${puertaId}`;
  }
  async tienePermiso(personaId: string, puertaId: string): Promise<boolean> {
    const [f] = await this.db`SELECT 1 AS x FROM permisos WHERE persona_id = ${personaId} AND puerta_id = ${puertaId}`;
    return !!f;
  }
  async autorizadosActivos(puertaId: string): Promise<string[]> {
    const filas = await this.db`SELECT p.id FROM personas p JOIN permisos x ON x.persona_id = p.id
      WHERE x.puerta_id = ${puertaId} AND p.estado = 'ACTIVA' AND p.consentimiento_biometrico IS NOT NULL`;
    return (filas as any[]).map((f) => f.id);
  }

  // ---------------- presencia (anti-passback atómico) ----------------
  async presencia(personaId: string): Promise<"DENTRO" | "FUERA"> {
    const [f] = (await this.db`SELECT estado FROM presencia WHERE persona_id = ${personaId}`) as any[];
    return f?.estado ?? "FUERA";
  }

  /** Cambia DENTRO<->FUERA solo si el estado previo es el esperado. */
  async moverPresencia(personaId: string, sentido: Sentido): Promise<boolean> {
    const desde = sentido === "ENTRADA" ? "FUERA" : "DENTRO";
    const hacia = sentido === "ENTRADA" ? "DENTRO" : "FUERA";
    await this.db`INSERT INTO presencia (persona_id, estado, actualizado) VALUES (${personaId}, 'FUERA', ${ahora()})
      ON CONFLICT (persona_id) DO NOTHING`;
    const r = await this.db`UPDATE presencia SET estado = ${hacia}, actualizado = ${ahora()}
      WHERE persona_id = ${personaId} AND estado = ${desde}`;
    return afectadas(r) === 1;
  }

  // ---------------- dispositivos ----------------
  /** Crea el dispositivo y devuelve un código de activación de un solo uso (10 min). */
  async crearDispositivo(d: Omit<Dispositivo, "id">): Promise<{ id: string; codigo: string }> {
    const codigo = codigoHumano();
    const id = uuid();
    await this.db`INSERT INTO dispositivos ${this.db({
      id,
      ...d,
      token_hash: null,
      codigo_hash: await sha256(codigo),
      codigo_expira: enMs(10 * 60_000),
      expira: null,
      revocado: 0,
      creado: ahora(),
      ultimo_uso: null,
    })}`;
    return { id, codigo };
  }

  /** Canjea el código por un token largo. El código queda inutilizado. */
  async activarDispositivo(codigo: string): Promise<{ dispositivo: Dispositivo; token: string } | null> {
    const ch = await sha256(codigo.trim().toUpperCase());
    const token = aleatorio(32);
    const dias = 30;
    const r = await this.db`UPDATE dispositivos SET token_hash = ${await sha256(token)}, codigo_hash = NULL,
        codigo_expira = NULL, expira = ${enMs(dias * 86_400_000)}
      WHERE codigo_hash = ${ch} AND codigo_expira > ${ahora()} AND revocado = 0`;
    if (afectadas(r) !== 1) return null;
    const d = await this.dispositivoPorToken(token);
    return d ? { dispositivo: d, token } : null;
  }

  async dispositivoPorToken(token: string): Promise<Dispositivo | null> {
    if (!token || token.length > 100) return null;
    const [d] = (await this.db`SELECT id, tipo, puerta_id, persona_id, nombre FROM dispositivos
      WHERE token_hash = ${await sha256(token)} AND revocado = 0 AND expira > ${ahora()}`) as any[];
    if (d) await this.db`UPDATE dispositivos SET ultimo_uso = ${ahora()} WHERE id = ${d.id}`;
    return d ?? null;
  }

  listarDispositivos() {
    return this.db`SELECT id, tipo, puerta_id, persona_id, nombre, revocado, expira, ultimo_uso, creado,
      CASE WHEN token_hash IS NULL THEN 0 ELSE 1 END AS activado FROM dispositivos ORDER BY creado DESC`;
  }

  async revocarDispositivo(id: string) {
    const [d] = (await this.db`SELECT tipo, persona_id FROM dispositivos WHERE id = ${id}`) as any[];
    await this.db`UPDATE dispositivos SET revocado = 1 WHERE id = ${id}`;
    // Un teléfono revocado podría seguir generando QR sin red: se borra el secreto en el servidor.
    if (d?.tipo === "TELEFONO" && d.persona_id) await this.db`DELETE FROM credenciales_qr WHERE persona_id = ${d.persona_id}`;
  }

  // ---------------- desafíos de prueba de vida ----------------
  async crearDesafio(dispositivoId: string, reto: Reto, personaId: string | null): Promise<{ id: string; expira: string }> {
    const fila = { id: aleatorio(16), dispositivo_id: dispositivoId, reto, persona_id: personaId, expira: enMs(20_000), usado: 0 };
    await this.db`INSERT INTO desafios ${this.db(fila)}`;
    return { id: fila.id, expira: fila.expira };
  }

  /** Consume el desafío (una sola vez, no vencido, del mismo dispositivo). */
  async consumirDesafio(id: string, dispositivoId: string): Promise<{ reto: Reto; persona_id: string | null } | null> {
    const r = await this.db`UPDATE desafios SET usado = 1
      WHERE id = ${id} AND dispositivo_id = ${dispositivoId} AND usado = 0 AND expira > ${ahora()}`;
    if (afectadas(r) !== 1) return null;
    const [d] = (await this.db`SELECT reto, persona_id FROM desafios WHERE id = ${id}`) as any[];
    return d;
  }

  // ---------------- sesiones de administración ----------------
  async crearSesion(correo: string, rol: string): Promise<string> {
    const id = aleatorio(32);
    await this.db`INSERT INTO sesiones ${this.db({
      id_hash: await sha256(id),
      correo,
      rol,
      creada: ahora(),
      expira: enMs(8 * 3600_000),
      ultimo_uso: ahora(),
    })}`;
    return id;
  }

  /** Sesión válida: máximo 8 h y 30 min de inactividad. */
  async sesion(id: string): Promise<{ correo: string; rol: string } | null> {
    if (!id || id.length > 100) return null;
    const h = await sha256(id);
    const [s] = (await this.db`SELECT correo, rol, expira, ultimo_uso FROM sesiones WHERE id_hash = ${h}`) as any[];
    if (!s) return null;
    if (s.expira < ahora() || Date.parse(s.ultimo_uso) < Date.now() - 30 * 60_000) {
      await this.db`DELETE FROM sesiones WHERE id_hash = ${h}`;
      return null;
    }
    await this.db`UPDATE sesiones SET ultimo_uso = ${ahora()} WHERE id_hash = ${h}`;
    return { correo: s.correo, rol: s.rol };
  }

  async cerrarSesion(id: string) {
    await this.db`DELETE FROM sesiones WHERE id_hash = ${await sha256(id)}`;
  }

  // ---------------- eventos de acceso ----------------
  async registrarEvento(e: {
    persona_id?: string | null;
    puerta_id?: string | null;
    dispositivo_id?: string | null;
    metodo: string;
    sentido?: string | null;
    resultado: "CONCEDIDO" | "DENEGADO" | "PENDIENTE_REVISION";
    codigo: string;
    detalle?: string | null;
    distancia?: number | null;
    fuera_de_linea?: boolean;
    ocurrido?: string;
  }) {
    const fila = {
      id: uuid(),
      persona_id: e.persona_id ?? null,
      puerta_id: e.puerta_id ?? null,
      dispositivo_id: e.dispositivo_id ?? null,
      metodo: e.metodo,
      sentido: e.sentido ?? null,
      resultado: e.resultado,
      codigo: e.codigo,
      detalle: e.detalle ?? null,
      distancia: e.distancia ?? null,
      fuera_de_linea: e.fuera_de_linea ? 1 : 0,
      ocurrido: e.ocurrido ?? ahora(),
      registrado: ahora(),
    };
    await this.db`INSERT INTO eventos_acceso ${this.db(fila)}`;
    return fila;
  }

  listarEventos(f: { desde?: string; hasta?: string; limite?: number } = {}) {
    const desde = f.desde ?? "0000";
    const hasta = f.hasta ?? "9999";
    const lim = Math.min(Math.max(f.limite ?? 200, 1), 1000);
    return this.db`SELECT e.*, p.nombre, p.identificador, d.nombre AS puerta FROM eventos_acceso e
      LEFT JOIN personas p ON p.id = e.persona_id LEFT JOIN puertas d ON d.id = e.puerta_id
      WHERE e.ocurrido >= ${desde} AND e.ocurrido <= ${hasta}
      ORDER BY e.ocurrido DESC LIMIT ${lim}`;
  }

  /** Fallos recientes del dispositivo (en BD: vale aunque haya varias instancias de Cloud Run). */
  async fallosRecientes(dispositivoId: string, codigos: string[], ventanaMs: number): Promise<{ n: number; ultimo: string | null }> {
    const desde = new Date(Date.now() - ventanaMs).toISOString();
    const [f] = (await this.db`SELECT COUNT(*) AS n, MAX(ocurrido) AS ultimo FROM eventos_acceso
      WHERE dispositivo_id = ${dispositivoId} AND resultado = 'DENEGADO' AND codigo IN ${this.db(codigos)} AND ocurrido >= ${desde}`) as any[];
    return { n: Number(f?.n ?? 0), ultimo: f?.ultimo ?? null };
  }

  async ultimoPasoConcedido(personaId: string, puertaId: string): Promise<string | null> {
    const [f] = (await this.db`SELECT MAX(ocurrido) AS t FROM eventos_acceso
      WHERE persona_id = ${personaId} AND puerta_id = ${puertaId} AND resultado = 'CONCEDIDO'`) as any[];
    return f?.t ?? null;
  }

  /** Limpia desafíos y sesiones vencidas para que las tablas no crezcan sin fin. */
  async purgarTemporales() {
    const t = ahora();
    await this.db`DELETE FROM desafios WHERE expira < ${t}`;
    await this.db`DELETE FROM sesiones WHERE expira < ${t}`;
  }

  async purgarEventos(dias: number): Promise<number> {
    const limite = new Date(Date.now() - dias * 86_400_000).toISOString();
    return afectadas(await this.db`DELETE FROM eventos_acceso WHERE ocurrido < ${limite}`);
  }

  // ---------------- auditoría encadenada ----------------
  async auditar(actor: string, accion: string, objeto?: string | null, detalle?: unknown) {
    await this.db.begin(async (tx) => {
      if (esPostgres(this.db)) await tx`SELECT pg_advisory_xact_lock(424242)`;
      const [u] = (await tx`SELECT seq, hash FROM auditoria ORDER BY seq DESC LIMIT 1`) as any[];
      const seq = (u ? Number(u.seq) : 0) + 1;
      const previo = u?.hash ?? "GENESIS";
      const fila = {
        seq,
        ocurrido: ahora(),
        actor,
        accion,
        objeto: objeto ?? null,
        detalle: detalle == null ? null : JSON.stringify(detalle),
      };
      const hash = await this.sello(previo, fila);
      await tx`INSERT INTO auditoria ${tx({ ...fila, hash_previo: previo, hash })}`;
    });
  }

  listarAuditoria(limite = 200) {
    return this.db`SELECT * FROM auditoria ORDER BY seq DESC LIMIT ${Math.min(limite, 1000)}`;
  }

  /** Recalcula la cadena completa. Devuelve el primer seq alterado o null si está íntegra. */
  async verificarAuditoria(): Promise<number | null> {
    const filas = (await this.db`SELECT * FROM auditoria ORDER BY seq`) as any[];
    let previo = "GENESIS";
    let esperado = 1;
    for (const f of filas) {
      const h = await this.sello(previo, { seq: Number(f.seq), ocurrido: f.ocurrido, actor: f.actor, accion: f.accion, objeto: f.objeto, detalle: f.detalle });
      if (Number(f.seq) !== esperado || f.hash_previo !== previo || f.hash !== h) return Number(f.seq);
      previo = f.hash;
      esperado++;
    }
    return null;
  }
}
