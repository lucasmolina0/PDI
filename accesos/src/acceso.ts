// Reglas de acceso físico (torniquetes). Base: AccessControlService.ts del proyecto original.
//
// Flujo automático (lo pidió el profesor): la persona se para frente a la cámara,
// el kiosko verifica ~2 s y la puerta abre sola, sin apretar ENTRADA/SALIDA.
//   1) Kiosko pide un desafío -> servidor responde un reto de vida (parpadeo / giro).
//   2) Kiosko junta muestras ~1,5–3 s y las envía.
//   3) Servidor valida tiempos, estabilidad, reto, compara contra los autorizados
//      de ESA puerta (las plantillas nunca salen del servidor), aplica anti-passback
//      y decide el sentido según la puerta o la presencia.

import { Repositorio, type Dispositivo, type Puerta, type Sentido } from "./repositorio";
import { compararContra, cumpleReto, revisarSesion, validarDescriptor, type Muestra, type Reto } from "./biometria";
import { verificarCodigo } from "./totp";
import type { Config } from "./config";

export interface Resultado {
  concedido: boolean;
  codigo: string;
  mensaje: string;
  sentido?: Sentido;
  saludo?: string; // solo nombre de pila + inicial, para no exponer datos en pantalla
}

const MENSAJES: Record<string, string> = {
  POCAS_MUESTRAS: "Mantenga la cara frente a la cámara un poco más",
  DEMASIADAS_MUESTRAS: "Verificación inválida",
  TIEMPOS_INVALIDOS: "Verificación inválida",
  DURACION_INVALIDA: "Verificación demasiado rápida o lenta, intente de nuevo",
  CALIDAD_BAJA: "Acérquese a la cámara y mejore la luz",
  ROSTRO_INESTABLE: "Una sola persona frente a la cámara, por favor",
  RETO_NO_CUMPLIDO: "No se detectó la prueba de vida solicitada",
  DESAFIO_INVALIDO: "La verificación expiró, intente de nuevo",
  NO_COINCIDE: "Rostro no reconocido. Use su QR personal",
  AMBIGUO: "No se pudo distinguir con seguridad. Use QR + rostro",
  SIN_CANDIDATOS: "No hay personas habilitadas en esta puerta",
  SIN_PERMISO: "No tiene permiso para esta puerta",
  SUSPENDIDA: "Credencial suspendida. Diríjase a la guardia",
  ANTIPASSBACK: "Movimiento inconsistente: ya figura en ese lado de la puerta",
  QR_INVALIDO: "Código QR inválido o vencido",
  QR_REUSADO: "Este código QR ya fue usado. Espere el siguiente",
  QR_SOLO_NO_PERMITIDO: "Esta puerta exige QR + rostro",
  PUERTA_NO_ASIGNADA: "Torniquete sin puerta asignada",
  ENFRIAMIENTO: "Demasiados intentos fallidos. Espere 30 segundos",
  YA_REGISTRADO: "Su paso ya quedó registrado. Avance, por favor",
  CONCEDIDO: "Acceso concedido",
};

const FALLOS_IDENTIDAD = ["NO_COINCIDE", "AMBIGUO", "RETO_NO_CUMPLIDO", "QR_INVALIDO", "QR_REUSADO", "DESAFIO_INVALIDO"];

const saludo = (nombre: string) => {
  const [n, a] = nombre.split(/\s+/);
  return a ? `${n} ${a[0]}.` : (n ?? "");
};

export function leerQR(texto: string): { personaId: string; codigo: string } | null {
  const m = /^PDI1\.([0-9a-f-]{36})\.(\d{6})$/.exec(texto.trim());
  return m ? { personaId: m[1]!, codigo: m[2]! } : null;
}

export class ServicioAcceso {
  constructor(
    private repo: Repositorio,
    private cfg: Config
  ) {}

  /** 5 fallos de identidad en 1 min -> torniquete en pausa 30 s (frena ataques con fotos o videos). */
  private async enfriando(dispId: string): Promise<boolean> {
    const f = await this.repo.fallosRecientes(dispId, FALLOS_IDENTIDAD, 60_000);
    return f.n >= 5 && !!f.ultimo && Date.parse(f.ultimo) > Date.now() - 30_000;
  }

  private async puertaDe(d: Dispositivo): Promise<Puerta | null> {
    return d.tipo === "TORNIQUETE" && d.puerta_id ? this.repo.puerta(d.puerta_id) : null;
  }

  private async denegar(d: Dispositivo, codigo: string, extra: { persona?: string | null; metodo: string; detalle?: string }) {
    await this.repo.registrarEvento({
      persona_id: extra.persona ?? null,
      puerta_id: d.puerta_id,
      dispositivo_id: d.id,
      metodo: extra.metodo,
      resultado: "DENEGADO",
      codigo,
      detalle: extra.detalle ?? null,
    });
    return { concedido: false, codigo, mensaje: MENSAJES[codigo] ?? "Acceso denegado" } satisfies Resultado;
  }

  /** Valida un QR y marca su código como usado. Devuelve la persona o el código de error. */
  private async validarQR(texto: string): Promise<{ personaId: string } | { error: string; personaId?: string }> {
    const q = leerQR(texto);
    if (!q) return { error: "QR_INVALIDO" };
    const cred = await this.repo.secretoQR(q.personaId);
    if (!cred) return { error: "QR_INVALIDO" };
    const paso = await verificarCodigo(q.codigo, cred.secreto, { ultimoPasoUsado: cred.ultimoPaso });
    if (paso === null) {
      const reuso = (await verificarCodigo(q.codigo, cred.secreto)) !== null;
      return { error: reuso ? "QR_REUSADO" : "QR_INVALIDO", personaId: q.personaId };
    }
    if (!(await this.repo.consumirPasoQR(q.personaId, paso))) return { error: "QR_REUSADO", personaId: q.personaId };
    return { personaId: q.personaId };
  }

  /** Paso 1: el kiosko pide un desafío. En puertas SENSIBLES exige QR antes (1:1). */
  async iniciar(d: Dispositivo, qr?: string): Promise<{ desafio: string; reto: Reto; expira: string } | Resultado> {
    const puerta = await this.puertaDe(d);
    if (!puerta) return this.denegar(d, "PUERTA_NO_ASIGNADA", { metodo: "ROSTRO" });
    if (await this.enfriando(d.id)) return { concedido: false, codigo: "ENFRIAMIENTO", mensaje: MENSAJES.ENFRIAMIENTO! };

    let personaId: string | null = null;
    if (qr) {
      const v = await this.validarQR(qr);
      if ("error" in v) return this.denegar(d, v.error, { metodo: "QR+ROSTRO", persona: v.personaId });
      personaId = v.personaId;
    } else if (puerta.nivel === "SENSIBLE") {
      return { concedido: false, codigo: "QR_SOLO_NO_PERMITIDO", mensaje: "Muestre primero su QR personal y luego su rostro" };
    }

    const retos: Reto[] = puerta.nivel === "SENSIBLE" ? ["GIRO_IZQUIERDA", "GIRO_DERECHA", "PARPADEO"] : ["PARPADEO"];
    const reto = retos[crypto.getRandomValues(new Uint8Array(1))[0]! % retos.length]!;
    const des = await this.repo.crearDesafio(d.id, reto, personaId);
    return { desafio: des.id, reto, expira: des.expira };
  }

  /** Paso 2: llegan las muestras; el servidor decide. */
  async verificarRostro(d: Dispositivo, desafioId: string, muestrasCrudas: unknown): Promise<Resultado> {
    const puerta = await this.puertaDe(d);
    if (!puerta) return this.denegar(d, "PUERTA_NO_ASIGNADA", { metodo: "ROSTRO" });
    if (await this.enfriando(d.id)) return { concedido: false, codigo: "ENFRIAMIENTO", mensaje: MENSAJES.ENFRIAMIENTO! };

    const des = await this.repo.consumirDesafio(String(desafioId ?? ""), d.id);
    if (!des) return this.denegar(d, "DESAFIO_INVALIDO", { metodo: "ROSTRO" });
    const metodo = des.persona_id ? "QR+ROSTRO" : "ROSTRO";

    const muestras = normalizarMuestras(muestrasCrudas);
    if (!muestras) return this.denegar(d, "TIEMPOS_INVALIDOS", { metodo, persona: des.persona_id });

    const b = this.cfg.biometria;
    const err = revisarSesion(muestras, { muestrasMin: b.muestrasMin, duracionMinMs: b.duracionMinMs, duracionMaxMs: 20_000 });
    if (err) return this.denegar(d, err, { metodo, persona: des.persona_id });
    if (!cumpleReto(muestras, des.reto)) return this.denegar(d, "RETO_NO_CUMPLIDO", { metodo, persona: des.persona_id, detalle: des.reto });

    const ids = des.persona_id ? [des.persona_id] : await this.repo.autorizadosActivos(puerta.id);
    const cmp = compararContra(muestras, await this.repo.plantillasDe(ids), b);
    if (!cmp.ok) return this.denegar(d, cmp.codigo, { metodo, persona: des.persona_id });

    return this.conceder(d, puerta, cmp.usuarioId, metodo, cmp.distancia);
  }

  /** Respaldo solo-QR (puertas COMUNES): para quien no enroló rostro o no dio consentimiento. */
  async accesoSoloQR(d: Dispositivo, qr: string): Promise<Resultado> {
    const puerta = await this.puertaDe(d);
    if (!puerta) return this.denegar(d, "PUERTA_NO_ASIGNADA", { metodo: "QR" });
    if (await this.enfriando(d.id)) return { concedido: false, codigo: "ENFRIAMIENTO", mensaje: MENSAJES.ENFRIAMIENTO! };
    if (puerta.nivel === "SENSIBLE") return this.denegar(d, "QR_SOLO_NO_PERMITIDO", { metodo: "QR" });
    const v = await this.validarQR(qr);
    if ("error" in v) return this.denegar(d, v.error, { metodo: "QR", persona: v.personaId });
    return this.conceder(d, puerta, v.personaId, "QR", null);
  }

  private async conceder(d: Dispositivo, puerta: Puerta, personaId: string, metodo: string, dist: number | null): Promise<Resultado> {
    const p = await this.repo.persona(personaId);
    if (!p) return this.denegar(d, "NO_COINCIDE", { metodo });
    if (p.estado !== "ACTIVA") return this.denegar(d, "SUSPENDIDA", { metodo, persona: p.id });
    if (!(await this.repo.tienePermiso(p.id, puerta.id))) return this.denegar(d, "SIN_PERMISO", { metodo, persona: p.id });

    const ultimo = await this.repo.ultimoPasoConcedido(p.id, puerta.id);
    if (ultimo && Date.parse(ultimo) > Date.now() - this.cfg.repeticionMs)
      return { concedido: false, codigo: "YA_REGISTRADO", mensaje: MENSAJES.YA_REGISTRADO!, saludo: saludo(p.nombre) };

    // sentido automático: lo fija la puerta o, si es de doble sentido, la presencia actual
    const sentido: Sentido =
      puerta.sentido === "AMBOS" ? ((await this.repo.presencia(p.id)) === "DENTRO" ? "SALIDA" : "ENTRADA") : puerta.sentido;
    if (!(await this.repo.moverPresencia(p.id, sentido)))
      return this.denegar(d, "ANTIPASSBACK", { metodo, persona: p.id, detalle: sentido });

    await this.repo.registrarEvento({
      persona_id: p.id,
      puerta_id: puerta.id,
      dispositivo_id: d.id,
      metodo,
      sentido,
      resultado: "CONCEDIDO",
      codigo: "CONCEDIDO",
      distancia: dist == null ? null : Math.round(dist * 1000) / 1000,
    });
    return { concedido: true, codigo: "CONCEDIDO", mensaje: MENSAJES.CONCEDIDO!, sentido, saludo: saludo(p.nombre) };
  }
}

function normalizarMuestras(v: unknown): Muestra[] | null {
  if (!Array.isArray(v) || v.length > 60) return null;
  const out: Muestra[] = [];
  for (const m of v as any[]) {
    if (!m || !validarDescriptor(m.descriptor)) return null;
    const nums = [m.t, m.ear, m.yaw, m.score, m.ancho];
    if (!nums.every((x) => typeof x === "number" && Number.isFinite(x))) return null;
    out.push({ t: m.t, descriptor: m.descriptor, ear: m.ear, yaw: m.yaw, score: m.score, ancho: m.ancho });
  }
  return out;
}
