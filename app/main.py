"""PDI · Canal digital de trámites migratorios — Prueba de concepto (versión endurecida).

Una aplicación FastAPI en Cloud Run con dos roles:
  - Portal: formulario del ciudadano y seguimiento con código aleatorio.
  - Backend: guarda el trámite y sus adjuntos, lo encola en Pub/Sub, lo clasifica con IA
    (Gemini en Vertex AI o Microsoft Foundry), lo valida con reglas fijas y lo deja en la bandeja.

Módulos:
  ia.py          adaptadores de IA y contrato JSON
  documentos.py  validaciones deterministas (MRZ OACI, RUN, nacionalidad, menores, vencimientos)
  reglas.py      prioridad final, competencia PDI/SERMIG, plazos legales y revisión humana

Sin variables de entorno corre en modo local (SQLite, carpeta local, clasificación simulada).
"""
import base64
import json
import logging
import os
import secrets
import uuid
from datetime import date, datetime, timedelta, timezone
from urllib.parse import urlparse
from zoneinfo import ZoneInfo

from fastapi import BackgroundTasks, Depends, FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import HTMLResponse, RedirectResponse, Response
from fastapi.security import HTTPBasic, HTTPBasicCredentials
from fastapi.templating import Jinja2Templates
from sqlalchemy import (Boolean, Column, DateTime, Float, Integer, String, Text, case, create_engine, func, inspect,
                        or_, select, text, update)
from sqlalchemy.orm import Session, declarative_base, sessionmaker

import documentos as docs
import ia
import reglas

logging.basicConfig(level=logging.INFO)
log = logging.getLogger("pdi")

# ---------------------------------------------------------------- configuración
ZONA = ZoneInfo("America/Santiago")
DATABASE_URL = os.getenv("DATABASE_URL", "sqlite:///./local.db")
DB_CONNECT_ARGS: dict = {}
if os.getenv("DB_HOST") and os.getenv("DB_PASSWORD"):     # PROD: Cloud SQL solo con IP privada, por la VPC
    import ssl
    from urllib.parse import quote
    DATABASE_URL = f"postgresql+pg8000://pdi:{quote(os.environ['DB_PASSWORD'])}@{os.environ['DB_HOST']}:5432/tramites"
    # TLS verificado contra la CA de la instancia: nadie dentro de la red puede hacerse pasar por la base.
    # (El certificado de Cloud SQL no lleva la IP, por eso no se compara el nombre; la cadena sí se verifica.)
    _ctx = ssl.create_default_context(cadata=os.environ["DB_CA"])
    _ctx.check_hostname = False
    _ctx.verify_flags &= ~ssl.VERIFY_X509_STRICT
    DB_CONNECT_ARGS = {"ssl_context": _ctx}
elif os.getenv("DB_SOCKET") and os.getenv("DB_PASSWORD"):  # POC: Cloud SQL vía el conector de Cloud Run
    from urllib.parse import quote
    DATABASE_URL = (f"postgresql+pg8000://pdi:{quote(os.environ['DB_PASSWORD'])}@/tramites"
                    f"?unix_sock={os.environ['DB_SOCKET']}")
BUCKET = os.getenv("BUCKET", "")                       # vacío = carpeta local ./adjuntos
PROJECT = os.getenv("GOOGLE_CLOUD_PROJECT", "")
TOPIC_INGESTA = os.getenv("TOPIC_INGESTA", "")         # vacío = se procesa en la misma petición
TOPIC_PREFIJO = os.getenv("TOPIC_PRIORIDAD_PREFIJO", "tramites-prioridad-")
AUTH_MODO = os.getenv("AUTH_MODO", "basic")            # basic (PoC) | iap (Identity-Aware Proxy, cuentas individuales)
IAP_AUDIENCE = os.getenv("IAP_AUDIENCE", "")
BANDEJA_USUARIO = os.getenv("BANDEJA_USUARIO", "detective")
BANDEJA_CLAVE = os.getenv("BANDEJA_CLAVE", "")         # sin clave configurada, la bandeja no se abre
# PoC con varias personas (cada acción queda a su nombre): BANDEJA_CUENTAS="rojas:clave1,diaz:clave2"
BANDEJA_CUENTAS = dict(p.split(":", 1) for p in os.getenv("BANDEJA_CUENTAS", "").split(",") if ":" in p)
PUBSUB_AUDIENCE = os.getenv("PUBSUB_AUDIENCE", "")     # push autenticado con OIDC (recomendado)
PUBSUB_SA = os.getenv("PUBSUB_SA", "")                 # cuenta de servicio que firma el push
PUBSUB_TOKEN = os.getenv("PUBSUB_TOKEN", "")           # compatibilidad con la versión anterior (token en la URL)
TEMPLATES_DIR = os.getenv("TEMPLATES_DIR", os.path.join(os.path.dirname(__file__), "templates"))
MAX_BYTES = 8 * 1024 * 1024
BLOQUEO_PROCESO = timedelta(minutes=5)                 # si un worker muere a mitad, otro retoma tras 5 min
ESTADOS_DETECTIVE = ("En revisión", "Resuelto")
LEASE = timedelta(minutes=int(os.getenv("LEASE_MIN", "5")))   # un caso abierto se bloquea; vence sin actividad
WIP_MAX = int(os.getenv("WIP_MAX", "4"))                       # máximo de casos «En revisión» por funcionario
JEFATURA = {u.strip() for u in os.getenv("JEFATURA_USUARIOS", "").split(",") if u.strip()}

# Tipos permitidos, detectados por su contenido (no por lo que diga el navegador)
FIRMAS = [(b"\x89PNG\r\n\x1a\n", "image/png", "png"), (b"\xff\xd8\xff", "image/jpeg", "jpg"),
          (b"%PDF-", "application/pdf", "pdf")]


def tipo_real(datos: bytes) -> tuple[str, str] | None:
    for firma, mime, ext in FIRMAS:
        if datos.startswith(firma):
            return mime, ext
    if datos[:4] == b"RIFF" and datos[8:12] == b"WEBP":
        return "image/webp", "webp"
    if datos[4:12] in (b"ftypheic", b"ftypheix", b"ftypmif1"):
        return "image/heic", "heic"
    return None


# ---------------------------------------------------------------- base de datos
engine = create_engine(DATABASE_URL, pool_pre_ping=True,
                       connect_args={"check_same_thread": False} if DATABASE_URL.startswith("sqlite") else DB_CONNECT_ARGS)
SessionLocal = sessionmaker(bind=engine)
Base = declarative_base()
ahora = lambda: datetime.now(timezone.utc)


class Tramite(Base):
    __tablename__ = "tramites"
    id = Column(Integer, primary_key=True, autoincrement=True)
    numero = Column(String(32), unique=True)
    codigo = Column(String(32), unique=True, index=True)      # código aleatorio del enlace de seguimiento
    nombre = Column(String(200))
    correo = Column(String(200))
    asunto = Column(String(300))
    mensaje = Column(Text)
    adjunto = Column(String(500))                            # anverso / documento principal
    adjunto_tipo = Column(String(100))
    adjunto_reverso = Column(String(500))                    # reverso de la cédula (donde está la MRZ)
    adjunto_reverso_tipo = Column(String(100))
    estado = Column(String(30), default="Recibido")          # Recibido → Clasificado → En revisión → Resuelto
    prioridad = Column(String(10))                           # prioridad final (reglas + IA)
    prioridad_ia = Column(String(10))                        # lo que propuso la IA, para medir su calidad
    categoria = Column(String(100))
    competencia = Column(String(20))                         # PDI | SERMIG | OTRO | INCIERTO
    tipo_documento = Column(String(100))
    resumen = Column(Text)
    texto_ocr = Column(Text)
    motor_ia = Column(String(100))
    confianza_ia = Column(Float)
    hallazgos = Column(Text)                                 # JSON: alertas de las validaciones
    datos_titular = Column(Text)                             # JSON: nacionalidad, RUN, fechas (verificados)
    motivo_prioridad = Column(Text)
    vencimiento_plazo = Column(String(10))                   # AAAA-MM-DD
    requiere_revision = Column(Boolean, default=True)
    confidencial = Column(Boolean, default=False)
    procesando_desde = Column(DateTime(timezone=True))       # bloqueo para no procesar dos veces
    asignado_a = Column(String(200), index=True)             # funcionario responsable del caso
    bloqueado_por = Column(String(200))                      # quién lo tiene abierto ahora (uno a la vez)
    bloqueo_hasta = Column(DateTime(timezone=True))          # el bloqueo vence solo si no hay actividad
    creado = Column(DateTime(timezone=True), default=ahora)
    actualizado = Column(DateTime(timezone=True), default=ahora)

    @property
    def hallazgos_lista(self) -> list[dict]:
        try:
            return json.loads(self.hallazgos or "[]")
        except ValueError:
            return []

    @property
    def titular(self) -> dict:
        try:
            return json.loads(self.datos_titular or "{}")
        except ValueError:
            return {}


class Auditoria(Base):
    """Quién vio o cambió qué y cuándo. En la PDI esto es obligatorio, no opcional."""
    __tablename__ = "auditoria"
    id = Column(Integer, primary_key=True, autoincrement=True)
    momento = Column(DateTime(timezone=True), default=ahora, index=True)
    usuario = Column(String(200))
    accion = Column(String(40))
    tramite_id = Column(Integer, index=True)
    detalle = Column(String(500))
    ip = Column(String(64))


def migrar():
    """Crea tablas y agrega columnas nuevas a una base existente (la PoC ya desplegada).
    En producción esto se reemplaza por migraciones versionadas (Alembic)."""
    Base.metadata.create_all(engine)
    existentes = {c["name"] for c in inspect(engine).get_columns("tramites")}
    with engine.begin() as cx:
        for col in Tramite.__table__.columns:
            if col.name not in existentes:
                tipo = col.type.compile(engine.dialect)
                existe = "IF NOT EXISTS " if engine.dialect.name == "postgresql" else ""   # varias instancias a la vez
                cx.execute(text(f"ALTER TABLE tramites ADD COLUMN {existe}{col.name} {tipo}"))
                log.info("Columna agregada: tramites.%s", col.name)


migrar()


def db():
    s = SessionLocal()
    try:
        yield s
    finally:
        s.close()


def auditar(s: Session, request: Request | None, usuario: str, accion: str, tramite_id: int | None = None,
            detalle: str = ""):
    ip = (request.headers.get("x-forwarded-for", "").split(",")[0].strip() or
          (request.client.host if request.client else "")) if request else ""
    s.add(Auditoria(usuario=usuario, accion=accion, tramite_id=tramite_id, detalle=detalle[:500], ip=ip[:64]))
    s.commit()
    log.info("AUDITORIA usuario=%s accion=%s tramite=%s", usuario, accion, tramite_id)


# ---------------------------------------------------------------- almacenamiento de adjuntos
def guardar_adjunto(nombre: str, datos: bytes, tipo: str) -> str:
    if BUCKET:
        from google.cloud import storage
        blob = storage.Client().bucket(BUCKET).blob(nombre)
        blob.upload_from_string(datos, content_type=tipo)
        return f"gs://{BUCKET}/{nombre}"
    os.makedirs("adjuntos", exist_ok=True)
    ruta = os.path.join("adjuntos", os.path.basename(nombre))
    with open(ruta, "wb") as f:
        f.write(datos)
    return ruta


def leer_adjunto(ruta: str) -> bytes:
    if ruta.startswith("gs://"):
        from google.cloud import storage
        bucket, nombre = ruta[5:].split("/", 1)
        return storage.Client().bucket(bucket).blob(nombre).download_as_bytes()
    with open(ruta, "rb") as f:
        return f.read()


# ---------------------------------------------------------------- Pub/Sub
def publicar(topico: str, mensaje: dict):
    if not (topico and PROJECT):
        return
    from google.cloud import pubsub_v1
    pub = pubsub_v1.PublisherClient()
    pub.publish(pub.topic_path(PROJECT, topico), json.dumps(mensaje).encode()).result(timeout=30)


# ---------------------------------------------------------------- procesamiento
def tomar_para_procesar(s: Session, tramite_id: int) -> bool:
    """Bloqueo optimista: solo un worker procesa cada trámite aunque Pub/Sub entregue dos veces."""
    limite = ahora() - BLOQUEO_PROCESO
    r = s.execute(update(Tramite)
                  .where(Tramite.id == tramite_id, Tramite.estado == "Recibido",
                         or_(Tramite.procesando_desde.is_(None), Tramite.procesando_desde < limite))
                  .values(procesando_desde=ahora()).execution_options(synchronize_session=False))
    s.commit()
    return r.rowcount == 1


def procesar(tramite_id: int):
    """Paso asíncrono: IA → validaciones de documentos → reglas → BD → tópico de prioridad.
    Si algo falla, se libera el bloqueo y se relanza el error para que Pub/Sub reintente
    (y tras 5 intentos el mensaje va a la cola de fallidos)."""
    with SessionLocal() as s:
        if not tomar_para_procesar(s, tramite_id):
            return
        t = s.get(Tramite, tramite_id)
        try:
            archivos = []
            for ruta, tipo in ((t.adjunto, t.adjunto_tipo), (t.adjunto_reverso, t.adjunto_reverso_tipo)):
                if ruta:
                    archivos.append((leer_adjunto(ruta), tipo or ""))
            r = ia.clasificar(t.asunto or "", t.mensaje or "", archivos)
            hallazgos, titular = docs.analizar_documentos(r.get("documentos", []), date.today(), t.nombre or "")
            d = reglas.decidir(r, hallazgos, t.asunto or "", t.mensaje or "", date.today(), r.get("motor_ia", ""))

            t.prioridad, t.prioridad_ia = d.prioridad, d.prioridad_ia
            t.categoria = r.get("categoria", "")[:100]
            t.competencia = d.competencia
            t.tipo_documento = r.get("tipo_documento", "")[:100]
            t.resumen = r.get("resumen", "")
            t.texto_ocr = r.get("texto_ocr", "")
            t.motor_ia = r.get("motor_ia", "")[:100]
            t.confianza_ia = r.get("confianza")
            t.hallazgos = json.dumps([h.a_dict() for h in d.hallazgos], ensure_ascii=False)
            t.datos_titular = json.dumps(titular, ensure_ascii=False, default=str)
            t.motivo_prioridad = "; ".join(d.motivos + ([r["motivo_prioridad"]] if r.get("motivo_prioridad") else []))
            t.vencimiento_plazo = d.vencimiento_plazo.isoformat() if d.vencimiento_plazo else None
            t.requiere_revision, t.confidencial = d.requiere_revision, d.confidencial
            t.estado, t.actualizado, t.procesando_desde = "Clasificado", ahora(), None
            s.commit()
        except Exception:
            s.rollback()
            s.execute(update(Tramite).where(Tramite.id == tramite_id).values(procesando_desde=None))
            s.commit()
            raise
        # El mensaje al tópico lleva solo identificadores: nada de datos personales en la mensajería.
        publicar(TOPIC_PREFIJO + t.prioridad.lower(), {"id": t.id, "numero": t.numero, "prioridad": t.prioridad,
                                                         "revision": t.requiere_revision})
        log.info("Trámite %s clasificado: prioridad=%s competencia=%s revisión=%s alertas=%d",
                 t.numero, t.prioridad, t.competencia, t.requiere_revision, len(d.hallazgos))


# ---------------------------------------------------------------- web
app = FastAPI(title="PDI · Trámites migratorios (PoC)", docs_url=None, redoc_url=None, openapi_url=None)
templates = Jinja2Templates(directory=TEMPLATES_DIR)
seguridad = HTTPBasic(auto_error=False)


@app.middleware("http")
async def cabeceras_seguridad(request: Request, call_next):
    resp = await call_next(request)
    resp.headers.setdefault("X-Content-Type-Options", "nosniff")
    resp.headers.setdefault("X-Frame-Options", "DENY")
    resp.headers.setdefault("Referrer-Policy", "no-referrer")           # el código de seguimiento no se filtra
    resp.headers.setdefault("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
    resp.headers.setdefault("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
    resp.headers.setdefault("Content-Security-Policy",
                            "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; "
                            "script-src 'self' 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; "
                            "base-uri 'none'; object-src 'none'")
    if request.url.path.startswith(("/bandeja", "/seguimiento", "/tramites")):
        resp.headers["Cache-Control"] = "no-store"
    return resp


def _verificar_iap(request: Request) -> str:
    from google.auth.transport import requests as greq
    from google.oauth2 import id_token
    jwt = request.headers.get("x-goog-iap-jwt-assertion", "")
    if not (jwt and IAP_AUDIENCE):
        raise HTTPException(401, "Se requiere inicio de sesión institucional")
    try:
        info = id_token.verify_token(jwt, greq.Request(), audience=IAP_AUDIENCE,
                                     certs_url="https://www.gstatic.com/iap/verify/public_key")
    except Exception:
        raise HTTPException(401, "Sesión inválida")
    return info.get("email", "desconocido")


def detective(request: Request, cred: HTTPBasicCredentials | None = Depends(seguridad)) -> str:
    """Identifica al funcionario. En PROD: IAP con cuentas institucionales (cada acción queda a su nombre)."""
    if AUTH_MODO == "iap":
        return _verificar_iap(request)
    cuentas = dict(BANDEJA_CUENTAS)
    if BANDEJA_CLAVE:
        cuentas.setdefault(BANDEJA_USUARIO, BANDEJA_CLAVE)
    clave = cuentas.get(cred.username, "") if cred else ""
    # compare_digest siempre se ejecuta (también con usuario desconocido) para no revelar qué usuarios existen
    ok = bool(cred) and secrets.compare_digest(cred.password, clave or secrets.token_hex(16)) and bool(clave)
    if not ok:
        if cred:
            log.warning("Intento de acceso fallido a la bandeja desde %s", request.client.host if request.client else "?")
        raise HTTPException(401, "Credenciales inválidas", headers={"WWW-Authenticate": "Basic"})
    return cred.username


def mismo_origen(request: Request):
    """Protección CSRF para formularios con sesión: el POST debe venir de esta misma aplicación."""
    origen = request.headers.get("origin") or request.headers.get("referer")
    if origen and urlparse(origen).netloc != request.url.netloc:
        raise HTTPException(403, "Origen no permitido")


@app.get("/", response_class=HTMLResponse)
def inicio(request: Request):
    return templates.TemplateResponse(request, "inicio.html", {})


async def _leer_archivo(archivo: UploadFile | None) -> tuple[bytes, str, str] | None:
    if not (archivo and archivo.filename):
        return None
    datos = await archivo.read(MAX_BYTES + 1)
    if len(datos) > MAX_BYTES:
        raise HTTPException(413, "El archivo supera 8 MB")
    detectado = tipo_real(datos)
    if not detectado:
        raise HTTPException(415, "Formato no permitido: envíe una foto (JPG, PNG, WEBP, HEIC) o un PDF")
    return datos, detectado[0], detectado[1]


@app.post("/tramites", response_class=HTMLResponse)
async def crear_tramite(request: Request, tareas: BackgroundTasks,
                        nombre: str = Form(..., max_length=200), correo: str = Form(..., max_length=200),
                        asunto: str = Form(..., max_length=300), mensaje: str = Form(..., max_length=8000),
                        documento: UploadFile | None = File(None), documento_reverso: UploadFile | None = File(None),
                        s: Session = Depends(db)):
    if "@" not in correo or "." not in correo.split("@")[-1]:
        raise HTTPException(422, "Correo electrónico no válido")
    anverso = await _leer_archivo(documento)
    reverso = await _leer_archivo(documento_reverso)
    t = Tramite(codigo=secrets.token_urlsafe(16), nombre=nombre.strip(), correo=correo.strip(),
                asunto=asunto.strip(), mensaje=mensaje.strip())
    # Nombre del objeto aleatorio: el nombre original del archivo (que elige el usuario) no se usa.
    if anverso:
        t.adjunto = guardar_adjunto(f"tramites/{uuid.uuid4()}.{anverso[2]}", anverso[0], anverso[1])
        t.adjunto_tipo = anverso[1]
    if reverso:
        t.adjunto_reverso = guardar_adjunto(f"tramites/{uuid.uuid4()}.{reverso[2]}", reverso[0], reverso[1])
        t.adjunto_reverso_tipo = reverso[1]
    s.add(t)
    s.commit()
    t.numero = f"PDI-{datetime.now(ZONA).year}-{t.id:06d}"
    s.commit()
    if TOPIC_INGESTA and PROJECT:
        publicar(TOPIC_INGESTA, {"id": t.id})          # Pub/Sub entrega el aviso a /pubsub/procesar
    else:
        tareas.add_task(procesar, t.id)                # modo local: se procesa en segundo plano
    enlace = str(request.url_for("seguimiento")) + f"?codigo={t.codigo}"
    return templates.TemplateResponse(request, "recibido.html", {"t": t, "enlace": enlace})


def _push_autorizado(request: Request, token: str) -> bool:
    if PUBSUB_AUDIENCE:                                 # OIDC: Pub/Sub firma cada push con su cuenta de servicio
        from google.auth.transport import requests as greq
        from google.oauth2 import id_token
        auth = request.headers.get("authorization", "")
        if not auth.lower().startswith("bearer "):
            return False
        try:
            info = id_token.verify_oauth2_token(auth[7:], greq.Request(), audience=PUBSUB_AUDIENCE)
        except Exception:
            return False
        return info.get("email_verified") is True and (not PUBSUB_SA or info.get("email") == PUBSUB_SA)
    if PUBSUB_TOKEN:
        return secrets.compare_digest(token, PUBSUB_TOKEN)
    return not PROJECT                                  # sin nube (modo local) no hay push real


@app.post("/pubsub/procesar")
async def pubsub_procesar(request: Request, token: str = ""):
    if not _push_autorizado(request, token):
        raise HTTPException(403)
    try:
        sobre = await request.json()
        tramite_id = int(json.loads(base64.b64decode(sobre["message"]["data"]))["id"])
    except Exception:
        log.error("Mensaje de Pub/Sub malformado: se descarta sin reintentar")
        return Response(status_code=204)
    procesar(tramite_id)                                # si falla → 500 → Pub/Sub reintenta → cola de fallidos
    return Response(status_code=204)


@app.get("/seguimiento", response_class=HTMLResponse, name="seguimiento")
def seguimiento(request: Request, codigo: str = "", s: Session = Depends(db)):
    t = s.scalar(select(Tramite).where(Tramite.codigo == codigo)) if 8 <= len(codigo) <= 40 else None
    return templates.TemplateResponse(request, "seguimiento.html", {"t": t, "codigo": codigo},
                                      status_code=404 if codigo and not t else 200)


ORDEN_SQL = case({"Alta": 0, "Media": 1, "Baja": 2}, value=Tramite.prioridad, else_=3)


@app.get("/bandeja", response_class=HTMLResponse)
def bandeja(request: Request, prioridad: str = "", estado: str = "", pagina: int = 1,
            usuario: str = Depends(detective), s: Session = Depends(db)):
    q = select(Tramite)
    if prioridad in reglas.ORDEN:
        q = q.where(Tramite.prioridad == prioridad)
    if estado:
        q = q.where(Tramite.estado == estado)
    q = q.order_by(ORDEN_SQL, Tramite.vencimiento_plazo.is_(None), Tramite.vencimiento_plazo, Tramite.id.desc())
    filas = s.scalars(q.limit(100).offset(max(pagina - 1, 0) * 100)).all()
    auditar(s, request, usuario, "ver_bandeja", detalle=f"prioridad={prioridad} estado={estado} pagina={pagina}")
    return templates.TemplateResponse(request, "bandeja.html", {"filas": filas, "usuario": usuario, "pagina": pagina})


def _tramite(s: Session, tid: int) -> Tramite:
    t = s.get(Tramite, tid)
    if not t:
        raise HTTPException(404)
    return t


# ---------------------------------------------------------------- bloqueo: un caso, una persona a la vez
def _libre(usuario: str):
    """Condición SQL: nadie más tiene el caso abierto (o su bloqueo ya venció)."""
    return or_(Tramite.bloqueado_por.is_(None), Tramite.bloqueado_por == usuario, Tramite.bloqueo_hasta < ahora())


def tomar_bloqueo(s: Session, tid: int, usuario: str) -> bool:
    """UPDATE condicional y atómico: si dos funcionarios abren el mismo caso a la vez, la base de datos deja
    pasar solo a uno. También suelta cualquier otro caso que esa persona tuviera abierto."""
    r = s.execute(update(Tramite).where(Tramite.id == tid, _libre(usuario))
                  .values(bloqueado_por=usuario, bloqueo_hasta=ahora() + LEASE).execution_options(synchronize_session=False))
    if r.rowcount == 1:
        s.execute(update(Tramite).where(Tramite.bloqueado_por == usuario, Tramite.id != tid)
                  .values(bloqueado_por=None, bloqueo_hasta=None).execution_options(synchronize_session=False))
    s.commit()
    return r.rowcount == 1


def tiene_bloqueo(t: Tramite, usuario: str) -> bool:
    hasta = t.bloqueo_hasta
    if hasta is not None and hasta.tzinfo is None:            # SQLite devuelve fechas sin zona horaria
        hasta = hasta.replace(tzinfo=timezone.utc)
    return t.bloqueado_por == usuario and hasta is not None and hasta > ahora()


def _pagina_en_uso(t: Tramite) -> HTMLResponse:
    from html import escape
    hasta = t.bloqueo_hasta
    if hasta is not None and hasta.tzinfo is None:
        hasta = hasta.replace(tzinfo=timezone.utc)
    hora = hasta.astimezone(ZONA).strftime("%H:%M") if hasta else "pronto"
    return HTMLResponse(
        f"<!doctype html><meta charset='utf-8'><title>Caso en uso</title>"
        f"<p>El trámite {escape(t.numero or '')} está abierto por <b>{escape(t.bloqueado_por or '')}</b>. "
        f"Un caso lo trabaja una sola persona a la vez; se libera solo a las {hora} si no hay actividad.</p>"
        f"<form method='post' action='/bandeja/tomar-siguiente'><button>Tomar el siguiente disponible</button></form>"
        f"<p><a href='/bandeja'>Volver a la bandeja</a></p>", status_code=423)


@app.post("/bandeja/tomar-siguiente")
def tomar_siguiente(request: Request, usuario: str = Depends(detective), s: Session = Depends(db)):
    """Asigna el siguiente caso disponible. En PostgreSQL usa FOR UPDATE SKIP LOCKED: dos funcionarios que
    piden caso en el mismo instante reciben casos distintos, sin esperar uno al otro."""
    mismo_origen(request)
    en_revision = s.scalar(select(func.count()).select_from(Tramite)
                           .where(Tramite.estado == "En revisión", Tramite.asignado_a == usuario))
    if en_revision >= WIP_MAX:
        raise HTTPException(409, f"Tiene {WIP_MAX} casos en revisión: cierre o devuelva uno antes de tomar otro")
    candidatos = s.scalars(select(Tramite.id)
                           .where(Tramite.estado == "Clasificado", Tramite.asignado_a.is_(None), _libre(usuario))
                           .order_by(ORDEN_SQL, Tramite.vencimiento_plazo.is_(None), Tramite.vencimiento_plazo,
                                     Tramite.creado)
                           .limit(5).with_for_update(skip_locked=True)).all()
    for tid in candidatos:       # el UPDATE condicional protege también en bases sin SKIP LOCKED (SQLite)
        r = s.execute(update(Tramite)
                      .where(Tramite.id == tid, Tramite.asignado_a.is_(None), Tramite.estado == "Clasificado",
                             _libre(usuario))
                      .values(asignado_a=usuario, estado="En revisión", bloqueado_por=usuario,
                              bloqueo_hasta=ahora() + LEASE, actualizado=ahora())
                      .execution_options(synchronize_session=False))
        if r.rowcount == 1:
            s.execute(update(Tramite).where(Tramite.bloqueado_por == usuario, Tramite.id != tid)
                      .values(bloqueado_por=None, bloqueo_hasta=None).execution_options(synchronize_session=False))
            s.commit()
            auditar(s, request, usuario, "tomar_siguiente", tid)
            return RedirectResponse(f"/bandeja/{tid}", status_code=303)
    s.commit()
    raise HTTPException(404, "No hay casos disponibles")


@app.post("/bandeja/{tid}/latido", status_code=204)
def latido(tid: int, usuario: str = Depends(detective), s: Session = Depends(db)):
    """La página del expediente llama aquí cada 30 s: mantiene el bloqueo mientras el caso está abierto."""
    r = s.execute(update(Tramite).where(Tramite.id == tid, Tramite.bloqueado_por == usuario)
                  .values(bloqueo_hasta=ahora() + LEASE).execution_options(synchronize_session=False))
    s.commit()
    if r.rowcount != 1:
        raise HTTPException(409, "Ya no tiene este caso abierto")


@app.post("/bandeja/{tid}/liberar")
def liberar(request: Request, tid: int, usuario: str = Depends(detective), s: Session = Depends(db)):
    """Cerrar el caso propio, o (solo jefatura) liberar el de otra persona. Todo queda auditado."""
    mismo_origen(request)
    t = _tramite(s, tid)
    if t.bloqueado_por and t.bloqueado_por != usuario:
        if usuario not in JEFATURA:
            raise HTTPException(403, "Solo la jefatura puede liberar un caso abierto por otra persona")
        auditar(s, request, usuario, "forzar_liberacion", tid, f"bloqueo de {t.bloqueado_por}")
    else:
        auditar(s, request, usuario, "liberar", tid)
    s.execute(update(Tramite).where(Tramite.id == tid).values(bloqueado_por=None, bloqueo_hasta=None).execution_options(synchronize_session=False))
    s.commit()
    return RedirectResponse("/bandeja", status_code=303)


@app.get("/bandeja/{tid}", response_class=HTMLResponse)
def detalle(request: Request, tid: int, usuario: str = Depends(detective), s: Session = Depends(db)):
    t = _tramite(s, tid)
    if not tomar_bloqueo(s, tid, usuario):
        s.refresh(t)
        auditar(s, request, usuario, "acceso_denegado_en_uso", tid, f"en uso por {t.bloqueado_por}")
        return _pagina_en_uso(t)
    s.refresh(t)
    auditar(s, request, usuario, "ver_detalle", tid)
    return templates.TemplateResponse(request, "detalle.html", {"t": t, "usuario": usuario})


@app.get("/bandeja/{tid}/documento")
def documento(request: Request, tid: int, cara: str = "anverso", usuario: str = Depends(detective),
              s: Session = Depends(db)):
    t = _tramite(s, tid)
    if not tiene_bloqueo(t, usuario):
        raise HTTPException(409, "Abra el caso antes de descargar sus documentos")
    ruta, tipo = (t.adjunto_reverso, t.adjunto_reverso_tipo) if cara == "reverso" else (t.adjunto, t.adjunto_tipo)
    if not ruta:
        raise HTTPException(404)
    auditar(s, request, usuario, "descargar_documento", tid, cara)
    tipo = tipo if tipo in {m for _, m, _ in FIRMAS} | {"image/webp", "image/heic"} else "application/octet-stream"
    ext = tipo.split("/")[-1].replace("jpeg", "jpg")
    # attachment + sandbox: un archivo malicioso no puede ejecutarse dentro de la sesión del detective
    return Response(leer_adjunto(ruta), media_type=tipo, headers={
        "Content-Disposition": f'attachment; filename="{t.numero}-{cara}.{ext}"',
        "Content-Security-Policy": "sandbox", "Cache-Control": "no-store"})


@app.post("/bandeja/{tid}/estado")
def cambiar_estado(request: Request, tid: int, estado: str = Form(...), usuario: str = Depends(detective),
                   s: Session = Depends(db)):
    mismo_origen(request)
    if estado not in ESTADOS_DETECTIVE:
        raise HTTPException(400)
    t = _tramite(s, tid)
    if not tiene_bloqueo(t, usuario):
        raise HTTPException(409, "El caso no está abierto por usted (o su bloqueo venció): ábralo de nuevo")
    if t.asignado_a and t.asignado_a != usuario:
        raise HTTPException(409, f"El caso está asignado a {t.asignado_a}")
    anterior = t.estado
    t.estado, t.actualizado, t.asignado_a = estado, ahora(), usuario
    if estado == "Resuelto":                                  # caso cerrado: se libera para auditoría y consulta
        t.bloqueado_por, t.bloqueo_hasta = None, None
    s.commit()
    auditar(s, request, usuario, "cambiar_estado", tid, f"{anterior} → {estado}")
    return RedirectResponse(f"/bandeja/{tid}", status_code=303)


@app.get("/salud")
def salud():
    return {"ok": True, "ia": ia.motor_ia(), "modelo": ia.nombre_modelo(), "prompt": ia.VERSION_PROMPT,
            "bd": DATABASE_URL.split(":")[0].split("+")[0], "pubsub": bool(TOPIC_INGESTA), "bucket": bool(BUCKET),
            "push_oidc": bool(PUBSUB_AUDIENCE), "auth": AUTH_MODO}
