// Motor de acceso automático del torniquete (sin botones).
// Lógica pura: recibe cuadros ya analizados y decide qué mostrar y cuándo llamar al servidor.
// Así se puede probar sin cámara (tests/motorAcceso.test.ts).
//
//   ESPERANDO ─cara buena─▶ PIDIENDO ─desafío─▶ VERIFICANDO ─≥1,8 s + reto─▶ ENVIANDO ─▶ RESULTADO ─3 s─▶ ESPERANDO
//        ▲                                         │ se fue la cara / cambió la persona / 8 s sin reto
//        └─────────────────────────────────────────┘

import { cumpleReto, distancia, type Muestra, type Reto } from "../biometria";

export interface Cuadro {
  t: number; // ms (performance.now)
  caras: number;
  score: number;
  ancho: number;
  descriptor: number[] | null;
  ear: number;
  yaw: number;
}

export type Estado = "ESPERANDO" | "PIDIENDO" | "VERIFICANDO" | "ENVIANDO" | "RESULTADO";
export type Accion = { tipo: "PEDIR_DESAFIO" } | { tipo: "ENVIAR"; desafio: string; muestras: Muestra[] } | null;

export const PARAMETROS = {
  anchoMin: 120, // px de cara: más chico = muy lejos
  scoreMin: 0.75,
  duracionMs: 1800, // verificación estable antes de enviar (lo que pidió el profesor: "unos segundos")
  limiteMs: 8000, // si en 8 s no cumple el reto, se reinicia
  perdidaMs: 700, // tolerancia si la cara se pierde unos cuadros
  resultadoMs: 3000, // tiempo que se muestra verde/rojo antes de aceptar a la siguiente persona
  maxMuestras: 40,
};

const INSTRUCCION: Record<Reto, string> = {
  PARPADEO: "Mire a la cámara y parpadee",
  GIRO_IZQUIERDA: "Gire levemente la cabeza a su izquierda",
  GIRO_DERECHA: "Gire levemente la cabeza a su derecha",
};

export class MotorAcceso {
  estado: Estado = "ESPERANDO";
  mensaje = "Acérquese a la cámara";
  tono: "neutro" | "ok" | "error" | "aviso" = "neutro";
  progreso = 0;

  private desafio: { id: string; reto: Reto } | null = null;
  private inicio = 0;
  private ultimaCara = 0;
  private muestras: Muestra[] = [];
  private finResultado = 0;

  constructor(private p = PARAMETROS) {}

  private reiniciar(msg = "Acérquese a la cámara", tono: MotorAcceso["tono"] = "neutro") {
    this.estado = "ESPERANDO";
    this.desafio = null;
    this.muestras = [];
    this.progreso = 0;
    this.mensaje = msg;
    this.tono = tono;
  }

  /** Revisa calidad del cuadro. Devuelve un mensaje de guía o null si sirve. */
  private guia(c: Cuadro): string | null {
    if (c.caras === 0 || !c.descriptor) return "Acérquese a la cámara";
    if (c.caras > 1) return "Una persona a la vez, por favor";
    if (c.ancho < this.p.anchoMin) return "Acérquese un poco más";
    if (c.score < this.p.scoreMin) return "Mire de frente, con el rostro despejado";
    return null;
  }

  cuadro(c: Cuadro): Accion {
    if (this.estado === "RESULTADO") {
      if (c.t >= this.finResultado) this.reiniciar();
      return null;
    }
    if (this.estado === "PIDIENDO" || this.estado === "ENVIANDO") return null;

    const g = this.guia(c);
    if (this.estado === "ESPERANDO") {
      if (g) {
        this.mensaje = g;
        this.tono = c.caras > 1 ? "aviso" : "neutro";
        return null;
      }
      this.estado = "PIDIENDO";
      this.mensaje = "Verificando…";
      return { tipo: "PEDIR_DESAFIO" };
    }

    // VERIFICANDO
    if (g) {
      if (c.caras > 1) {
        this.reiniciar("Una persona a la vez, por favor", "aviso");
        return null;
      }
      if (c.t - this.ultimaCara > this.p.perdidaMs) this.reiniciar();
      return null;
    }
    // ¿cambió la persona a mitad de la verificación?
    const prev = this.muestras.at(-1);
    if (prev && distancia(prev.descriptor, c.descriptor!) > 0.5) {
      this.reiniciar("Una persona a la vez, por favor", "aviso");
      return null;
    }
    this.ultimaCara = c.t;
    this.muestras.push({ t: Math.round(c.t - this.inicio), descriptor: c.descriptor!, ear: c.ear, yaw: c.yaw, score: c.score, ancho: c.ancho });
    if (this.muestras.length > this.p.maxMuestras) {
      // conserva la primera (para la duración) y descarta las intermedias más antiguas
      this.muestras.splice(1, 1);
    }

    const transcurrido = c.t - this.inicio;
    const reto = cumpleReto(this.muestras, this.desafio!.reto);
    this.progreso = Math.min(transcurrido / this.p.duracionMs, reto ? 1 : 0.9);
    this.mensaje = reto ? "Verificando… no se mueva" : INSTRUCCION[this.desafio!.reto];

    if (transcurrido >= this.p.duracionMs && reto && this.muestras.length >= 6) {
      this.estado = "ENVIANDO";
      this.progreso = 1;
      this.mensaje = "Comprobando identidad…";
      return { tipo: "ENVIAR", desafio: this.desafio!.id, muestras: this.muestras };
    }
    if (transcurrido > this.p.limiteMs) this.reiniciar("No se completó la verificación. Intente de nuevo", "aviso");
    return null;
  }

  desafioRecibido(r: { desafio?: string; reto?: Reto; mensaje?: string }, t: number) {
    if (this.estado !== "PIDIENDO") return;
    if (!r.desafio || !r.reto) {
      this.mostrar(false, r.mensaje ?? "No disponible", t);
      return;
    }
    this.desafio = { id: r.desafio, reto: r.reto };
    this.estado = "VERIFICANDO";
    this.inicio = t;
    this.ultimaCara = t;
    this.muestras = [];
    this.mensaje = INSTRUCCION[r.reto];
  }

  resultado(r: { concedido: boolean; mensaje: string; saludo?: string; sentido?: string }, t: number) {
    const texto = r.concedido ? `${r.sentido === "SALIDA" ? "Hasta luego" : "Bienvenido/a"}, ${r.saludo ?? ""} · ${r.sentido ?? ""}` : r.mensaje;
    this.mostrar(r.concedido, texto, t);
  }

  /** Error de red o similar: fallar cerrado (la puerta no abre). */
  fallo(t: number, msg = "Sin conexión con el servidor. Diríjase a la guardia") {
    this.mostrar(false, msg, t);
  }

  private mostrar(ok: boolean, msg: string, t: number) {
    this.estado = "RESULTADO";
    this.mensaje = msg;
    this.tono = ok ? "ok" : "error";
    this.progreso = ok ? 1 : 0;
    this.finResultado = t + this.p.resultadoMs;
    this.desafio = null;
    this.muestras = [];
  }
}
