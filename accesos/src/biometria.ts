// Comparación de rostros (descriptores face-api de 128 dimensiones) y prueba de vida.
// Base: BiometricService.ts del proyecto original. Cambios clave:
//  - Umbral 0,45 (antes 0,6, que en face-api deja pasar parientes y personas parecidas).
//  - Se decide con VARIAS muestras durante ~1,5 s, no con un solo cuadro.
//  - Exige margen sobre la 2ª persona más parecida: si dos se parecen, no adivina.
//  - La prueba de vida (parpadeo / giro) se revisa también en el servidor.

export const DIM = 128;

export function validarDescriptor(v: unknown): v is number[] {
  return (
    Array.isArray(v) &&
    v.length === DIM &&
    v.every((x) => typeof x === "number" && Number.isFinite(x) && Math.abs(x) < 10)
  );
}

export function distancia(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) throw new Error("Dimensión de descriptor inválida");
  let s = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i]! - b[i]!;
    s += d * d;
  }
  return Math.sqrt(s);
}

export function promedio(vs: number[][]): number[] {
  const out = new Array(DIM).fill(0);
  for (const v of vs) for (let i = 0; i < DIM; i++) out[i] += v[i]! / vs.length;
  return out;
}

function mediana(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Enrolamiento: exige 3–7 capturas coherentes entre sí. */
export function validarEnrolamiento(capturas: number[][]): { ok: true } | { ok: false; motivo: string } {
  if (capturas.length < 3 || capturas.length > 7) return { ok: false, motivo: "Se requieren entre 3 y 7 capturas" };
  if (!capturas.every(validarDescriptor)) return { ok: false, motivo: "Descriptor inválido" };
  for (let i = 0; i < capturas.length; i++)
    for (let j = i + 1; j < capturas.length; j++)
      if (distancia(capturas[i]!, capturas[j]!) > 0.4)
        return { ok: false, motivo: "Las capturas no parecen de la misma persona o tienen mala calidad. Repita con buena luz." };
  return { ok: true };
}

export interface Muestra {
  t: number; // ms desde inicio del desafío (reloj del kiosko)
  descriptor: number[];
  ear: number; // apertura de ojos (eye aspect ratio)
  yaw: number; // giro estimado: <0 izquierda, >0 derecha (aprox. -1..1)
  score: number; // confianza del detector 0..1
  ancho: number; // ancho de la cara en px
}

export type Reto = "PARPADEO" | "GIRO_IZQUIERDA" | "GIRO_DERECHA";

/** Revisa que la serie de muestras cumpla el reto de vida. */
export function cumpleReto(muestras: Muestra[], reto: Reto): boolean {
  const ear = muestras.map((m) => m.ear);
  const parpadeo = (() => {
    // ojos abiertos -> cerrados -> abiertos
    let fase = 0;
    for (const e of ear) {
      if (fase === 0 && e > 0.26) fase = 1;
      else if (fase === 1 && e < 0.2) fase = 2;
      else if (fase === 2 && e > 0.24) return true;
    }
    return false;
  })();
  if (reto === "PARPADEO") return parpadeo;
  const yaws = muestras.map((m) => m.yaw);
  const frontal = yaws.some((y) => Math.abs(y) < 0.12);
  if (reto === "GIRO_IZQUIERDA") return frontal && yaws.some((y) => y < -0.25);
  return frontal && yaws.some((y) => y > 0.25);
}

export interface Candidato {
  usuarioId: string;
  plantillas: number[][];
}

export type ResultadoComparacion =
  | { ok: true; usuarioId: string; distancia: number; margen: number }
  | { ok: false; motivo: string; codigo: string };

export function revisarSesion(
  muestras: Muestra[],
  opts: { muestrasMin: number; duracionMinMs: number; duracionMaxMs: number }
): string | null {
  if (muestras.length < opts.muestrasMin) return "POCAS_MUESTRAS";
  if (muestras.length > 60) return "DEMASIADAS_MUESTRAS";
  for (let i = 1; i < muestras.length; i++) if (muestras[i]!.t <= muestras[i - 1]!.t) return "TIEMPOS_INVALIDOS";
  const dur = muestras.at(-1)!.t - muestras[0]!.t;
  if (dur < opts.duracionMinMs || dur > opts.duracionMaxMs) return "DURACION_INVALIDA";
  if (muestras.some((m) => m.score < 0.6 || m.ancho < 90)) return "CALIDAD_BAJA";
  // Debe ser la misma persona durante toda la verificación (nadie cambia de cara a mitad)
  const centro = promedio(muestras.map((m) => m.descriptor));
  if (muestras.some((m) => distancia(m.descriptor, centro) > 0.35)) return "ROSTRO_INESTABLE";
  return null;
}

/**
 * Identificación 1:N acotada a las personas autorizadas en esa puerta,
 * o verificación 1:1 si llega un solo candidato (QR + rostro).
 */
export function compararContra(
  muestras: Muestra[],
  candidatos: Candidato[],
  opts: { umbral: number; margen: number }
): ResultadoComparacion {
  if (candidatos.length === 0) return { ok: false, codigo: "SIN_CANDIDATOS", motivo: "No hay personas enroladas para esta puerta" };

  const puntajes = candidatos
    .filter((c) => c.plantillas.length > 0)
    .map((c) => {
      // por muestra: distancia a la plantilla más cercana de esa persona
      const ds = muestras.map((m) => Math.min(...c.plantillas.map((p) => distancia(m.descriptor, p))));
      return {
        usuarioId: c.usuarioId,
        med: mediana(ds),
        fraccion: ds.filter((d) => d <= opts.umbral + 0.05).length / ds.length,
      };
    })
    .sort((a, b) => a.med - b.med);

  const mejor = puntajes[0];
  if (!mejor || mejor.med > opts.umbral || mejor.fraccion < 0.8)
    return { ok: false, codigo: "NO_COINCIDE", motivo: "Rostro no reconocido" };

  const segundo = puntajes[1];
  const margen = segundo ? segundo.med - mejor.med : 1;
  if (margen < opts.margen)
    return { ok: false, codigo: "AMBIGUO", motivo: "Coincidencia ambigua entre dos personas: use QR + rostro" };

  return { ok: true, usuarioId: mejor.usuarioId, distancia: mejor.med, margen };
}
