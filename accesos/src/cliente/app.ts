// Cliente web: /torniquete (kiosko automático), /credencial (teléfono) y /admin (consola).
// Todo texto que viene del servidor se inserta con textContent (nunca innerHTML) para evitar XSS.
// No se usan alert/confirm: bloquean la pantalla del kiosko.

import QRCode from "qrcode";
import jsQR from "jsqr";
import { MotorAcceso } from "./motorAcceso";
import { analizar, cargarModelos, encenderCamara } from "./vision";
import { codigoParaPaso, pasoActual } from "../totp";

// ---------------- utilidades ----------------
type Hijo = Node | string | null | undefined | false;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, any> = {}, ...hijos: (Hijo | null)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (v !== undefined && v !== null && v !== false) el.setAttribute(k, String(v));
  }
  for (const c of hijos) if (c) el.append(c);
  return el;
}

async function api<T = any>(ruta: string, metodo = "GET", cuerpo?: unknown): Promise<T> {
  const r = await fetch(ruta, {
    method: metodo,
    headers: cuerpo ? { "Content-Type": "application/json" } : {},
    body: cuerpo ? JSON.stringify(cuerpo) : undefined,
    credentials: "same-origin",
  });
  const datos = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(datos.error ?? `Error ${r.status}`), { estado: r.status });
  return datos as T;
}

const raiz = document.getElementById("app")!;
const vista = document.body.dataset.vista;
const pie = () => h("p", { class: "pie" }, "Prototipo académico TICS413 · no es un sistema oficial de la PDI");

/** Botón que pide un segundo clic para confirmar (reemplaza confirm()). */
function botonConfirmar(texto: string, accion: () => Promise<void>, clase = "btn peligro") {
  const b = h("button", { class: clase }, texto);
  let armado = false;
  b.addEventListener("click", async () => {
    if (!armado) {
      armado = true;
      b.textContent = "¿Seguro? Clic para confirmar";
      setTimeout(() => {
        armado = false;
        b.textContent = texto;
      }, 4000);
      return;
    }
    b.disabled = true;
    try {
      await accion();
    } finally {
      b.disabled = false;
    }
  });
  return b;
}

function formActivar(titulo: string, ayuda: string, alActivar: (r: any) => void) {
  const input = h("input", { placeholder: "XXXXX-XXXXX", maxlength: 11, autocomplete: "off", class: "codigo" });
  const aviso = h("p", { class: "aviso" });
  const enviar = async () => {
    aviso.textContent = "";
    try {
      alActivar(await api("/api/dispositivos/activar", "POST", { codigo: input.value }));
    } catch (e: any) {
      aviso.textContent = e.message;
    }
  };
  return h("main", { class: "tarjeta angosta" }, h("h1", {}, titulo), h("p", {}, ayuda), input, h("button", { class: "btn", onclick: enviar }, "Activar"), aviso, pie());
}

// =====================================================================
// TORNIQUETE: acceso automático por rostro (y QR de respaldo)
// =====================================================================
async function vistaTorniquete() {
  let info: any;
  try {
    info = await api("/api/torniquete/yo");
  } catch {
    raiz.replaceChildren(formActivar("Activar torniquete", "Ingrese el código de un solo uso que generó la jefatura en la consola.", () => location.reload()));
    return;
  }
  const sensible = info.puerta?.nivel === "SENSIBLE";
  const video = h("video", { autoplay: true, playsinline: true, muted: true, class: "espejo" });
  const lienzo = h("canvas", { class: "superpuesto espejo" });
  const anillo = h("div", { class: "anillo" });
  const mensaje = h("div", { class: "mensaje" }, "Iniciando cámara…");
  const pantalla = h("div", { class: "camara" }, video, lienzo, anillo, mensaje);
  raiz.replaceChildren(
    h("main", { class: "kiosko" },
      h("header", {}, h("strong", {}, info.puerta?.nombre ?? "Puerta"), h("span", { class: `chip ${sensible ? "rojo" : ""}` }, sensible ? "Área sensible · QR + rostro" : "Acceso automático")),
      pantalla,
      h("p", { class: "ayuda" }, sensible ? "Muestre su QR personal y luego mire a la cámara." : "Mire a la cámara: la puerta se abre sola. Si no lo reconoce, muestre su QR personal."),
      pie())
  );

  try {
    await cargarModelos();
    await encenderCamara(video);
  } catch {
    mensaje.textContent = "Cámara o modelos no disponibles. Diríjase a la guardia.";
    return;
  }
  lienzo.width = video.videoWidth;
  lienzo.height = video.videoHeight;
  const ctx = lienzo.getContext("2d", { willReadFrequently: true })!;
  const qrCanvas = document.createElement("canvas");
  const qrCtx = qrCanvas.getContext("2d", { willReadFrequently: true })!;

  const motor = new MotorAcceso();
  let qrPendiente: { texto: string; hasta: number } | null = null;
  let ocupado = false;

  const pintar = () => {
    mensaje.textContent = motor.mensaje;
    pantalla.dataset.tono = motor.tono;
    anillo.style.setProperty("--p", String(motor.progreso));
  };

  const leerQR = (): string | null => {
    qrCanvas.width = video.videoWidth / 2;
    qrCanvas.height = video.videoHeight / 2;
    qrCtx.drawImage(video, 0, 0, qrCanvas.width, qrCanvas.height);
    const img = qrCtx.getImageData(0, 0, qrCanvas.width, qrCanvas.height);
    const r = jsQR(img.data, img.width, img.height, { inversionAttempts: "dontInvert" });
    return r?.data?.startsWith("PDI1.") ? r.data : null;
  };

  const ciclo = async () => {
    if (ocupado) return;
    ocupado = true;
    try {
      const t = performance.now();
      if (qrPendiente && t > qrPendiente.hasta) qrPendiente = null;

      // QR: en puertas comunes da acceso directo (respaldo); en sensibles queda en espera del rostro.
      if (motor.estado === "ESPERANDO") {
        const qr = leerQR();
        if (qr && qr !== qrPendiente?.texto) {
          if (sensible) {
            qrPendiente = { texto: qr, hasta: t + 25_000 };
            motor.mensaje = "QR leído. Ahora mire a la cámara";
          } else {
            motor.estado = "ENVIANDO";
            motor.mensaje = "Comprobando QR…";
            pintar();
            try {
              motor.resultado(await api("/api/acceso/qr", "POST", { qr }), performance.now());
            } catch {
              motor.fallo(performance.now());
            }
            pintar();
            return;
          }
        }
      }

      const c = await analizar(video, t);
      ctx.clearRect(0, 0, lienzo.width, lienzo.height);
      if (c.caja) {
        ctx.strokeStyle = motor.tono === "error" ? "#d33" : "#2a7";
        ctx.lineWidth = 3;
        ctx.strokeRect(c.caja.x, c.caja.y, c.caja.w, c.caja.h);
      }
      if (sensible && !qrPendiente && motor.estado === "ESPERANDO") {
        motor.mensaje = "Muestre su QR personal a la cámara";
        pintar();
        return;
      }
      const accion = motor.cuadro(c);
      pintar();
      if (accion?.tipo === "PEDIR_DESAFIO") {
        try {
          const r = await api("/api/acceso/desafio", "POST", sensible ? { qr: qrPendiente?.texto } : {});
          qrPendiente = null;
          if (r.concedido === false) motor.desafioRecibido({ mensaje: r.mensaje }, performance.now());
          else motor.desafioRecibido(r, performance.now());
        } catch {
          motor.fallo(performance.now());
        }
      } else if (accion?.tipo === "ENVIAR") {
        try {
          const r = await api("/api/acceso/rostro", "POST", { desafio: accion.desafio, muestras: accion.muestras });
          motor.resultado(r, performance.now());
          // Aquí, en un torniquete real, se activa el relé de la puerta si r.concedido.
        } catch {
          motor.fallo(performance.now());
        }
      }
      pintar();
    } finally {
      ocupado = false;
    }
  };
  setInterval(ciclo, 120);
}

// =====================================================================
// CREDENCIAL EN EL TELÉFONO: QR dinámico (TOTP), funciona sin señal
// =====================================================================
const CLAVE_LOCAL = "pdi_credencial_v1";

async function vistaCredencial() {
  let cred: { personaId: string; secreto: string } | null = null;
  try {
    cred = JSON.parse(localStorage.getItem(CLAVE_LOCAL) ?? "null");
  } catch {}
  if (!cred) {
    raiz.replaceChildren(
      formActivar("Activar mi credencial", "La jefatura le entrega un código de un solo uso. Este teléfono quedará vinculado solo a usted.", (r) => {
        if (r.tipo !== "TELEFONO") return;
        localStorage.setItem(CLAVE_LOCAL, JSON.stringify({ personaId: r.personaId, secreto: r.secreto }));
        location.reload();
      })
    );
    return;
  }
  const lienzo = h("canvas", { class: "qr" });
  const nombre = h("h2", {}, "Mi credencial");
  const estado = h("p", { class: "estado" }, "");
  const barra = h("div", { class: "barra" });
  raiz.replaceChildren(
    h("main", { class: "tarjeta angosta centro" }, nombre, lienzo, h("div", { class: "pista" }, barra), estado,
      h("p", { class: "ayuda" }, "El código cambia cada 30 s y sirve una sola vez. No lo comparta ni le saque captura."),
      botonConfirmar("Desvincular este teléfono", async () => {
        localStorage.removeItem(CLAVE_LOCAL);
        location.reload();
      }, "btn secundario"),
      pie())
  );
  api("/api/credencial/yo")
    .then((r) => {
      nombre.textContent = r.nombre;
      estado.textContent = r.presencia === "DENTRO" ? "Figura DENTRO del recinto" : "Figura FUERA del recinto";
    })
    .catch((e) => {
      if (e.estado === 401 || e.estado === 403) {
        estado.textContent = "Credencial revocada o suspendida.";
        localStorage.removeItem(CLAVE_LOCAL);
      } else estado.textContent = "Sin conexión: el QR igual funciona.";
    });

  let pasoMostrado = -1;
  const tick = async () => {
    const paso = pasoActual();
    const resto = 30 - (Math.floor(Date.now() / 1000) % 30);
    barra.style.width = `${(resto / 30) * 100}%`;
    if (paso === pasoMostrado) return;
    pasoMostrado = paso;
    const codigo = await codigoParaPaso(cred!.secreto, paso);
    await QRCode.toCanvas(lienzo, `PDI1.${cred!.personaId}.${codigo}`, { width: 260, margin: 2, errorCorrectionLevel: "M" });
  };
  await tick();
  setInterval(tick, 1000);
}

// =====================================================================
// CONSOLA DE ADMINISTRACIÓN (Google)
// =====================================================================
async function vistaAdmin() {
  let yo: { correo: string; rol: string };
  try {
    yo = await api("/api/auth/yo");
  } catch {
    raiz.replaceChildren(
      h("main", { class: "tarjeta angosta" }, h("h1", {}, "Consola de control de acceso"),
        h("p", {}, "Ingreso solo para cuentas institucionales autorizadas."),
        h("a", { class: "btn", href: "/api/auth/login" }, "Ingresar con Google"), pie())
    );
    return;
  }
  const esAdmin = yo.rol === "ADMIN";
  const contenido = h("section", {});
  const pestanas: [string, () => Promise<void>][] = [
    ["Personas", () => panelPersonas(contenido, esAdmin)],
    ["Puertas y dispositivos", () => panelPuertas(contenido, esAdmin)],
    ["Eventos de acceso", () => panelEventos(contenido)],
    ["Auditoría", () => panelAuditoria(contenido)],
  ];
  const nav = h("nav", {});
  for (const [nombre, fn] of pestanas) {
    nav.append(h("button", {
      class: "tab",
      onclick: (e: Event) => {
        nav.querySelectorAll(".tab").forEach((b) => b.classList.remove("activa"));
        (e.target as HTMLElement).classList.add("activa");
        fn().catch((err) => contenido.replaceChildren(h("p", { class: "aviso" }, err.message)));
      },
    }, nombre));
  }
  raiz.replaceChildren(
    h("main", { class: "consola" },
      h("header", {}, h("strong", {}, "Control de acceso"), h("span", {}, `${yo.correo} · ${yo.rol}`),
        h("button", { class: "btn secundario", onclick: async () => { await api("/api/auth/salir", "POST"); location.reload(); } }, "Salir")),
      nav, contenido, pie())
  );
  (nav.firstChild as HTMLButtonElement).click();
}

function tabla(cols: string[], filas: (Hijo | null)[][]) {
  return h("table", {}, h("thead", {}, h("tr", {}, ...cols.map((c) => h("th", {}, c)))), h("tbody", {}, ...filas.map((f) => h("tr", {}, ...f.map((c) => h("td", {}, c))))));
}

async function panelPersonas(cont: HTMLElement, esAdmin: boolean) {
  const [personas, puertas, permisosLista] = await Promise.all([api<any[]>("/api/personas"), api<any[]>("/api/puertas"), api<any[]>("/api/permisos")]);
  const tiene = new Set(permisosLista.map((x) => `${x.persona_id}|${x.puerta_id}`));
  const aviso = h("p", { class: "aviso" });
  const recargar = () => panelPersonas(cont, esAdmin);
  const hacer = (fn: () => Promise<any>) => async () => {
    try {
      await fn();
      await recargar();
    } catch (e: any) {
      aviso.textContent = e.message;
    }
  };

  const form = h("form", { class: "fila" });
  const ident = h("input", { placeholder: "RUN o identificador", required: true, maxlength: 40 });
  const nom = h("input", { placeholder: "Nombre completo", required: true, maxlength: 120 });
  const rol = h("select", {}, ...["FUNCIONARIO", "JEFATURA", "VISITA"].map((r) => h("option", { value: r }, r)));
  form.append(ident, nom, rol, h("button", { class: "btn" }, "Agregar persona"));
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    hacer(() => api("/api/personas", "POST", { identificador: ident.value, nombre: nom.value, rol: rol.value }))();
  });

  const filas = personas.map((p) => {
    const acciones = h("div", { class: "acciones" });
    if (esAdmin) {
      acciones.append(
        h("button", { class: "btn chico", onclick: () => enrolar(p, recargar) }, Number(p.plantillas) ? "Re-enrolar rostro" : "Enrolar rostro"),
        Number(p.plantillas) ? botonConfirmar("Borrar rostro", hacer(() => api(`/api/personas/${p.id}/rostro`, "DELETE")), "btn chico secundario") : "",
        h("button", {
          class: "btn chico secundario",
          onclick: async () => {
            try {
              const r = await api(`/api/personas/${p.id}/telefono`, "POST");
              aviso.textContent = `Código para el teléfono de ${p.nombre}: ${r.codigo} (vence en ${r.vence_en_minutos} min, un solo uso). Entréguelo en persona; se abre en /credencial.`;
            } catch (e: any) {
              aviso.textContent = e.message;
            }
          },
        }, "Código teléfono"),
        h("button", { class: "btn chico secundario", onclick: hacer(() => api(`/api/personas/${p.id}/estado`, "PATCH", { estado: p.estado === "ACTIVA" ? "SUSPENDIDA" : "ACTIVA" })) },
          p.estado === "ACTIVA" ? "Suspender" : "Reactivar"),
        botonConfirmar("Eliminar", hacer(() => api(`/api/personas/${p.id}`, "DELETE")), "btn chico peligro")
      );
      const permisos = h("div", { class: "permisos" });
      for (const pu of puertas) {
        const chk = h("input", { type: "checkbox", checked: tiene.has(`${p.id}|${pu.id}`) });
        chk.addEventListener("change", hacer(() => api(`/api/personas/${p.id}/permisos`, "POST", { puertaId: pu.id, permitir: chk.checked })));
        permisos.append(h("label", {}, chk, pu.nombre));
      }
      acciones.append(permisos);
    }
    return [p.identificador, p.nombre, p.rol, p.estado, p.presencia, Number(p.plantillas) ? `Sí (${p.plantillas})` : "No", acciones];
  });
  cont.replaceChildren(h("h2", {}, "Personas"), esAdmin ? form : "", aviso, tabla(["Identificador", "Nombre", "Rol", "Estado", "Presencia", "Rostro", ""], filas));
}

/** Enrolamiento guiado: 5 capturas automáticas que pasan un control de calidad. */
async function enrolar(p: any, alTerminar: () => Promise<void>) {
  const video = h("video", { autoplay: true, playsinline: true, muted: true, class: "espejo" });
  const estado = h("p", {}, "Cargando modelos…");
  const consent = h("input", { type: "checkbox" });
  const iniciar = h("button", { class: "btn", disabled: true }, "Iniciar captura");
  const cerrar = h("button", { class: "btn secundario" }, "Cancelar");
  const modal = h("div", { class: "modal" },
    h("div", { class: "tarjeta" }, h("h2", {}, `Enrolar rostro · ${p.nombre}`), h("div", { class: "camara chica" }, video),
      h("label", { class: "consent" }, consent,
        " La persona fue informada de la finalidad (control de acceso), de que su rostro se guarda cifrado, de que puede usar QR en vez de rostro y de que puede pedir su eliminación, y consiente expresamente."),
      estado, h("div", { class: "fila" }, iniciar, cerrar)));
  document.body.append(modal);
  let stream: MediaStream | null = null;
  let activo = true;
  const salir = () => {
    activo = false;
    stream?.getTracks().forEach((t) => t.stop());
    modal.remove();
  };
  cerrar.addEventListener("click", salir);
  consent.addEventListener("change", () => (iniciar.disabled = !consent.checked));
  try {
    await cargarModelos();
    stream = await encenderCamara(video);
    estado.textContent = "Listo. Marque el consentimiento y pulse Iniciar.";
  } catch {
    estado.textContent = "No hay cámara disponible.";
    return;
  }
  iniciar.addEventListener("click", async () => {
    iniciar.disabled = true;
    const capturas: number[][] = [];
    let ultima = 0;
    while (activo && capturas.length < 5) {
      const c = await analizar(video, performance.now());
      const ok = c.caras === 1 && c.ancho >= 140 && c.score >= 0.85 && Math.abs(c.yaw) < 0.15 && c.ear > 0.22;
      if (ok && c.t - ultima > 350) {
        capturas.push(c.descriptor!);
        ultima = c.t;
      }
      estado.textContent = ok ? `Capturando ${capturas.length}/5… mantenga la mirada al frente` : "Mire de frente, ojos abiertos, buena luz, una sola persona";
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!activo) return;
    try {
      await api(`/api/personas/${p.id}/rostro`, "POST", { capturas, consentimiento: true });
      salir();
      await alTerminar();
    } catch (e: any) {
      estado.textContent = e.message;
      iniciar.disabled = false;
    }
  });
}

async function panelPuertas(cont: HTMLElement, esAdmin: boolean) {
  const [puertas, disps] = await Promise.all([api<any[]>("/api/puertas"), api<any[]>("/api/dispositivos")]);
  const aviso = h("p", { class: "aviso" });
  const recargar = () => panelPuertas(cont, esAdmin);

  const nom = h("input", { placeholder: "Nombre de la puerta", maxlength: 80 });
  const nivel = h("select", {}, h("option", { value: "COMUN" }, "Común (solo rostro)"), h("option", { value: "SENSIBLE" }, "Sensible (QR + rostro)"));
  const sentido = h("select", {}, ...["AMBOS", "ENTRADA", "SALIDA"].map((s) => h("option", { value: s }, s)));
  const crear = h("button", { class: "btn", onclick: async () => {
    try {
      await api("/api/puertas", "POST", { nombre: nom.value, nivel: nivel.value, sentido: sentido.value });
      await recargar();
    } catch (e: any) { aviso.textContent = e.message; }
  } }, "Crear puerta");

  const filasP = puertas.map((p) => [p.nombre, p.nivel, p.sentido,
    esAdmin ? h("button", { class: "btn chico", onclick: async () => {
      try {
        const r = await api("/api/dispositivos", "POST", { puertaId: p.id, nombre: `Torniquete ${p.nombre}` });
        aviso.textContent = `Código de activación del torniquete: ${r.codigo} (vence en ${r.vence_en_minutos} min). Ábralo en /torniquete en el equipo de la puerta.`;
      } catch (e: any) { aviso.textContent = e.message; }
    } }, "Nuevo torniquete") : null]);

  const filasD = disps.map((d) => [d.nombre, d.tipo, Number(d.activado) ? "Activado" : "Pendiente", Number(d.revocado) ? "Revocado" : "Vigente", d.ultimo_uso ?? "—",
    esAdmin && !Number(d.revocado) ? botonConfirmar("Revocar", async () => { await api(`/api/dispositivos/${d.id}/revocar`, "POST"); await recargar(); }, "btn chico peligro") : null]);

  cont.replaceChildren(
    h("h2", {}, "Puertas"), esAdmin ? h("div", { class: "fila" }, nom, nivel, sentido, crear) : "", aviso,
    tabla(["Puerta", "Nivel", "Sentido", ""], filasP),
    h("h2", {}, "Dispositivos (torniquetes y teléfonos)"),
    tabla(["Nombre", "Tipo", "Activación", "Estado", "Último uso", ""], filasD)
  );
}

async function panelEventos(cont: HTMLElement) {
  const desde = h("input", { type: "date" });
  const hasta = h("input", { type: "date" });
  const zona = h("div", {});
  const cargar = async () => {
    const q = new URLSearchParams();
    if (desde.value) q.set("desde", desde.value);
    if (hasta.value) q.set("hasta", hasta.value + "T23:59:59.999Z");
    const ev = await api<any[]>(`/api/eventos?${q}`);
    zona.replaceChildren(tabla(["Fecha", "Persona", "Puerta", "Método", "Sentido", "Resultado", "Código", "Distancia"],
      ev.map((e) => [new Date(e.ocurrido).toLocaleString("es-CL"), e.nombre ? `${e.nombre} (${e.identificador})` : "—", e.puerta ?? "—", e.metodo, e.sentido ?? "—",
        h("span", { class: `chip ${e.resultado === "CONCEDIDO" ? "verde" : "rojo"}` }, e.resultado), e.codigo, e.distancia ?? "—"])));
  };
  cont.replaceChildren(h("h2", {}, "Eventos de acceso"), h("div", { class: "fila" }, "Desde", desde, "Hasta", hasta, h("button", { class: "btn", onclick: cargar }, "Filtrar")), zona,
    h("p", { class: "ayuda" }, "Cada consulta queda registrada en la auditoría."));
  await cargar();
}

async function panelAuditoria(cont: HTMLElement) {
  const r = await api<{ registros: any[]; alterada_desde: number | null }>("/api/auditoria");
  cont.replaceChildren(
    h("h2", {}, "Auditoría administrativa"),
    h("p", { class: `chip ${r.alterada_desde ? "rojo" : "verde"}` }, r.alterada_desde ? `Cadena ALTERADA desde el registro ${r.alterada_desde}` : "Cadena de auditoría íntegra"),
    tabla(["#", "Fecha", "Actor", "Acción", "Objeto"], r.registros.map((a) => [String(a.seq), new Date(a.ocurrido).toLocaleString("es-CL"), a.actor, a.accion, a.objeto ?? "—"]))
  );
}

// ---------------- arranque ----------------
const vistas: Record<string, () => Promise<void>> = { torniquete: vistaTorniquete, credencial: vistaCredencial, admin: vistaAdmin };
(vistas[vista ?? ""] ?? vistaAdmin)().catch((e) => raiz.replaceChildren(h("p", { class: "aviso" }, String(e?.message ?? e))));
