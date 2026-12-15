// Punto de entrada del servicio de control de acceso físico (PDI · prototipo académico).
import { resolve } from "node:path";
import { cargarConfig } from "./src/config";
import { conectar, migrar } from "./src/db";
import { Cifrador } from "./src/cripto";
import { Repositorio } from "./src/repositorio";
import { crearApp } from "./src/servidor";

const cfg = cargarConfig();
if (cfg.entorno === "produccion" && !cfg.baseDatos.startsWith("postgres")) {
  throw new Error("En producción BASE_DATOS debe ser PostgreSQL (Cloud SQL): un archivo SQLite se pierde al reiniciar el contenedor");
}

const db = conectar(cfg.baseDatos, cfg.baseDatosCa);
await migrar(db);
const repo = new Repositorio(db, new Cifrador(cfg.claveDatos, cfg.claveDatosActiva), cfg.claveAuditoria);

const build = await Bun.build({ entrypoints: [resolve(import.meta.dir, "src/cliente/app.ts")], minify: true, target: "browser" });
if (!build.success) {
  console.error(build.logs);
  process.exit(1);
}
const app = await crearApp(cfg, repo, { clienteJs: await build.outputs[0]!.text() });

// Retención: los eventos de acceso se borran pasado el plazo configurado.
const purgar = async () => {
  await repo.purgarTemporales();
  const n = await repo.purgarEventos(cfg.retencionEventosDias);
  if (n) await repo.auditar("sistema", "PURGA_EVENTOS", null, { eliminados: n, dias: cfg.retencionEventosDias });
};
await purgar();
setInterval(purgar, 3600_000);

const servidor = Bun.serve({
  port: cfg.puerto,
  maxRequestBodySize: 512 * 1024, // corta cuerpos gigantes antes de leerlos (antes: 128 MB por defecto)
  fetch(req, srv) {
    // Cada proxy de confianza AGREGA la IP que ve al final de X-Forwarded-For; lo que el cliente
    // escribió queda a la izquierda. Se toma la entrada que puso el proxy más externo de confianza.
    const xff = (req.headers.get("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const ip = cfg.entorno === "produccion" && xff.length >= cfg.proxiesConfiables ? xff[xff.length - cfg.proxiesConfiables]! : (srv.requestIP(req)?.address ?? "?");
    return app.fetch(req, ip);
  },
});
console.log(`Servicio de accesos en puerto ${servidor.port} (${cfg.entorno})`);
