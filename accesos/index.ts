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

const db = conectar(cfg.baseDatos);
await migrar(db);
const repo = new Repositorio(db, new Cifrador(cfg.claveDatos, cfg.claveDatosActiva));

const build = await Bun.build({ entrypoints: [resolve(import.meta.dir, "src/cliente/app.ts")], minify: true, target: "browser" });
if (!build.success) {
  console.error(build.logs);
  process.exit(1);
}
const app = await crearApp(cfg, repo, { clienteJs: await build.outputs[0]!.text() });

// Retención: los eventos de acceso se borran pasado el plazo configurado.
const purgar = async () => {
  const n = await repo.purgarEventos(cfg.retencionEventosDias);
  if (n) await repo.auditar("sistema", "PURGA_EVENTOS", null, { eliminados: n, dias: cfg.retencionEventosDias });
};
await purgar();
setInterval(purgar, 24 * 3600_000);

const servidor = Bun.serve({
  port: cfg.puerto,
  fetch(req, srv) {
    // En Cloud Run la IP real del cliente es la penúltima de X-Forwarded-For.
    const xff = (req.headers.get("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const ip = cfg.entorno === "produccion" && xff.length >= 2 ? xff[xff.length - 2]! : (srv.requestIP(req)?.address ?? "?");
    return app.fetch(req, ip);
  },
});
console.log(`Servicio de accesos en puerto ${servidor.port} (${cfg.entorno})`);
