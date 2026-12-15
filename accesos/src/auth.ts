// Inicio de sesión de administración con Google (OpenID Connect).
// Corrige el original: allí cualquier cuenta de Google quedaba como ADMIN.
// Ahora: PKCE + state + nonce, validación de claims del id_token, correo verificado
// y lista de correos autorizados (y opcionalmente dominio institucional).

import { b64u, aleatorio, hmac, igualesTiempoConstante } from "./cripto";
import type { Config } from "./config";

export type RolAdmin = "ADMIN" | "AUDITOR";

async function sha256b64u(s: string): Promise<string> {
  return b64u.de(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
}

/** Cookie firmada y de vida corta con state, nonce y verificador PKCE. */
export async function prepararLogin(cfg: Config): Promise<{ url: string; cookie: string }> {
  const datos = { s: aleatorio(16), n: aleatorio(16), v: aleatorio(32), e: Date.now() + 10 * 60_000 };
  const cuerpo = b64u.de(new TextEncoder().encode(JSON.stringify(datos)));
  const firma = await hmac(cfg.claveSesiones, "oauth:" + cuerpo);
  const params = new URLSearchParams({
    client_id: cfg.google.clientId,
    redirect_uri: `${cfg.urlPublica}/api/auth/callback`,
    response_type: "code",
    scope: "openid email",
    state: datos.s,
    nonce: datos.n,
    code_challenge: await sha256b64u(datos.v),
    code_challenge_method: "S256",
    prompt: "select_account",
  });
  if (cfg.dominiosPermitidos.size === 1) params.set("hd", [...cfg.dominiosPermitidos][0]!);
  return {
    url: `https://accounts.google.com/o/oauth2/v2/auth?${params}`,
    cookie: `__Host-oauth=${cuerpo}.${firma}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
  };
}

export type ResultadoLogin = { ok: true; correo: string; rol: RolAdmin } | { ok: false; motivo: string; correo?: string };

/** Decide el rol a partir de los claims ya verificados. Separado para poder probarlo. */
export function rolPara(cfg: Config, claims: any, nonceEsperado: string): ResultadoLogin {
  const ahora = Math.floor(Date.now() / 1000);
  if (!["https://accounts.google.com", "accounts.google.com"].includes(claims?.iss)) return { ok: false, motivo: "Emisor inválido" };
  if (claims.aud !== cfg.google.clientId) return { ok: false, motivo: "Audiencia inválida" };
  if (typeof claims.exp !== "number" || claims.exp < ahora) return { ok: false, motivo: "Token vencido" };
  if (!claims.nonce || !igualesTiempoConstante(claims.nonce, nonceEsperado)) return { ok: false, motivo: "Nonce inválido" };
  if (claims.email_verified !== true || typeof claims.email !== "string") return { ok: false, motivo: "Correo no verificado" };
  const correo = claims.email.toLowerCase();
  if (cfg.dominiosPermitidos.size > 0 && !cfg.dominiosPermitidos.has(String(claims.hd ?? "").toLowerCase()))
    return { ok: false, motivo: "Dominio no autorizado", correo };
  if (cfg.correosAdmin.has(correo)) return { ok: true, correo, rol: "ADMIN" };
  if (cfg.correosAuditor.has(correo)) return { ok: true, correo, rol: "AUDITOR" };
  return { ok: false, motivo: "Cuenta no autorizada", correo };
}

export async function completarLogin(cfg: Config, url: URL, cookieOauth: string | null): Promise<ResultadoLogin> {
  if (!cookieOauth) return { ok: false, motivo: "Sesión de login expirada" };
  const [cuerpo, firma] = cookieOauth.split(".");
  if (!cuerpo || !firma || !igualesTiempoConstante(firma, await hmac(cfg.claveSesiones, "oauth:" + cuerpo)))
    return { ok: false, motivo: "Cookie de login inválida" };
  const datos = JSON.parse(new TextDecoder().decode(b64u.a(cuerpo)));
  if (datos.e < Date.now()) return { ok: false, motivo: "Sesión de login expirada" };
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code");
  if (!code || !igualesTiempoConstante(state, datos.s)) return { ok: false, motivo: "State inválido" };

  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: cfg.google.clientId,
      client_secret: cfg.google.clientSecret,
      code,
      code_verifier: datos.v,
      redirect_uri: `${cfg.urlPublica}/api/auth/callback`,
      grant_type: "authorization_code",
    }),
  });
  if (!r.ok) return { ok: false, motivo: "Google rechazó el código" };
  const tok = (await r.json()) as { id_token?: string };
  const partes = tok.id_token?.split(".");
  if (!partes || partes.length !== 3) return { ok: false, motivo: "Sin id_token" };
  // El id_token llega directo de Google por TLS en el canje del código, por lo que
  // OIDC Core §3.1.3.7 permite validar el emisor por TLS en vez de la firma.
  const claims = JSON.parse(new TextDecoder().decode(b64u.a(partes[1]!)));
  return rolPara(cfg, claims, datos.n);
}
