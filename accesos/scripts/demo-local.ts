// Datos de demostración para probar en local SIN Google (solo ENTORNO=local).
// Crea una puerta, una persona ficticia, un código de torniquete, uno de teléfono
// y una sesión de administración de 8 h. Requiere acceso al servidor (shell), no expone nada por HTTP.
import { cargarConfig } from "../src/config";
import { conectar, migrar } from "../src/db";
import { Cifrador } from "../src/cripto";
import { Repositorio } from "../src/repositorio";

const cfg = cargarConfig();
if (cfg.entorno === "produccion") throw new Error("demo-local no se ejecuta en producción");
const db = conectar(cfg.baseDatos);
await migrar(db);
const repo = new Repositorio(db, new Cifrador(cfg.claveDatos, cfg.claveDatosActiva), cfg.claveAuditoria);

const puerta = await repo.crearPuerta({ nombre: "Acceso principal (demo)", nivel: "COMUN", sentido: "AMBOS" });
const p = await repo.crearPersona({ identificador: `DEMO-${Date.now() % 10000}`, nombre: "Persona de Prueba", rol: "FUNCIONARIO" });
await repo.darPermiso(p.id, puerta.id);
const torniquete = await repo.crearDispositivo({ tipo: "TORNIQUETE", puerta_id: puerta.id, persona_id: null, nombre: "Torniquete demo" });
const telefono = await repo.crearDispositivo({ tipo: "TELEFONO", puerta_id: null, persona_id: p.id, nombre: "Teléfono demo" });
const correo = [...cfg.correosAdmin][0]!;
const sesion = await repo.crearSesion(correo, "ADMIN");
await repo.auditar("sistema", "DEMO_LOCAL", null, { correo });

console.log(JSON.stringify({ torniquete: torniquete.codigo, telefono: telefono.codigo, sesion, personaId: p.id }, null, 2));
console.log(`\nAbra ${cfg.urlPublica}/torniquete y ${cfg.urlPublica}/credencial e ingrese los códigos (vencen en 10 min).`);
console.log(`Para /admin sin Google: en las herramientas del navegador cree la cookie __Host-sesion con el valor de "sesion".`);
process.exit(0);
