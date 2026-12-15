import { describe, expect, test } from "bun:test";
import { Cifrador } from "../src/cripto";
import { generarSecreto, codigoParaPaso, pasoActual, verificarCodigo } from "../src/totp";
import { compararContra, cumpleReto, distancia, revisarSesion, validarEnrolamiento } from "../src/biometria";
import { rolPara } from "../src/auth";
import { leerQR } from "../src/acceso";
import { configPrueba, mezclar, persona, sesion, variar } from "./ayuda";

const k = () => crypto.getRandomValues(new Uint8Array(32));

describe("Cifrado de datos en reposo", () => {
  test("cifra y descifra con el mismo contexto", async () => {
    const c = new Cifrador(new Map([["k1", k()]]), "k1");
    const s = await c.cifrar("[0.1,0.2]", "rostro:A");
    expect(s.startsWith("k1.")).toBe(true);
    expect(await c.descifrar(s, "rostro:A")).toBe("[0.1,0.2]");
  });
  test("un rostro cifrado para A no se puede usar como el de B (AAD)", async () => {
    const c = new Cifrador(new Map([["k1", k()]]), "k1");
    const s = await c.cifrar("x", "rostro:A");
    expect(c.descifrar(s, "rostro:B")).rejects.toThrow();
  });
  test("rotación: la clave nueva cifra y la antigua sigue descifrando", async () => {
    const vieja = k();
    const antes = new Cifrador(new Map([["k1", vieja]]), "k1");
    const s = await antes.cifrar("dato", "ctx");
    const despues = new Cifrador(new Map([["k2", k()], ["k1", vieja]]), "k2");
    expect(await despues.descifrar(s, "ctx")).toBe("dato");
    expect(despues.necesitaRecifrar(s)).toBe(true);
    expect((await despues.cifrar("dato", "ctx")).startsWith("k2.")).toBe(true);
  });
  test("un dato alterado se detecta", async () => {
    const c = new Cifrador(new Map([["k1", k()]]), "k1");
    const s = await c.cifrar("dato", "ctx");
    const roto = s.slice(0, -3) + (s.endsWith("A") ? "B" : "A") + s.slice(-2);
    expect(c.descifrar(roto, "ctx")).rejects.toThrow();
  });
});

describe("TOTP del QR", () => {
  test("vector oficial RFC 6238 (SHA-1, T=59 s)", async () => {
    // secreto ASCII "12345678901234567890" en base32
    const secreto = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    expect(await codigoParaPaso(secreto, 1, 8)).toBe("94287082");
  });
  test("acepta el código vigente y devuelve su paso", async () => {
    const s = generarSecreto();
    const c = await codigoParaPaso(s, pasoActual());
    expect(await verificarCodigo(c, s)).toBe(pasoActual());
  });
  test("rechaza un código ya usado (anti-replay)", async () => {
    const s = generarSecreto();
    const paso = pasoActual();
    const c = await codigoParaPaso(s, paso);
    expect(await verificarCodigo(c, s, { ultimoPasoUsado: paso })).toBeNull();
  });
  test("rechaza códigos vencidos y basura", async () => {
    const s = generarSecreto();
    expect(await verificarCodigo(await codigoParaPaso(s, pasoActual() - 5), s)).toBeNull();
    expect(await verificarCodigo("12a456", s)).toBeNull();
  });
  test("formato del QR v2", () => {
    const id = crypto.randomUUID();
    expect(leerQR(`PDI1.${id}.123456`)).toEqual({ personaId: id, codigo: "123456" });
    expect(leerQR(`PDI1.${id}.12345`)).toBeNull();
    expect(leerQR(`{"userId":"x"}`)).toBeNull();
  });
});

describe("Biometría y prueba de vida", () => {
  const opts = { umbral: 0.45, margen: 0.08 };
  const rev = { muestrasMin: 5, duracionMinMs: 1500, duracionMaxMs: 20000 };

  test("los rostros sintéticos se comportan como face-api", () => {
    const a = persona();
    expect(distancia(a, variar(a))).toBeLessThan(0.3);
    expect(distancia(a, persona())).toBeGreaterThan(0.7);
  });
  test("enrolamiento exige capturas coherentes", () => {
    const a = persona();
    expect(validarEnrolamiento([1, 2, 3, 4, 5].map(() => variar(a))).ok).toBe(true);
    expect(validarEnrolamiento([variar(a), variar(a), persona()]).ok).toBe(false);
    expect(validarEnrolamiento([variar(a)]).ok).toBe(false);
  });
  test("reconoce a la persona correcta entre varias", () => {
    const [a, b, c] = [persona(), persona(), persona()];
    const r = compararContra(sesion(a), [
      { usuarioId: "A", plantillas: [variar(a), variar(a)] },
      { usuarioId: "B", plantillas: [b] },
      { usuarioId: "C", plantillas: [c] },
    ], opts);
    expect(r.ok && r.usuarioId).toBe("A");
  });
  test("rechaza a un desconocido", () => {
    const r = compararContra(sesion(persona()), [{ usuarioId: "A", plantillas: [persona()] }], opts);
    expect(r.ok).toBe(false);
  });
  test("si dos personas se parecen demasiado, no adivina (AMBIGUO)", () => {
    const a = persona();
    const gemelo = mezclar(a, persona(), 0.04);
    const r = compararContra(sesion(a), [
      { usuarioId: "A", plantillas: [a] },
      { usuarioId: "GEMELO", plantillas: [gemelo] },
    ], opts);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.codigo).toBe("AMBIGUO");
  });
  test("una foto (sin parpadeo) no cumple la prueba de vida", () => {
    expect(cumpleReto(sesion(persona(), { parpadeo: false }), "PARPADEO")).toBe(false);
    expect(cumpleReto(sesion(persona()), "PARPADEO")).toBe(true);
  });
  test("reto de giro", () => {
    expect(cumpleReto(sesion(persona(), { giro: "IZQ" }), "GIRO_IZQUIERDA")).toBe(true);
    expect(cumpleReto(sesion(persona(), { giro: "IZQ" }), "GIRO_DERECHA")).toBe(false);
  });
  test("rechaza verificaciones demasiado rápidas o con cambio de persona", () => {
    const a = persona();
    expect(revisarSesion(sesion(a, { durMs: 600 }), rev)).toBe("DURACION_INVALIDA");
    const mixta = sesion(a);
    mixta[7] = { ...mixta[7]!, descriptor: persona() };
    expect(revisarSesion(mixta, rev)).toBe("ROSTRO_INESTABLE");
    expect(revisarSesion(sesion(a, { n: 3 }), rev)).toBe("POCAS_MUESTRAS");
    expect(revisarSesion(sesion(a), rev)).toBeNull();
  });
});

describe("Login con Google: solo cuentas autorizadas", () => {
  const cfg = configPrueba({ DOMINIOS_PERMITIDOS: "" });
  const base = { iss: "https://accounts.google.com", aud: cfg.google.clientId, exp: Math.floor(Date.now() / 1000) + 300, nonce: "n1", email_verified: true };
  test("admin autorizado", () => expect(rolPara(cfg, { ...base, email: "JEFA@pdi-prueba.cl" }, "n1")).toEqual({ ok: true, correo: "jefa@pdi-prueba.cl", rol: "ADMIN" }));
  test("auditor", () => expect(rolPara(cfg, { ...base, email: "auditor@pdi-prueba.cl" }, "n1")).toMatchObject({ ok: true, rol: "AUDITOR" }));
  test("cualquier otra cuenta de Google queda fuera (antes entraba como ADMIN)", () =>
    expect(rolPara(cfg, { ...base, email: "cualquiera@gmail.com" }, "n1").ok).toBe(false));
  test("correo no verificado, audiencia, nonce y vencimiento", () => {
    expect(rolPara(cfg, { ...base, email: "jefa@pdi-prueba.cl", email_verified: false }, "n1").ok).toBe(false);
    expect(rolPara(cfg, { ...base, email: "jefa@pdi-prueba.cl", aud: "otra-app" }, "n1").ok).toBe(false);
    expect(rolPara(cfg, { ...base, email: "jefa@pdi-prueba.cl" }, "OTRO").ok).toBe(false);
    expect(rolPara(cfg, { ...base, email: "jefa@pdi-prueba.cl", exp: 1 }, "n1").ok).toBe(false);
  });
  test("con dominio institucional exigido, el claim hd debe coincidir", () => {
    const c2 = configPrueba({ DOMINIOS_PERMITIDOS: "pdi-prueba.cl" });
    const b2 = { ...base, aud: c2.google.clientId, email: "jefa@pdi-prueba.cl" };
    expect(rolPara(c2, b2, "n1").ok).toBe(false);
    expect(rolPara(c2, { ...b2, hd: "pdi-prueba.cl" }, "n1").ok).toBe(true);
  });
});

describe("Configuración: falla cerrado", () => {
  test("sin secretos no arranca", () => {
    expect(() => configPrueba({ CLAVE_SESIONES: "" })).toThrow();
    expect(() => configPrueba({ CLAVES_DATOS: "k1:corta" })).toThrow();
    expect(() => configPrueba({ CORREOS_ADMIN: "" })).toThrow();
  });
  test("producción exige https", () => {
    expect(() => configPrueba({ ENTORNO: "produccion", URL_PUBLICA: "http://x.cl" })).toThrow();
  });
});
