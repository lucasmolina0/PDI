// El pedido del profesor: tras unos segundos de verificación estable, el acceso se da solo.
import { describe, expect, test } from "bun:test";
import { MotorAcceso, type Cuadro } from "../src/cliente/motorAcceso";
import { persona, variar } from "./ayuda";

const cara = (base: number[], t: number, ear = 0.31, extra: Partial<Cuadro> = {}): Cuadro => ({
  t, caras: 1, score: 0.92, ancho: 170, descriptor: variar(base), ear, yaw: 0, ...extra,
});
const sinCara = (t: number): Cuadro => ({ t, caras: 0, score: 0, ancho: 0, descriptor: null, ear: 0, yaw: 0 });

/** Simula cuadros cada 120 ms con un parpadeo a mitad de camino. */
function correr(m: MotorAcceso, base: number[], desde: number, hasta: number, parpadea = true) {
  let accion = null;
  for (let t = desde; t <= hasta && !accion; t += 120) {
    const f = (t - desde) / (hasta - desde);
    accion = m.cuadro(cara(base, t, parpadea && f > 0.3 && f < 0.4 ? 0.14 : 0.31));
  }
  return accion;
}

describe("Motor de acceso automático", () => {
  test("flujo completo sin tocar nada: acercarse → verificar ~1,8 s → enviar → resultado → listo para el siguiente", () => {
    const m = new MotorAcceso();
    const a = persona();
    expect(m.cuadro(sinCara(0))).toBeNull();
    expect(m.mensaje).toBe("Acérquese a la cámara");
    expect(m.cuadro(cara(a, 100))).toEqual({ tipo: "PEDIR_DESAFIO" });
    m.desafioRecibido({ desafio: "d1", reto: "PARPADEO" }, 200);
    expect(m.estado).toBe("VERIFICANDO");
    const acc = correr(m, a, 300, 4000);
    expect(acc?.tipo).toBe("ENVIAR");
    if (acc?.tipo === "ENVIAR") {
      const dur = acc.muestras.at(-1)!.t - acc.muestras[0]!.t;
      expect(dur).toBeGreaterThanOrEqual(1500);
      expect(acc.desafio).toBe("d1");
    }
    m.resultado({ concedido: true, mensaje: "Acceso concedido", saludo: "Ana M.", sentido: "ENTRADA" }, 2500);
    expect(m.tono).toBe("ok");
    expect(m.mensaje).toContain("Bienvenido/a, Ana M.");
    m.cuadro(sinCara(4000));
    expect(m.estado).toBe("RESULTADO"); // sigue mostrando el verde 3 s
    m.cuadro(sinCara(5600));
    expect(m.estado).toBe("ESPERANDO");
  });

  test("no envía antes de tiempo aunque la cara sea perfecta", () => {
    const m = new MotorAcceso();
    const a = persona();
    m.cuadro(cara(a, 0));
    m.desafioRecibido({ desafio: "d", reto: "PARPADEO" }, 0);
    expect(correr(m, a, 100, 1200)).toBeNull();
    expect(m.progreso).toBeLessThan(1);
  });

  test("sin parpadeo (foto) nunca envía y termina reiniciando", () => {
    const m = new MotorAcceso();
    const a = persona();
    m.cuadro(cara(a, 0));
    m.desafioRecibido({ desafio: "d", reto: "PARPADEO" }, 0);
    expect(correr(m, a, 100, 8100, false)).toBeNull();
    expect(m.estado).toBe("ESPERANDO");
    expect(m.mensaje).toContain("Intente de nuevo");
    // y reintenta solo con un desafío nuevo (nunca reutiliza el anterior)
    expect(m.cuadro(cara(a, 8200))).toEqual({ tipo: "PEDIR_DESAFIO" });
  });

  test("guía a la persona: lejos, varias caras", () => {
    const m = new MotorAcceso();
    m.cuadro(cara(persona(), 0, 0.3, { ancho: 60 }));
    expect(m.mensaje).toBe("Acérquese un poco más");
    m.cuadro(cara(persona(), 100, 0.3, { caras: 2 }));
    expect(m.mensaje).toBe("Una persona a la vez, por favor");
  });

  test("si otra persona se cruza a mitad de la verificación, se reinicia", () => {
    const m = new MotorAcceso();
    const a = persona();
    m.cuadro(cara(a, 0));
    m.desafioRecibido({ desafio: "d", reto: "PARPADEO" }, 0);
    m.cuadro(cara(a, 120));
    m.cuadro(cara(persona(), 240));
    expect(m.estado).toBe("ESPERANDO");
  });

  test("tolera perder la cara unos cuadros, pero no más", () => {
    const m = new MotorAcceso();
    const a = persona();
    m.cuadro(cara(a, 0));
    m.desafioRecibido({ desafio: "d", reto: "PARPADEO" }, 0);
    m.cuadro(cara(a, 100));
    m.cuadro(sinCara(400));
    expect(m.estado).toBe("VERIFICANDO");
    m.cuadro(sinCara(1000));
    expect(m.estado).toBe("ESPERANDO");
  });

  test("error de red: falla cerrado (no abre) y vuelve a esperar", () => {
    const m = new MotorAcceso();
    m.cuadro(cara(persona(), 0));
    m.fallo(10);
    expect(m.tono).toBe("error");
    m.cuadro(sinCara(3100));
    expect(m.estado).toBe("ESPERANDO");
  });
});
