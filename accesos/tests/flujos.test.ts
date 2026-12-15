// Pruebas de extremo a extremo contra el servidor (sin red): torniquete, QR, admin y ataques.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cliente, entorno, ORIGEN, persona, sesion, variar } from "./ayuda";
import { codigoParaPaso, pasoActual } from "../src/totp";

let E: Awaited<ReturnType<typeof entorno>>;
let admin: ReturnType<typeof cliente>;

async function preparar(nivel: "COMUN" | "SENSIBLE" = "COMUN", sentido = "AMBOS") {
  const puerta = (await admin.pedir("POST", "/api/puertas", { nombre: "Sala de archivo", nivel, sentido })).datos;
  const p = (await admin.pedir("POST", "/api/personas", { identificador: "11111111-1", nombre: "Ana María Rojas", rol: "FUNCIONARIO" })).datos;
  const rostro = persona();
  const enr = await admin.pedir("POST", `/api/personas/${p.id}/rostro`, { capturas: [1, 2, 3, 4, 5].map(() => variar(rostro)), consentimiento: true });
  expect(enr.estado).toBe(200);
  await admin.pedir("POST", `/api/personas/${p.id}/permisos`, { puertaId: puerta.id, permitir: true });
  const cod = (await admin.pedir("POST", "/api/dispositivos", { puertaId: puerta.id, nombre: "T1" })).datos.codigo;
  const torniquete = cliente(E.app);
  expect((await torniquete.pedir("POST", "/api/dispositivos/activar", { codigo: cod })).estado).toBe(200);
  return { puerta, p, rostro, torniquete };
}

async function pasarRostro(t: ReturnType<typeof cliente>, rostro: number[], qr?: string) {
  const d = (await t.pedir("POST", "/api/acceso/desafio", qr ? { qr } : {})).datos;
  if (!d.desafio) return d;
  const giro = d.reto === "GIRO_IZQUIERDA" ? "IZQ" : d.reto === "GIRO_DERECHA" ? "DER" : undefined;
  return (await t.pedir("POST", "/api/acceso/rostro", { desafio: d.desafio, muestras: sesion(rostro, { giro }) })).datos;
}

async function qrDe(t: ReturnType<typeof cliente>, personaId: string) {
  const cod = (await admin.pedir("POST", `/api/personas/${personaId}/telefono`)).datos.codigo;
  const tel = cliente(E.app);
  const r = (await tel.pedir("POST", "/api/dispositivos/activar", { codigo: cod })).datos;
  return { tel, secreto: r.secreto as string, qr: async (paso = pasoActual()) => `PDI1.${personaId}.${await codigoParaPaso(r.secreto, paso)}` };
}

afterEach(async () => {
  await E?.db.close();
});

beforeEach(async () => {
  E = await entorno();
  const id = await E.repo.crearSesion("jefa@pdi-prueba.cl", "ADMIN");
  admin = cliente(E.app, `__Host-sesion=${id}`);
});

describe("Torniquete automático (sin botones)", () => {
  test("la puerta abre sola: ENTRADA y luego SALIDA según presencia", async () => {
    const { rostro, torniquete } = await preparar();
    const r1 = await pasarRostro(torniquete, rostro);
    expect(r1).toMatchObject({ concedido: true, sentido: "ENTRADA", saludo: "Ana M." });
    const r2 = await pasarRostro(torniquete, rostro);
    expect(r2).toMatchObject({ concedido: true, sentido: "SALIDA" });
  });

  test("puerta solo de entrada aplica anti-passback", async () => {
    const { rostro, torniquete } = await preparar("COMUN", "ENTRADA");
    expect((await pasarRostro(torniquete, rostro)).concedido).toBe(true);
    expect(await pasarRostro(torniquete, rostro)).toMatchObject({ concedido: false, codigo: "ANTIPASSBACK" });
  });

  test("un desconocido no entra y queda registrado", async () => {
    const { torniquete } = await preparar();
    expect(await pasarRostro(torniquete, persona())).toMatchObject({ concedido: false, codigo: "NO_COINCIDE" });
    const ev = (await admin.pedir("GET", "/api/eventos")).datos;
    expect(ev[0]).toMatchObject({ resultado: "DENEGADO", codigo: "NO_COINCIDE" });
  });

  test("una foto (sin parpadeo) no abre la puerta", async () => {
    const { rostro, torniquete } = await preparar();
    const d = (await torniquete.pedir("POST", "/api/acceso/desafio", {})).datos;
    const r = (await torniquete.pedir("POST", "/api/acceso/rostro", { desafio: d.desafio, muestras: sesion(rostro, { parpadeo: false }) })).datos;
    expect(r).toMatchObject({ concedido: false, codigo: "RETO_NO_CUMPLIDO" });
  });

  test("un desafío no se puede reutilizar (repetir una grabación)", async () => {
    const { rostro, torniquete } = await preparar();
    const d = (await torniquete.pedir("POST", "/api/acceso/desafio", {})).datos;
    const m = sesion(rostro);
    expect((await torniquete.pedir("POST", "/api/acceso/rostro", { desafio: d.desafio, muestras: m })).datos.concedido).toBe(true);
    expect((await torniquete.pedir("POST", "/api/acceso/rostro", { desafio: d.desafio, muestras: m })).datos.codigo).toBe("DESAFIO_INVALIDO");
  });

  test("sin permiso para la puerta o suspendida: no entra", async () => {
    const { p, puerta, rostro, torniquete } = await preparar();
    await admin.pedir("PATCH", `/api/personas/${p.id}/estado`, { estado: "SUSPENDIDA" });
    expect((await pasarRostro(torniquete, rostro)).concedido).toBe(false);
    await admin.pedir("PATCH", `/api/personas/${p.id}/estado`, { estado: "ACTIVA" });
    await admin.pedir("POST", `/api/personas/${p.id}/permisos`, { puertaId: puerta.id, permitir: false });
    expect((await pasarRostro(torniquete, rostro)).concedido).toBe(false);
  });

  test("5 fallos seguidos: el torniquete se enfría 30 s (frena ataques con fotos)", async () => {
    const { rostro, torniquete } = await preparar();
    for (let i = 0; i < 5; i++) await pasarRostro(torniquete, persona());
    expect(await pasarRostro(torniquete, rostro)).toMatchObject({ concedido: false, codigo: "ENFRIAMIENTO" });
  });

  test("puerta SENSIBLE exige QR + rostro (1:1)", async () => {
    const { p, rostro, torniquete } = await preparar("SENSIBLE");
    expect((await torniquete.pedir("POST", "/api/acceso/desafio", {})).datos.codigo).toBe("QR_SOLO_NO_PERMITIDO");
    expect((await torniquete.pedir("POST", "/api/acceso/qr", { qr: "x" })).datos.concedido).toBe(false);
    const { qr } = await qrDe(torniquete, p.id);
    expect(await pasarRostro(torniquete, rostro, await qr())).toMatchObject({ concedido: true });
  });

  test("QR propio + rostro de otra persona: denegado", async () => {
    const { p, torniquete } = await preparar("SENSIBLE");
    const { qr } = await qrDe(torniquete, p.id);
    expect((await pasarRostro(torniquete, persona(), await qr())).concedido).toBe(false);
  });
});

describe("Credencial QR en el teléfono", () => {
  test("respaldo solo-QR en puerta común, y el mismo QR no sirve dos veces", async () => {
    const { p, torniquete } = await preparar();
    const { qr } = await qrDe(torniquete, p.id);
    const q = await qr();
    expect((await torniquete.pedir("POST", "/api/acceso/qr", { qr: q })).datos).toMatchObject({ concedido: true, sentido: "ENTRADA" });
    expect((await torniquete.pedir("POST", "/api/acceso/qr", { qr: q })).datos.codigo).toBe("QR_REUSADO");
  });

  test("al reactivar el teléfono, el secreto anterior deja de servir", async () => {
    const { p, torniquete } = await preparar();
    const viejo = await qrDe(torniquete, p.id);
    await qrDe(torniquete, p.id);
    expect((await torniquete.pedir("POST", "/api/acceso/qr", { qr: await viejo.qr() })).datos.concedido).toBe(false);
  });

  test("el teléfono solo recibe su propio secreto (nunca una clave maestra)", async () => {
    const { p, torniquete } = await preparar();
    const cod = (await admin.pedir("POST", `/api/personas/${p.id}/telefono`)).datos.codigo;
    const r = (await cliente(E.app).pedir("POST", "/api/dispositivos/activar", { codigo: cod })).datos;
    expect(Object.keys(r).sort()).toEqual(["personaId", "secreto", "tipo"]);
    expect(r.secreto).toMatch(/^[A-Z2-7]{32}$/);
  });

  test("el teléfono no sirve como torniquete", async () => {
    const { p, torniquete } = await preparar();
    const { tel } = await qrDe(torniquete, p.id);
    expect((await tel.pedir("POST", "/api/acceso/desafio", {})).estado).toBe(401);
    expect((await tel.pedir("GET", "/api/credencial/yo")).datos.nombre).toBe("Ana María Rojas");
  });
});

describe("Seguridad del servidor", () => {
  test("los rostros nunca salen del servidor ni quedan en claro en la BD", async () => {
    await preparar();
    const txt = JSON.stringify((await admin.pedir("GET", "/api/personas")).datos);
    expect(txt).not.toContain("cifrado");
    const [f] = (await E.db`SELECT cifrado FROM plantillas LIMIT 1`) as any[];
    expect(f.cifrado.startsWith("k1.")).toBe(true);
    const [q] = (await E.db`SELECT secreto_cifrado FROM credenciales_qr LIMIT 1`) as any[];
    expect(q).toBeUndefined(); // aún no se emitió teléfono
  });

  test("sin sesión no hay administración; el auditor solo lee", async () => {
    expect((await cliente(E.app).pedir("GET", "/api/personas")).estado).toBe(401);
    const id = await E.repo.crearSesion("auditor@pdi-prueba.cl", "AUDITOR");
    const aud = cliente(E.app, `__Host-sesion=${id}`);
    expect((await aud.pedir("GET", "/api/eventos")).estado).toBe(200);
    expect((await aud.pedir("POST", "/api/personas", { identificador: "x", nombre: "y", rol: "VISITA" })).estado).toBe(403);
  });

  test("CSRF: escrituras sin Origin propio se rechazan", async () => {
    const r = await admin.pedir("POST", "/api/puertas", { nombre: "X", nivel: "COMUN", sentido: "AMBOS" }, { origin: "https://malicioso.com" });
    expect(r.estado).toBe(403);
  });

  test("el código de activación sirve una sola vez y un dispositivo revocado deja de funcionar", async () => {
    const puerta = (await admin.pedir("POST", "/api/puertas", { nombre: "P", nivel: "COMUN", sentido: "AMBOS" })).datos;
    const r = (await admin.pedir("POST", "/api/dispositivos", { puertaId: puerta.id, nombre: "T" })).datos;
    const t = cliente(E.app);
    expect((await t.pedir("POST", "/api/dispositivos/activar", { codigo: r.codigo })).estado).toBe(200);
    expect((await cliente(E.app).pedir("POST", "/api/dispositivos/activar", { codigo: r.codigo })).estado).toBe(400);
    expect((await t.pedir("GET", "/api/torniquete/yo")).estado).toBe(200);
    await admin.pedir("POST", `/api/dispositivos/${r.id}/revocar`);
    expect((await t.pedir("GET", "/api/torniquete/yo")).estado).toBe(401);
  });

  test("ya no existen las rutas inseguras del proyecto original", async () => {
    for (const [m, ruta] of [["POST", "/api/qr/generate"], ["GET", "/api/kiosk/offline-bundle"], ["POST", "/api/auth/admin-pin"], ["GET", "/api/users/biometric-templates"], ["POST", "/api/worker/bootstrap"]])
      expect((await cliente(E.app).pedir(m!, ruta!, m === "POST" ? {} : undefined)).estado).toBe(404);
  });

  test("cabeceras de seguridad y cookies __Host-", async () => {
    const r = await cliente(E.app).pedir("GET", "/admin");
    expect(r.r.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(r.r.headers.get("access-control-allow-origin")).toBeNull();
    const puerta = (await admin.pedir("POST", "/api/puertas", { nombre: "P", nivel: "COMUN", sentido: "AMBOS" })).datos;
    const cod = (await admin.pedir("POST", "/api/dispositivos", { puertaId: puerta.id, nombre: "T" })).datos.codigo;
    const a = await cliente(E.app).pedir("POST", "/api/dispositivos/activar", { codigo: cod });
    expect(a.r.headers.get("set-cookie")).toMatch(/^__Host-disp=.+HttpOnly; Secure; SameSite=Strict/);
  });

  test("enrolar exige consentimiento expreso y capturas coherentes", async () => {
    const p = (await admin.pedir("POST", "/api/personas", { identificador: "2", nombre: "B", rol: "VISITA" })).datos;
    const a = persona();
    expect((await admin.pedir("POST", `/api/personas/${p.id}/rostro`, { capturas: [a, a, a] })).estado).toBe(400);
    expect((await admin.pedir("POST", `/api/personas/${p.id}/rostro`, { capturas: [a, persona(), a], consentimiento: true })).estado).toBe(400);
  });

  test("entradas malformadas no botan el servidor", async () => {
    const { torniquete } = await preparar();
    const d = (await torniquete.pedir("POST", "/api/acceso/desafio", {})).datos;
    const r = await torniquete.pedir("POST", "/api/acceso/rostro", { desafio: d.desafio, muestras: [{ descriptor: "x" }] });
    expect(r.datos.concedido).toBe(false);
    const g = await E.app.fetch(new Request(ORIGEN + "/api/personas", { method: "POST", headers: { origin: ORIGEN, cookie: admin.cookies }, body: "{no json" }));
    expect(g.status).toBe(400);
  });
});

describe("Auditoría y concurrencia", () => {
  test("la auditoría encadenada detecta una fila alterada", async () => {
    await preparar();
    expect((await admin.pedir("GET", "/api/auditoria")).datos.alterada_desde).toBeNull();
    await E.db`UPDATE auditoria SET actor = ${"otro@x.cl"} WHERE seq = 2`;
    expect((await admin.pedir("GET", "/api/auditoria")).datos.alterada_desde).toBe(2);
  });

  test("dos torniquetes con el mismo QR al mismo tiempo: solo uno abre", async () => {
    const { p, torniquete } = await preparar();
    const { qr } = await qrDe(torniquete, p.id);
    const q = await qr();
    const rs = await Promise.all([1, 2, 3].map(() => torniquete.pedir("POST", "/api/acceso/qr", { qr: q })));
    expect(rs.filter((r) => r.datos.concedido).length).toBe(1);
  });

  test("anti-passback atómico: dos entradas simultáneas, solo una cuenta", async () => {
    const p = await E.repo.crearPersona({ identificador: "9", nombre: "C", rol: "FUNCIONARIO" });
    const rs = await Promise.all([1, 2, 3, 4].map(() => E.repo.moverPresencia(p.id, "ENTRADA")));
    expect(rs.filter(Boolean).length).toBe(1);
  });
});

describe("Segunda auditoría de seguridad", () => {
  test("si la persona se queda frente a la cámara, no se le marca una SALIDA falsa", async () => {
    await E.db.close();
    E = await entorno({ REPETICION_MS: "60000" });
    const id = await E.repo.crearSesion("jefa@pdi-prueba.cl", "ADMIN");
    admin = cliente(E.app, `__Host-sesion=${id}`);
    const { p, rostro, torniquete } = await preparar();
    expect((await pasarRostro(torniquete, rostro)).sentido).toBe("ENTRADA");
    expect(await pasarRostro(torniquete, rostro)).toMatchObject({ concedido: false, codigo: "YA_REGISTRADO" });
    expect(await E.repo.presencia(p.id)).toBe("DENTRO");
  });

  test("revocar el teléfono invalida su QR aunque el teléfono siga generando códigos sin red", async () => {
    const { p, torniquete } = await preparar();
    const { qr } = await qrDe(torniquete, p.id);
    const disp = ((await admin.pedir("GET", "/api/dispositivos")).datos as any[]).find((d) => d.tipo === "TELEFONO" && Number(d.activado));
    await admin.pedir("POST", `/api/dispositivos/${disp.id}/revocar`);
    expect((await torniquete.pedir("POST", "/api/acceso/qr", { qr: await qr() })).datos).toMatchObject({ concedido: false, codigo: "QR_INVALIDO" });
  });

  test("suspender a la persona también invalida su QR", async () => {
    const { p, torniquete } = await preparar();
    const { qr } = await qrDe(torniquete, p.id);
    await admin.pedir("PATCH", `/api/personas/${p.id}/estado`, { estado: "SUSPENDIDA" });
    await admin.pedir("PATCH", `/api/personas/${p.id}/estado`, { estado: "ACTIVA" });
    expect((await torniquete.pedir("POST", "/api/acceso/qr", { qr: await qr() })).datos.concedido).toBe(false);
  });

  test("quitar un correo de la lista corta su sesión abierta de inmediato", async () => {
    const id = await E.repo.crearSesion("exjefe@pdi-prueba.cl", "ADMIN"); // ya no está en CORREOS_ADMIN
    const c = cliente(E.app, `__Host-sesion=${id}`);
    expect((await c.pedir("GET", "/api/personas")).estado).toBe(401);
    expect(await E.repo.sesion(id)).toBeNull();
  });

  test("el enfriamiento vive en la base de datos (sirve con varias instancias)", async () => {
    const { rostro, torniquete } = await preparar();
    for (let i = 0; i < 5; i++) await pasarRostro(torniquete, persona());
    // una instancia "nueva" del servicio, con la misma BD
    const { ServicioAcceso } = await import("../src/acceso");
    const otra = new ServicioAcceso(E.repo, E.cfg);
    const disp = ((await admin.pedir("GET", "/api/dispositivos")).datos as any[]).find((d) => d.tipo === "TORNIQUETE");
    const r = await otra.iniciar({ id: disp.id, tipo: "TORNIQUETE", puerta_id: disp.puerta_id, persona_id: null, nombre: "T1" });
    expect(r).toMatchObject({ codigo: "ENFRIAMIENTO" });
    void rostro;
  });

  test("la auditoría está sellada con clave: rehacer los hashes sin ella se detecta", async () => {
    await preparar();
    const filas = (await E.db`SELECT * FROM auditoria ORDER BY seq`) as any[];
    // un atacante con acceso a la BD cambia una fila y recalcula la cadena con SHA-256 sin clave
    const { sha256 } = await import("../src/cripto");
    let previo = "GENESIS";
    for (const f of filas) {
      const actor = f.seq === 2 ? "inocente@x.cl" : f.actor;
      const hash = await sha256(JSON.stringify([previo, Number(f.seq), f.ocurrido, actor, f.accion, f.objeto, f.detalle]));
      await E.db`UPDATE auditoria SET actor = ${actor}, hash_previo = ${previo}, hash = ${hash} WHERE seq = ${f.seq}`;
      previo = hash;
    }
    expect((await admin.pedir("GET", "/api/auditoria")).datos.alterada_desde).toBe(1);
  });

  test("torniquetes restringidos a la red del recinto", async () => {
    await E.db.close();
    E = await entorno({ IPS_TORNIQUETES: "10.20." });
    const id = await E.repo.crearSesion("jefa@pdi-prueba.cl", "ADMIN");
    admin = cliente(E.app, `__Host-sesion=${id}`);
    const { torniquete } = await preparar(); // el cliente de prueba llega con ip "local"
    expect((await torniquete.pedir("POST", "/api/acceso/desafio", {})).estado).toBe(401);
  });
});
