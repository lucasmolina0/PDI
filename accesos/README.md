# Control de acceso físico con reconocimiento facial · PDI (prototipo académico)

Servicio que controla torniquetes y puertas de recintos (salas de expedientes, archivo, servidores) con **reconocimiento facial automático** y **QR dinámico** de respaldo. Parte de la base del proyecto de Lucas Molina (TICS316: Bun + TypeScript, face-api, TOTP, anti-passback). Se rediseñó para trabajar con datos biométricos de funcionarios de una institución policial.

> Prototipo académico TICS413. No es un sistema oficial de la PDI ni usa su marca.

## 1. Dónde se usa el reconocimiento facial (y dónde no)

| Uso | Decisión |
|---|---|
| Acceso físico de funcionarios a áreas internas | **Sí. Es este servicio.** Las personas están identificadas, dan su consentimiento y tienen alternativa (QR). |
| Ingreso de detectives a la bandeja web de trámites | **No con este rostro.** Para eso conviene una passkey (FIDO2, Windows Hello o Face ID del equipo): la biometría queda en el dispositivo y el servidor no guarda caras. Ya está cubierto por Google/IAP en la app de trámites. |
| Ciudadano en el mesón (cita presencial) | Opcional, más adelante: **1:1** entre la persona y la foto de su propio documento, sin guardar nada y con alternativa manual. |
| Verificar identidad remota del ciudadano | Fase 3, con un proveedor certificado con prueba de vida (ISO/IEC 30107-3). |
| Identificar personas en multitudes o por cámaras | **No.** Requiere otra base legal y es el tipo de tratamiento de mayor riesgo. |

## 2. Acceso automático (lo que pidió el profesor)

La persona se para frente a la cámara y la puerta abre sola en ~2 segundos, sin apretar ENTRADA ni SALIDA.

```
Acérquese ─▶ Cara de buena calidad ─▶ Servidor entrega un reto (parpadeo o giro)
          ─▶ ~1,8 s de verificación estable (anillo de progreso) ─▶ Servidor decide
          ─▶ Verde 3 s ("Bienvenido/a, Ana M. · ENTRADA") ─▶ Listo para la siguiente persona
```

- **Guía en pantalla:** «Acérquese», «Una persona a la vez», «Mire de frente», «Parpadee».
- **Decide con varias muestras, no con un cuadro:** la mediana de distancias debe ser ≤ 0,45 en al menos el 80 % de las muestras.
- **No adivina:** si el segundo más parecido está a menos de 0,08, rechaza y pide QR + rostro.
- **Prueba de vida:** parpadeo (EAR de los puntos de los ojos) en puertas comunes. Giro aleatorio a izquierda o derecha en puertas sensibles. El servidor vuelve a revisarlo.
- **Sentido automático:** lo fija la puerta (solo entrada o solo salida). En puertas de doble sentido sale del estado de presencia (anti-passback).
- **Si alguien se cruza** a mitad de la verificación, empieza de nuevo. Cinco fallos en un minuto enfrían el torniquete 30 s.
- **Falla cerrado:** sin conexión con el servidor, la puerta no abre y la pantalla manda a la guardia. La salida de emergencia es mecánica, por norma de evacuación.

La lógica está en `src/cliente/motorAcceso.ts` y se prueba sin cámara en `tests/motorAcceso.test.ts`.

## 3. Niveles de puerta

| Nivel | Cómo se entra |
|---|---|
| COMÚN | Solo rostro, contra las personas autorizadas en **esa** puerta. Respaldo: QR personal. |
| SENSIBLE | QR personal (quién eres) + rostro (lo confirma, 1:1) + reto de giro aleatorio. Solo QR no basta. |

## 4. Qué se corrigió del proyecto original

| Problema original | Ahora |
|---|---|
| `/api/worker/bootstrap` entregaba la clave maestra con la que se fabrican cookies de admin | Ningún secreto compartido sale del servidor. El teléfono recibe solo su propio secreto TOTP. |
| Cualquier cuenta de Google entraba como ADMIN | Google OIDC con PKCE, state y nonce. Se exige correo verificado y una lista de correos (o dominio). Roles ADMIN y AUDITOR. |
| PIN de admin `1234` por defecto, y un bypass offline en el cliente | No hay PIN ni bypass. Para pruebas locales existe `scripts/demo-local.ts`, que exige acceso al servidor. |
| `KIOSK_DEVICE_KEY=BODEGA-PUERTA-1` por defecto, cookie válida un año | Cada torniquete y teléfono se activa con un código de un solo uso (10 min). El token dura 30 días, se guarda con hash y se puede revocar. |
| `/api/qr/generate` sin autenticación: cualquiera generaba el QR de otro | Ruta eliminada. Cada teléfono genera solo su QR. |
| El mismo QR servía varias veces dentro de 90 s | Cada código se usa **una vez** (UPDATE atómico del último paso usado). |
| El torniquete descargaba en `localStorage` todos los rostros, secretos TOTP y la clave maestra | Los rostros **nunca salen del servidor** y la comparación se hace allá. |
| Rostros y secretos TOTP en texto plano en SQLite | AES-256-GCM con AAD por persona y anillo de claves rotables. |
| `access_control.sqlite` con rostros en el repositorio | `.gitignore` y `.dockerignore` excluyen toda base de datos. |
| Umbral 0,6 con un solo cuadro y sin prueba de vida | 0,45 + margen + varias muestras + reto de vida. |
| El servidor creía el `identifier` que mandaba el cliente | El servidor identifica (1:N acotado a la puerta) o verifica (1:1 con QR). |
| La sincronización offline aceptaba eventos inventados | Eliminada. Sin servidor, falla cerrado (ver punto 7). |
| CORS `*`, cookies sin `Secure`, errores con detalles internos | Mismo origen, chequeo de `Origin` (CSRF), cookies `__Host-`, CSP estricta, errores genéricos con referencia. |
| `alert`/`confirm` bloqueaban el kiosko | Confirmación en dos clics; todo dato se inserta con `textContent` (sin XSS). |
| SQLite dentro del contenedor (se borra al reiniciar) | `Bun.SQL`: el mismo código usa SQLite en local y PostgreSQL (Cloud SQL) en producción. |
| `oven/bun:latest` | Versión fijada, usuario sin privilegios, dependencias con `--frozen-lockfile`. |

**Segunda revisión (fallas encontradas en la versión nueva y corregidas):**

| Falla | Corrección |
|---|---|
| Si la persona se quedaba frente a la cámara después de entrar, a los 3 s se le marcaba una SALIDA falsa | Tras pasar, esa persona no se reprocesa en la misma puerta por 60 s («Su paso ya quedó registrado») |
| Revocar un teléfono no impedía que siguiera generando QR válidos sin red | Revocar o suspender borra el secreto QR en el servidor |
| Si se quitaba un correo de la lista de administradores, su sesión seguía viva hasta 8 h | El rol se revalida en cada solicitud contra la configuración vigente |
| La IP para limitar intentos se tomaba de una posición de X-Forwarded-For que el cliente podía falsificar | Se cuenta desde la derecha según los proxies de confianza (`PROXIES_CONFIABLES`) |
| El enfriamiento tras 5 fallos vivía en memoria: con varias instancias se podía evadir | Se calcula desde la base de datos |
| La cadena de auditoría usaba SHA-256 sin clave: con acceso a la BD se podía rehacer entera | Sello HMAC con `CLAVE_AUDITORIA`, una clave aparte |
| El servidor aceptaba cuerpos de hasta 128 MB antes de revisarlos | Corte a 512 KB en el propio servidor |
| Desafíos y sesiones vencidas se acumulaban sin límite | Purga cada hora |
| Un token de torniquete robado servía desde cualquier red | Opcional: `IPS_TORNIQUETES` limita los torniquetes a la red del recinto |

## 5. Arquitectura

- **Cloud Run `pdi-accesos`**, en la misma región (Santiago) y el mismo proyecto GCP que trámites, con su propia base de datos, usuario, cuenta de servicio y secretos (`terraform/accesos.tf`).
- **Cloud SQL PostgreSQL:** personas, plantillas cifradas, puertas, permisos, presencia, dispositivos, desafíos, eventos y auditoría encadenada por hash.
- **Secret Manager:** clave de sesiones, anillo de claves de datos, URL de base de datos y secreto OAuth.
- **Navegador del torniquete:** face-api (modelos del paquete npm fijado, servidos por el propio servicio, sin CDN) calcula descriptores, parpadeo y giro. No guarda nada.

## 6. Ejecutar y probar

```bash
cd accesos
bun install
cp .env.example .env      # complete las claves con: openssl rand -base64 32
bun test                  # 62 pruebas
bun run dev               # http://localhost:8080
bun scripts/demo-local.ts # crea datos de demo y códigos para /torniquete y /credencial
```

Pruebas contra PostgreSQL real: `PRUEBAS_PG=postgres://usuario@localhost:5432/base bun test`.

Las pruebas cubren lo siguiente, con rostros sintéticos y nunca reales:
- **Flujo y prueba de vida:** el acceso automático completo, rechazo de fotos sin parpadeo y de desafíos reutilizados.
- **QR:** QR reutilizado, el mismo QR en 3 torniquetes a la vez (abre uno solo), y QR propio con la cara de otra persona.
- **Reglas de identidad:** anti-passback atómico, personas casi idénticas («gemelos»), CSRF, cuentas de Google no autorizadas y rutas antiguas eliminadas.
- **Auditoría:** alteración de la cadena de auditoría.

## 7. Recomendaciones profesionales (lo que falta para producción)

**Precisión y sesgo**
1. **Calibrar el umbral con datos reales.** Medir FAR (impostores aceptados) y FRR (personas legítimas rechazadas) con voluntarios que consientan, y fijar el umbral para un FAR ≤ 0,1 % en puertas sensibles. El 0,45 actual es un punto de partida, no un valor validado.
2. **Medir el sesgo por grupo** (sexo, edad, tono de piel, uso de lentes). Si la tasa de rechazo de un grupo es claramente mayor, se ajusta o se cambia de modelo. Los informes FRTE del NIST comparan modelos con esta métrica.
3. **Re-enrolar cada 2 a 3 años** o ante cambios grandes (barba, cirugía). Hoy el sistema exige 5 capturas coherentes.
4. **Para producción, un modelo más fuerte que face-api** (por ejemplo ArcFace u otro bien evaluado en NIST FRTE). La arquitectura no cambia: solo el descriptor y el umbral.

**Prueba de vida y hardware**
5. **Cámara con infrarrojo o profundidad** y detección de ataques de presentación certificada (ISO/IEC 30107-3). El parpadeo y el giro detienen fotos impresas, pero no máscaras ni deepfakes en pantalla.
6. **Torniquete en red cableada aislada (VLAN)**, en modo kiosko, sin teclado accesible. El relé de la puerta lo activa un controlador que verifica la respuesta firmada del servidor, no el navegador.

**Ley y gobierno de datos**
7. El rostro es un **dato sensible**. Hoy rige la Ley 19.628, y la Ley 21.719 entra en vigencia el 15-oct-2027. Antes de operar:
   - Evaluación de impacto (DPIA).
   - Consentimiento informado: la consola ya lo exige al enrolar.
   - Alternativa no biométrica (QR).
   - Letrero visible en la puerta.
   - Procedimiento para que la persona pida borrar su rostro.
8. **Retención:** los eventos se borran a los 730 días (`RETENCION_EVENTOS_DIAS`). El rostro se borra al eliminar a la persona o a pedido.
9. **Regla de dos personas para enrolar:** hoy un administrador podría enrolar la cara de una persona en la ficha de otra. En producción, el enrolamiento debe hacerse con el documento físico a la vista y quedar aprobado por un segundo funcionario.
10. **Una cámara por sentido y torniquete físico anti-colado:** el software no detecta que dos personas pasen con un solo rostro; eso lo resuelve el torniquete (un giro por acceso).
11. **Separación de funciones:** quien administra personas no puede borrar la auditoría. El AUDITOR solo lee. Cada consulta de eventos queda registrada.
12. **Incidentes:** un acceso indebido a rostros se reporta según la Ley 21.663 (ANCI).

**Operación**
13. **Operación sin red (fase 2):** padrón offline cifrado solo para puertas COMUNES, limitado a las personas de esa puerta, con vencimiento de 24 h y llave no extraíble del equipo. Las puertas sensibles siguen fallando cerrado.
14. **Seguridad perimetral:** Cloud Armor delante, alertas ante muchos rechazos seguidos en un torniquete, y la clave de datos en Cloud KMS (cifrado de sobre) en vez de Secret Manager.
15. **Integración con trámites:** la misma identidad institucional (Google/IAP) sirve para la bandeja y la consola. Un detective suspendido en un sistema debe quedar suspendido en ambos (sincronización por correo institucional).
