# Laboratorio 3 · Prueba de concepto + Infraestructura como código

**PDI · Canal digital de trámites migratorios** — TICS413 Arquitectura Cloud, UAI
Grupo: Jorge Becerra, Cristian Vergara y Lucas Molina

Esta prueba de concepto implementa en Google Cloud (región Santiago) el flujo diseñado en los laboratorios 1 y 2: el ciudadano envía su trámite con su documento, el sistema lo guarda, lo encola, lo clasifica con IA (**Gemini en Vertex AI**, con soporte configurable para **Microsoft Foundry**), y los detectives lo revisan en una bandeja ordenada por prioridad. Toda la infraestructura se crea con **Terraform**, sin pasos manuales en la consola.

> **Demostración sin desplegar:** abra `portal/Portal_Migraciones.html` en el navegador. Muestra el portal ciudadano, la bandeja de detectives, la supervisión y el control de acceso con reconocimiento facial, con datos ficticios y la misma lógica del sistema.
>
> **Desplegar la PoC en su propio proyecto:** siga la sección 4. La URL la entrega `terraform output url_app` (la PoC anterior fue dada de baja). Bandeja en `/bandeja` con usuario `detective`; la clave se obtiene con `terraform -chdir=terraform output -raw bandeja_clave` y **nunca** se escribe en documentos.

> **Versión 2 (diciembre 2026):** validaciones deterministas de documentos (MRZ OACI, RUN, nacionalidad, menores, vencimientos), motor de reglas que pone un piso a la prioridad de la IA, competencia PDI/SERMIG, plazos legales calculados por código, auditoría de accesos, push de Pub/Sub firmado (OIDC) con cola de fallidos, respaldos de Cloud SQL y 34 pruebas automáticas locales + 26 contra la nube.
>
> **Control de acceso (diciembre 2026):** servicio `accesos/` para que los funcionarios entren a áreas internas con reconocimiento facial automático y QR de un solo uso (62 pruebas automáticas). El ingreso del público con el QR de su cita y verificación facial opcional 1:1 contra la foto de su propio documento (sin guardar nada) está diseñado y se muestra en la demostración del portal; llevarlo al servicio es el siguiente paso. Además, `entorno = "prod"` agrega Cloud Armor, llaves propias (KMS), Cloud SQL solo con IP privada y estado de Terraform protegido.

## 1. Qué se crea

| Componente | Servicio | Para qué |
| --- | --- | --- |
| App web + API | Cloud Run (`pdi-tramites`) | Formulario del ciudadano, seguimiento, bandeja de detectives y procesamiento |
| Imagen del contenedor | Cloud Build + Artifact Registry | Cloud Build compila la imagen y Artifact Registry la guarda para Cloud Run |
| Adjuntos | Cloud Storage | Cédulas y pasaportes (pasan a Nearline a los 90 días) |
| Cola de trabajo | Pub/Sub | Tópico de ingesta + 3 tópicos por prioridad (Alta, Media, Baja) |
| Base de datos | Cloud SQL PostgreSQL | Trámites, estados, código de seguimiento y resultado de la IA |
| Credenciales | Secret Manager | Clave de la base de datos, de la bandeja y (si se usa) de Azure |
| Identidad | Cuenta de servicio | Permisos mínimos para que Cloud Run use los demás servicios |
| IA | Gemini en Vertex AI (`gemini-3.8-flash`) · alternativa: Microsoft Foundry | Lee los documentos (anverso y reverso), transcribe la MRZ y propone categoría y prioridad |
| Reglas | `documentos.py` + `reglas.py` (código, sin IA) | Verifica MRZ y RUN, detecta cédula chilena de persona extranjera, menores, vencimientos y plazos; la prioridad final nunca queda por debajo de lo que exigen las reglas |
| Cola de fallidos | Pub/Sub `tramites-ingesta-fallidos` | Trámites que fallaron 5 veces: no se pierden, quedan 7 días para revisión |
| Auditoría | Tabla `auditoria` en Cloud SQL | Quién vio, descargó o cambió cada expediente, con fecha e IP |

## 2. Recorrido de un trámite

1. El ciudadano llena el formulario en la URL de Cloud Run y adjunta su documento.
2. Cloud Run guarda el archivo en Cloud Storage, crea el trámite en Cloud SQL (estado **Recibido**) y lo publica en el tópico `tramites-ingesta`.
3. Pub/Sub entrega el aviso a Cloud Run (`/pubsub/procesar`), con reintentos si algo falla.
4. Cloud Run envía el texto y los documentos a la IA (Gemini en Vertex AI), que devuelve los datos transcritos (incluida la MRZ), categoría, prioridad propuesta, confianza y resumen. Nombre y correo del ciudadano **no** se envían a la IA.
5. El código verifica la MRZ (dígitos de control OACI), el RUN, la nacionalidad, la edad, los vencimientos y los plazos legales; las reglas pueden **subir** la prioridad de la IA, nunca bajarla, y marcan si el caso requiere revisión humana o es confidencial.
6. El trámite queda **Clasificado** en Cloud SQL y se publica en `tramites-prioridad-alta`, `-media` o `-baja` (solo con identificadores, sin datos personales).
7. El ciudadano ve el estado con su enlace de seguimiento (código aleatorio de 128 bits, sin datos personales).
8. El detective entra a `/bandeja` (usuario y clave), ve los trámites ordenados por prioridad y cambia su estado a **En revisión** o **Resuelto**.

**Simplificaciones de la prueba de concepto** (respecto del diseño de PROD del Lab 2):
- El correo con Microsoft Graph se reemplaza por un formulario web, porque no tenemos acceso a la casilla de la PDI ni permisos de administrador de Microsoft 365. El resto del flujo es el mismo.
- Backend y portal van en un solo servicio de Cloud Run (en PROD son dos: `pdi-backend-api` y `pdi-web-portal`).
- Cloud SQL es zonal y `db-f1-micro` (en PROD es regional con alta disponibilidad). No tiene redes autorizadas: solo se accede con el conector de Cloud SQL de Cloud Run.
- La bandeja usa usuario y clave en vez del inicio de sesión con Entra ID.
- **IA:** el diseño de PROD usa Microsoft Foundry (Azure OpenAI). El recurso Foundry que entregó el curso fue dado de baja antes de la entrega, así que la PoC usa **Gemini en Vertex AI**, que se cobra a los mismos créditos educativos de GCP y no necesita claves (Cloud Run se autentica con su cuenta de servicio, rol `aiplatform.user`). El código soporta los dos motores: con `./scripts/configurar_ia.sh` se cambia a Foundry sin tocar nada más. Si la IA falla, el trámite no se pierde: se clasifica con reglas simples y queda marcado.

**Modo producción (`entorno = "prod"` en `terraform.tfvars`).** El mismo Terraform agrega el endurecimiento que la PoC no necesita (`terraform/produccion.tf`):

| Control | Qué hace |
|---|---|
| Cloud Armor + balanceador HTTPS | Reglas OWASP (inyección SQL, XSS, archivos, ejecución remota, escáneres), máx. 10 envíos por minuto por IP con bloqueo de 10 min, defensa adaptativa ante DDoS. Cloud Run deja de aceptar tráfico directo de internet. Requiere `dominio` y un registro DNS hacia `terraform output ip_balanceador`. |
| Llaves propias (Cloud KMS) | Cloud SQL, Cloud Storage y Secret Manager cifrados con una llave de la institución en Santiago, rotada cada 90 días. |
| Cloud SQL solo con IP privada | Sin dirección pública. Cloud Run entra por la VPC y verifica el certificado de la base (TLS contra la CA de la instancia). |
| Estado de Terraform protegido | `./scripts/estado_remoto.sh` lo mueve a un bucket versionado y sin acceso público (contiene las contraseñas generadas). |

El firewall parte en modo «solo registrar» (`waf_solo_registrar = true`) para revisar falsos positivos en los logs; después se cambia a `false` para que bloquee. La llave de KMS se asigna a Cloud SQL al crear la instancia: un proyecto que ya corrió en `poc` debe crear la base de producción desde cero.

## 3. Requisitos

- Un proyecto de GCP con facturación (créditos educativos) y rol **Propietario**.
- Nada más para la IA: Vertex AI se habilita solo con Terraform. (Opcional: un recurso de Microsoft Foundry con un modelo desplegado, si se quiere usar Foundry en vez de Gemini.)
- **Cloud Shell** (ya trae `gcloud`). Si no tiene Terraform, `desplegar.sh` lo instala solo en `~/bin`.

> Con `vertex_model = ""` y sin clave de Azure la app igual funciona, pero clasifica con reglas simples («modo simulado»).

## 4. Despliegue paso a paso

1. Abre [Cloud Shell](https://shell.cloud.google.com/) con la cuenta que tiene acceso al proyecto.
2. Sube esta carpeta (menú ⋮ → **Subir** → el `.zip`) y descomprímela:
   ```bash
   unzip pdi-lab3.zip && cd pdi-lab3
   ```
3. Crea el archivo de variables y pon el ID del proyecto:
   ```bash
   cp terraform/terraform.tfvars.example terraform/terraform.tfvars
   nano terraform/terraform.tfvars      # Ctrl+O para guardar, Ctrl+X para salir
   ```
4. Despliega todo:
   ```bash
   ./scripts/desplegar.sh
   ```
   Toma unos 10 a 15 minutos (Cloud SQL es lo más lento). Al final muestra la URL de la app, la de la bandeja y la clave del detective.
   Si en un proyecto recién creado falla por permisos (`PERMISSION_DENIED`, los permisos nuevos tardan unos minutos en propagarse), espera 1 minuto y vuelve a correr el mismo comando: Terraform continúa desde donde quedó.
5. *(Opcional)* Cambiar la IA a Microsoft Foundry (pide endpoint, implementación y clave; la clave no se ve al pegarla).
   El script prueba que el modelo responda antes de guardar nada, y luego redespliega:
   ```bash
   ./scripts/configurar_ia.sh
   ```
   - Endpoint: en Foundry → tu proyecto → **Inicio** («Punto de conexión de Azure OpenAI»).
   - Implementación: el nombre del modelo desplegado (pestaña **Modelos e implementaciones**).
   - La clave queda en Secret Manager; `terraform.tfvars` no se sube a GitHub.
6. Pruebas automáticas de punta a punta y de errores (26 verificaciones: flujo completo, IA real y no simulada, detección de cédula chilena de persona extranjera, OIDC, CSRF, 401, 404, 413, 415, 422…):
   ```bash
   ./scripts/pruebas_e2e.sh
   ```

## 5. Cómo probar la prueba de concepto

1. Abre la **URL de la app** y envía un trámite con una foto de cédula o pasaporte (puede ser un documento de ejemplo).
2. Copia el **enlace de seguimiento**: en unos segundos el estado pasa de *Recibido* a *Clasificado*.
3. Entra a **/bandeja** con usuario `detective` y la clave que mostró el despliegue (`terraform -chdir=terraform output -raw bandeja_clave`).
4. Abre el trámite: verás la prioridad, la categoría, el resumen y el texto leído por la IA y el motor usado (modelo y segundos que tardó). Cambia el estado a *En revisión* y vuelve al enlace de seguimiento para ver el cambio.
5. En la consola de GCP puedes mostrar cada pieza: Cloud Run (registros), Cloud Storage (el adjunto), Pub/Sub (suscripciones `tramites-prioridad-*-bandeja`) y Cloud SQL.

### Pruebas locales (sin nube)

```bash
pip install -r app/requirements.txt pytest httpx
python3 -m pytest -q tests        # 34 pruebas: MRZ, RUN, reglas, plazos, bloqueo de casos, seguridad y flujo completo
python3 scripts/generar_ejemplo.py  # documentos ficticios: notificación, reverso de cédula con MRZ y versión alterada
```

### Bloqueo de casos (un caso, una persona)

- Abrir `/bandeja/{id}` bloquea el caso a tu nombre por 5 minutos (`LEASE_MIN`); la página lo renueva cada 30 s (`/latido`). Si otra persona intenta abrirlo recibe **423 En uso**; si cierras el navegador, el bloqueo vence solo.
- `POST /bandeja/tomar-siguiente` asigna el siguiente caso disponible con `SELECT … FOR UPDATE SKIP LOCKED`: dos funcionarios nunca reciben el mismo.
- Máximo `WIP_MAX` (4) casos «En revisión» por persona, para que nadie acapare la fila.
- Cambiar estado o descargar documentos exige tener el caso abierto. La jefatura (`JEFATURA_USUARIOS`) puede liberar el bloqueo de otra persona; queda en `auditoria`.
- En la PoC con usuario y clave se pueden crear varias cuentas con `BANDEJA_CUENTAS="rojas:clave1,diaz:clave2"`. En producción, cada detective entra con su cuenta institucional (IAP).

### Plantillas HTML

Las plantillas de `app/templates/` ya incluyen el campo del reverso de la cédula (`inicio.html`), el bloque de validaciones y de bloqueo del caso (`_alertas.html`, incluido en `detalle.html`) y el botón «Tomar el siguiente caso disponible» (`bandeja.html`).

## 6. Borrar todo al terminar

```bash
./scripts/destruir.sh
```
Elimina Cloud Run, Cloud SQL, el bucket, Pub/Sub, los secretos y la cuenta de servicio, para no seguir gastando créditos.

## 7. Costo de la prueba

Todo se cobra a la cuenta de facturación con créditos educativos (USD 50). Valores aproximados en `southamerica-west1`:

| Servicio | Costo aproximado | Comentario |
| --- | --- | --- |
| Cloud SQL `db-f1-micro` + 10 GB SSD | ≈ USD 0,40 al día | Lo único que cobra aunque nadie use la app |
| Cloud Run | ≈ USD 0 | Escala a cero; capa gratuita de 2 millones de solicitudes al mes |
| Gemini 3.8 Flash (Vertex AI) | < USD 0,01 por trámite | Unos pocos miles de tokens por trámite, imagen incluida |
| Pub/Sub, Secret Manager, Storage, Artifact Registry | ≈ USD 0 | Dentro de la capa gratuita con este volumen |
| Cloud Build | ≈ USD 0 | 2 compilaciones de ~1 min por despliegue; 120 min gratis al día |

**Total para tener la PoC encendida 3 días con ~100 trámites de prueba: alrededor de USD 1,5.** Al terminar, `./scripts/destruir.sh` deja el costo en cero.

## 8. Diagrama final

![Diagrama final de la prueba de concepto](docs/diagrama_final.png)

## 9. Lecciones aprendidas

- **Infraestructura como código:** el mismo `desplegar.sh` se corrió varias veces mientras corregíamos errores; Terraform solo crea lo que falta, así que reintentar es seguro y cada arreglo quedó en el código, no en clics de la consola.
- **Dependencias de una nube nueva:** un proyecto recién creado no deja habilitar APIs hasta habilitar Cloud Resource Manager; y Cloud Build necesita permisos explícitos para subir la imagen. Ambos quedaron automatizados.
- **Construir la imagen en la nube:** con `docker build` en Cloud Shell la descarga de la imagen base demoraba más de 5 minutos y terminó en error; con Cloud Build tarda ~1 minuto.
- **Proveedor de IA:** el recurso de Microsoft Foundry del curso fue dado de baja antes de la entrega. Como la IA estaba aislada en una función con un contrato JSON fijo, cambiar a Gemini en Vertex AI fue agregar un motor, sin tocar el resto. Además, Vertex no necesita claves: Cloud Run usa su cuenta de servicio.
- **Diseño a prueba de fallas:** si la IA no responde, el trámite no se pierde (se clasifica con reglas y queda marcado), y Pub/Sub reintenta la entrega si Cloud Run falla.
- **Seguridad mínima viable:** secretos en Secret Manager, bucket sin acceso público, Cloud SQL sin redes autorizadas, push de Pub/Sub firmado con OIDC y bandeja con autenticación (probado: 401 y 403).
- **La IA propone, el código verifica:** la MRZ tiene dígitos de control; si la IA la transcribe mal o el documento fue alterado, el código lo detecta. Las fechas y plazos se calculan con código, no se le preguntan al modelo.

## 10. Estructura del repositorio

```
app/          Aplicación: main.py (web), ia.py (motores de IA), documentos.py (MRZ, RUN), reglas.py (prioridad y plazos)
accesos/      Control de acceso físico: torniquetes con reconocimiento facial + QR (Bun/TypeScript, 62 pruebas; ver accesos/README.md)
portal/       Portal_Migraciones.html: demostración completa en un solo archivo (se abre en el navegador)
tests/        Pruebas locales con pytest (34)
terraform/    Infraestructura como código (main.tf, variables.tf, outputs.tf, accesos.tf, produccion.tf)
scripts/      desplegar.sh · configurar_ia.sh · pruebas_e2e.sh · prueba.sh · destruir.sh · estado_remoto.sh · generar_ejemplo.py
ejemplos/     documento_ejemplo.png (documento ficticio para probar el OCR)
docs/         guia_calidad_seguridad_presupuesto.pdf (guía de calidad, seguridad, consistencia y presupuesto) · diagrama_final.png / .svg / .dot · presupuesto.py (modelo de costos)
```

Para correr la app en un computador sin nube: `cd app && pip install -r requirements.txt && uvicorn main:app --reload` (usa SQLite, una carpeta local y clasificación simulada).
