// Servidor HTTP del servicio de accesos.
// Diferencias de seguridad con el index.ts original:
//  - Sin CORS abierto (*): solo mismo origen; verificación de Origin en toda escritura.
//  - Cookies __Host- (Secure, HttpOnly); sesiones en BD (revocables), no "cookies cifradas".
//  - Ninguna clave maestra se entrega al cliente; no hay PIN por defecto ni clave de kiosko fija.
//  - Torniquetes y teléfonos se activan con un código de un solo uso y se pueden revocar.
//  - /api/qr/generate (sin autenticación) ya no existe: cada teléfono genera solo su propio QR.
//  - Errores genéricos hacia afuera; detalle solo en el log del servidor.
//  - Límite de tamaño de cuerpo y de solicitudes por IP.

import { resolve } from "node:path";
import type { Config } from "./config";
import { Repositorio, type Dispositivo, type Rol } from "./repositorio";
import { ServicioAcceso } from "./acceso";
import { validarEnrolamiento } from "./biometria";
import { completarLogin, prepararLogin, type RolAdmin } from "./auth";

const RAIZ = resolve(import.meta.dir, "..");
const MODELOS = new Set([
  "tiny_face_detector_model-weights_manifest.json",
  "tiny_face_detector_model.bin",
  "face_landmark_68_model-weights_manifest.json",
  "face_landmark_68_model.bin",
  "face_recognition_model-weights_manifest.json",
  "face_recognition_model.bin",
]);

class ErrorHttp extends Error {
  constructor(
    public estado: number,
    mensaje: string
  ) {
    super(mensaje);
  }
}

function cookie(req: Request, nombre: string): string | null {
  const m = (req.headers.get("cookie") ?? "").match(new RegExp(`(?:^|;\\s*)${nombre}=([^;]*)`));
  return m ? decodeURIComponent(m[1]!) : null;
}

const json = (datos: unknown, estado = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(datos), { status: estado, headers: { "Content-Type": "application/json; charset=utf-8", ...extra } });

async function cuerpo<T = any>(req: Request): Promise<T> {
  const largo = Number(req.headers.get("content-length") ?? "0");
  if (largo > 400_000) throw new ErrorHttp(413, "Solicitud demasiado grande");
  const texto = await req.text();
  if (texto.length > 400_000) throw new ErrorHttp(413, "Solicitud demasiado grande");
  try {
    return texto ? JSON.parse(texto) : ({} as T);
  } catch {
    throw new ErrorHttp(400, "JSON inválido");
  }
}

function texto(v: unknown, max: number, nombre: string): string {
  if (typeof v !== "string" || !v.trim() || v.length > max) throw new ErrorHttp(400, `Campo inválido: ${nombre}`);
  return v.trim();
}

function cabecerasSeguridad(cfg: Config): Record<string, string> {
  const h: Record<string, string> = {
    "Content-Security-Policy":
      "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data: blob:; " +
      "media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://accounts.google.com",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Permissions-Policy": "camera=(self), microphone=(), geolocation=()",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cache-Control": "no-store",
  };
  if (cfg.entorno === "produccion") h["Strict-Transport-Security"] = "max-age=63072000; includeSubDomains";
  return h;
}

// Límite simple por IP (en producción se suma Cloud Armor delante).
class Limitador {
  private cubos = new Map<string, { n: number; desde: number }>();
  permitir(clave: string, max: number, ventanaMs = 60_000): boolean {
    const ahora = Date.now();
    const c = this.cubos.get(clave);
    if (!c || ahora - c.desde > ventanaMs) {
      this.cubos.set(clave, { n: 1, desde: ahora });
      if (this.cubos.size > 50_000) this.cubos.clear();
      return true;
    }
    c.n++;
    return c.n <= max;
  }
}

export interface App {
  fetch: (req: Request, ip?: string) => Promise<Response>;
  repo: Repositorio;
  acceso: ServicioAcceso;
}

export async function crearApp(cfg: Config, repo: Repositorio, opciones: { clienteJs?: string } = {}): Promise<App> {
  const acceso = new ServicioAcceso(repo, cfg);
  const limitador = new Limitador();
  const seguridad = cabecerasSeguridad(cfg);
  const clienteJs = opciones.clienteJs ?? "";
  const shell = (vista: string) => `<!DOCTYPE html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Control de acceso · Prototipo académico</title><link rel="stylesheet" href="/app.css"></head>
<body data-vista="${vista}"><div id="app"></div>
${vista === "torniquete" || vista === "admin" ? '<script src="/vendor/face-api.js"></script>' : ""}
<script type="module" src="/app.js"></script></body></html>`;

  async function sesionAdmin(req: Request, roles: RolAdmin[]): Promise<{ correo: string; rol: RolAdmin }> {
    const s = await repo.sesion(cookie(req, "__Host-sesion") ?? "");
    if (!s) throw new ErrorHttp(401, "Inicie sesión");
    // El rol se vuelve a comprobar contra la configuración vigente: si a alguien se le quita
    // el acceso, su sesión abierta deja de servir de inmediato (no espera 8 h).
    const vigente = cfg.correosAdmin.has(s.correo) ? "ADMIN" : cfg.correosAuditor.has(s.correo) ? "AUDITOR" : null;
    if (!vigente || vigente !== s.rol) {
      await repo.cerrarSesion(cookie(req, "__Host-sesion")!);
      throw new ErrorHttp(401, "Su acceso cambió. Inicie sesión nuevamente");
    }
    if (!roles.includes(s.rol as RolAdmin)) throw new ErrorHttp(403, "Sin permiso para esta acción");
    return s as { correo: string; rol: RolAdmin };
  }

  async function dispositivo(req: Request, tipo: Dispositivo["tipo"], ip: string): Promise<Dispositivo> {
    if (tipo === "TORNIQUETE" && cfg.ipsTorniquetes.length && !cfg.ipsTorniquetes.some((p) => ip.startsWith(p)))
      throw new ErrorHttp(401, "Dispositivo no autorizado desde esta red");
    const d = await repo.dispositivoPorToken(cookie(req, "__Host-disp") ?? "");
    if (!d || d.tipo !== tipo) throw new ErrorHttp(401, "Dispositivo no autorizado");
    return d;
  }

  async function manejar(req: Request, ip: string): Promise<Response> {
    const url = new URL(req.url);
    const ruta = url.pathname;
    const m = req.method;

    // Protección CSRF: toda escritura debe venir de nuestro propio origen.
    if (m !== "GET" && m !== "HEAD") {
      const origen = req.headers.get("origin");
      if (origen !== cfg.urlPublica) throw new ErrorHttp(403, "Origen no permitido");
    }
    const sensible = ruta.startsWith("/api/auth") || ruta === "/api/dispositivos/activar";
    if (!limitador.permitir(`${ip}:${sensible ? "s" : "g"}`, sensible ? 10 : 600)) throw new ErrorHttp(429, "Demasiadas solicitudes");

    // ---------- páginas y archivos ----------
    if (m === "GET") {
      if (ruta === "/") return Response.redirect(`${cfg.urlPublica}/admin`, 302);
      if (ruta === "/admin" || ruta === "/torniquete" || ruta === "/credencial")
        return new Response(shell(ruta.slice(1)), { headers: { "Content-Type": "text/html; charset=utf-8" } });
      if (ruta === "/app.js") return new Response(clienteJs, { headers: { "Content-Type": "text/javascript; charset=utf-8" } });
      if (ruta === "/app.css") return new Response(Bun.file(resolve(RAIZ, "src/cliente/app.css")), { headers: { "Content-Type": "text/css" } });
      if (ruta === "/vendor/face-api.js")
        return new Response(Bun.file(resolve(RAIZ, "node_modules/@vladmandic/face-api/dist/face-api.js")), {
          headers: { "Content-Type": "text/javascript" },
        });
      if (ruta.startsWith("/modelos/")) {
        const nombre = ruta.slice("/modelos/".length);
        if (!MODELOS.has(nombre)) throw new ErrorHttp(404, "No encontrado");
        return new Response(Bun.file(resolve(RAIZ, "node_modules/@vladmandic/face-api/model", nombre)));
      }
      if (ruta === "/salud") return json({ ok: true });
    }

    // ---------- login administración ----------
    if (m === "GET" && ruta === "/api/auth/login") {
      if (!cfg.google.clientId) throw new ErrorHttp(503, "Login con Google no configurado");
      const { url: destino, cookie: c } = await prepararLogin(cfg);
      return new Response(null, { status: 302, headers: { Location: destino, "Set-Cookie": c } });
    }
    if (m === "GET" && ruta === "/api/auth/callback") {
      const r = await completarLogin(cfg, url, cookie(req, "__Host-oauth"));
      const borrar = "__Host-oauth=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0";
      if (!r.ok) {
        await repo.auditar(r.correo ?? "desconocido", "LOGIN_RECHAZADO", null, { motivo: r.motivo, ip });
        return new Response("Acceso no autorizado. Solicite habilitación a la jefatura.", { status: 403, headers: { "Set-Cookie": borrar } });
      }
      const id = await repo.crearSesion(r.correo, r.rol);
      await repo.auditar(r.correo, "LOGIN", null, { rol: r.rol, ip });
      const h = new Headers({ Location: `${cfg.urlPublica}/admin` });
      h.append("Set-Cookie", borrar);
      h.append("Set-Cookie", `__Host-sesion=${id}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=28800`);
      return new Response(null, { status: 302, headers: h });
    }
    if (m === "POST" && ruta === "/api/auth/salir") {
      const id = cookie(req, "__Host-sesion");
      if (id) await repo.cerrarSesion(id);
      return json({ ok: true }, 200, { "Set-Cookie": "__Host-sesion=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0" });
    }
    if (m === "GET" && ruta === "/api/auth/yo") {
      const s = await repo.sesion(cookie(req, "__Host-sesion") ?? "");
      return s ? json(s) : json({ error: "Sin sesión" }, 401);
    }

    // ---------- administración (ADMIN) ----------
    if (ruta === "/api/personas" && m === "GET") {
      await sesionAdmin(req, ["ADMIN", "AUDITOR"]);
      return json(await repo.listarPersonas());
    }
    if (ruta === "/api/personas" && m === "POST") {
      const s = await sesionAdmin(req, ["ADMIN"]);
      const b = await cuerpo(req);
      const rol = b.rol as Rol;
      if (!["FUNCIONARIO", "JEFATURA", "VISITA"].includes(rol)) throw new ErrorHttp(400, "Rol inválido");
      const identificador = texto(b.identificador, 40, "identificador");
      if (await repo.personaPorIdentificador(identificador)) throw new ErrorHttp(409, "Ya existe esa persona");
      const p = await repo.crearPersona({ identificador, nombre: texto(b.nombre, 120, "nombre"), rol });
      await repo.auditar(s.correo, "PERSONA_CREADA", p.id, { rol });
      return json(p, 201);
    }
    let mm = ruta.match(/^\/api\/personas\/([0-9a-f-]{36})(\/[a-z]+)?$/);
    if (mm) {
      const [, id, sub] = mm;
      const s = await sesionAdmin(req, ["ADMIN"]);
      const p = await repo.persona(id!);
      if (!p) throw new ErrorHttp(404, "Persona no encontrada");
      if (!sub && m === "DELETE") {
        await repo.eliminarPersona(p.id);
        await repo.auditar(s.correo, "PERSONA_ELIMINADA", p.id);
        return json({ ok: true });
      }
      if (sub === "/estado" && m === "PATCH") {
        const b = await cuerpo(req);
        if (b.estado !== "ACTIVA" && b.estado !== "SUSPENDIDA") throw new ErrorHttp(400, "Estado inválido");
        await repo.cambiarEstado(p.id, b.estado);
        await repo.auditar(s.correo, "PERSONA_ESTADO", p.id, { estado: b.estado });
        return json({ ok: true });
      }
      if (sub === "/rostro" && m === "POST") {
        const b = await cuerpo(req);
        if (b.consentimiento !== true) throw new ErrorHttp(400, "Falta el consentimiento expreso de la persona");
        const v = validarEnrolamiento(b.capturas);
        if (!v.ok) throw new ErrorHttp(400, v.motivo);
        await repo.guardarPlantillas(p.id, b.capturas, "face-api-128d", new Date().toISOString());
        await repo.auditar(s.correo, "ROSTRO_ENROLADO", p.id, { capturas: b.capturas.length });
        return json({ ok: true });
      }
      if (sub === "/rostro" && m === "DELETE") {
        await repo.eliminarPlantillas(p.id);
        await repo.auditar(s.correo, "ROSTRO_ELIMINADO", p.id);
        return json({ ok: true });
      }
      if (sub === "/telefono" && m === "POST") {
        if (p.estado !== "ACTIVA") throw new ErrorHttp(409, "La persona está suspendida");
        const r = await repo.crearDispositivo({ tipo: "TELEFONO", puerta_id: null, persona_id: p.id, nombre: `Teléfono de ${p.nombre}` });
        await repo.auditar(s.correo, "TELEFONO_CODIGO", p.id, { dispositivo: r.id });
        return json({ codigo: r.codigo, vence_en_minutos: 10 });
      }
      if (sub === "/permisos" && m === "POST") {
        const b = await cuerpo(req);
        const puerta = await repo.puerta(texto(b.puertaId, 40, "puertaId"));
        if (!puerta) throw new ErrorHttp(404, "Puerta no encontrada");
        if (b.permitir) await repo.darPermiso(p.id, puerta.id);
        else await repo.quitarPermiso(p.id, puerta.id);
        await repo.auditar(s.correo, b.permitir ? "PERMISO_OTORGADO" : "PERMISO_QUITADO", p.id, { puerta: puerta.id });
        return json({ ok: true });
      }
    }

    if (ruta === "/api/permisos" && m === "GET") {
      await sesionAdmin(req, ["ADMIN", "AUDITOR"]);
      return json(await repo.listarPermisos());
    }
    if (ruta === "/api/puertas" && m === "GET") {
      await sesionAdmin(req, ["ADMIN", "AUDITOR"]);
      return json(await repo.listarPuertas());
    }
    if (ruta === "/api/puertas" && m === "POST") {
      const s = await sesionAdmin(req, ["ADMIN"]);
      const b = await cuerpo(req);
      if (!["COMUN", "SENSIBLE"].includes(b.nivel) || !["ENTRADA", "SALIDA", "AMBOS"].includes(b.sentido))
        throw new ErrorHttp(400, "Nivel o sentido inválido");
      const p = await repo.crearPuerta({ nombre: texto(b.nombre, 80, "nombre"), nivel: b.nivel, sentido: b.sentido });
      await repo.auditar(s.correo, "PUERTA_CREADA", p.id, b);
      return json(p, 201);
    }

    if (ruta === "/api/dispositivos" && m === "GET") {
      await sesionAdmin(req, ["ADMIN", "AUDITOR"]);
      return json(await repo.listarDispositivos());
    }
    if (ruta === "/api/dispositivos" && m === "POST") {
      const s = await sesionAdmin(req, ["ADMIN"]);
      const b = await cuerpo(req);
      const puerta = await repo.puerta(texto(b.puertaId, 40, "puertaId"));
      if (!puerta) throw new ErrorHttp(404, "Puerta no encontrada");
      const r = await repo.crearDispositivo({ tipo: "TORNIQUETE", puerta_id: puerta.id, persona_id: null, nombre: texto(b.nombre, 80, "nombre") });
      await repo.auditar(s.correo, "TORNIQUETE_CODIGO", r.id, { puerta: puerta.id });
      return json({ id: r.id, codigo: r.codigo, vence_en_minutos: 10 }, 201);
    }
    mm = ruta.match(/^\/api\/dispositivos\/([0-9a-f-]{36})\/revocar$/);
    if (mm && m === "POST") {
      const s = await sesionAdmin(req, ["ADMIN"]);
      await repo.revocarDispositivo(mm[1]!);
      await repo.auditar(s.correo, "DISPOSITIVO_REVOCADO", mm[1]!);
      return json({ ok: true });
    }

    if (ruta === "/api/eventos" && m === "GET") {
      const s = await sesionAdmin(req, ["ADMIN", "AUDITOR"]);
      const desde = url.searchParams.get("desde") ?? undefined;
      const hasta = url.searchParams.get("hasta") ?? undefined;
      await repo.auditar(s.correo, "CONSULTA_EVENTOS", null, { desde, hasta });
      return json(await repo.listarEventos({ desde, hasta }));
    }
    if (ruta === "/api/auditoria" && m === "GET") {
      await sesionAdmin(req, ["ADMIN", "AUDITOR"]);
      return json({ registros: await repo.listarAuditoria(), alterada_desde: await repo.verificarAuditoria() });
    }

    // ---------- dispositivos (torniquete / teléfono) ----------
    if (ruta === "/api/dispositivos/activar" && m === "POST") {
      const b = await cuerpo(req);
      const r = await repo.activarDispositivo(texto(b.codigo, 20, "codigo"));
      if (!r) {
        await repo.auditar("dispositivo", "ACTIVACION_FALLIDA", null, { ip });
        throw new ErrorHttp(400, "Código inválido o vencido");
      }
      const c = `__Host-disp=${r.token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${30 * 86400}`;
      await repo.auditar("dispositivo", "DISPOSITIVO_ACTIVADO", r.dispositivo.id, { ip });
      if (r.dispositivo.tipo === "TELEFONO") {
        // Secreto nuevo en cada activación: un teléfono anterior deja de servir.
        const secreto = await repo.emitirSecretoQR(r.dispositivo.persona_id!);
        return json({ tipo: "TELEFONO", personaId: r.dispositivo.persona_id, secreto }, 200, { "Set-Cookie": c });
      }
      return json({ tipo: "TORNIQUETE" }, 200, { "Set-Cookie": c });
    }

    if (ruta === "/api/torniquete/yo" && m === "GET") {
      const d = await dispositivo(req, "TORNIQUETE", ip);
      const p = d.puerta_id ? await repo.puerta(d.puerta_id) : null;
      return json({ nombre: d.nombre, puerta: p });
    }
    if (ruta === "/api/acceso/desafio" && m === "POST") {
      const d = await dispositivo(req, "TORNIQUETE", ip);
      const b = await cuerpo(req);
      return json(await acceso.iniciar(d, typeof b.qr === "string" ? b.qr.slice(0, 200) : undefined));
    }
    if (ruta === "/api/acceso/rostro" && m === "POST") {
      const d = await dispositivo(req, "TORNIQUETE", ip);
      const b = await cuerpo(req);
      return json(await acceso.verificarRostro(d, b.desafio, b.muestras));
    }
    if (ruta === "/api/acceso/qr" && m === "POST") {
      const d = await dispositivo(req, "TORNIQUETE", ip);
      const b = await cuerpo(req);
      return json(await acceso.accesoSoloQR(d, texto(b.qr, 200, "qr")));
    }

    if (ruta === "/api/credencial/yo" && m === "GET") {
      const d = await dispositivo(req, "TELEFONO", ip);
      const p = await repo.persona(d.persona_id!);
      if (!p || p.estado !== "ACTIVA") throw new ErrorHttp(403, "Credencial suspendida");
      return json({ nombre: p.nombre, presencia: await repo.presencia(p.id) });
    }

    throw new ErrorHttp(404, "No encontrado");
  }

  return {
    repo,
    acceso,
    async fetch(req: Request, ip = "local") {
      let res: Response;
      try {
        res = await manejar(req, ip);
      } catch (e: any) {
        if (e instanceof ErrorHttp) res = json({ error: e.message }, e.estado);
        else {
          const ref = crypto.randomUUID().slice(0, 8);
          console.error(`[error ${ref}]`, e);
          res = json({ error: `Error interno (ref ${ref})` }, 500);
        }
      }
      const h = new Headers(res.headers);
      for (const [k, v] of Object.entries(seguridad)) if (!h.has(k) || k === "Cache-Control") h.set(k, v);
      return new Response(res.body, { status: res.status, headers: h });
    },
  };
}
