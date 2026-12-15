"""Pruebas de la aplicación completa en modo local (equivalen a las de pruebas_e2e.sh, sin nube)."""
import base64
import json
import re

from fastapi.testclient import TestClient

import main

cliente = TestClient(main.app)
AUTH = ("detective", "clave-de-prueba")
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")


def enviar(asunto="Orden de expulsión", mensaje="Me notificaron una expulsión y el plazo vence mañana", **archivos):
    files = {k: (f"{k}.png", v, "image/png") for k, v in archivos.items()}
    return cliente.post("/tramites", data={"nombre": "Ana Pérez", "correo": "ana@example.com",
                                           "asunto": asunto, "mensaje": mensaje}, files=files or None)


def test_flujo_completo_y_auditoria():
    r = enviar(documento=PNG, documento_reverso=PNG)
    assert r.status_code == 200
    numero = re.search(r"PDI-\d{4}-\d+", r.text).group(0)
    codigo = re.search(r"codigo=([\w-]+)", r.text).group(1)
    assert len(codigo) >= 20                                         # código no enumerable
    assert r.headers["cache-control"] == "no-store" and r.headers["referrer-policy"] == "no-referrer"

    assert "Clasificado" in cliente.get(f"/seguimiento?codigo={codigo}").text
    assert cliente.get("/bandeja").status_code == 401
    assert cliente.get("/bandeja", auth=("detective", "mala")).status_code == 401
    b = cliente.get("/bandeja", auth=AUTH)
    tid = int(re.search(rf'/bandeja/(\d+)">{numero}', b.text).group(1))

    det = cliente.get(f"/bandeja/{tid}", auth=AUTH)
    assert "Requiere revisión humana" in det.text                    # modo simulado → siempre revisión
    t = main.SessionLocal().get(main.Tramite, tid)
    assert t.prioridad == "Alta" and t.competencia == "PDI" and t.adjunto_reverso

    doc = cliente.get(f"/bandeja/{tid}/documento?cara=reverso", auth=AUTH)
    assert doc.status_code == 200 and doc.headers["content-disposition"].startswith("attachment")
    assert doc.headers["content-security-policy"] == "sandbox"

    # CSRF: un POST desde otro sitio se rechaza; desde la app se acepta
    malo = cliente.post(f"/bandeja/{tid}/estado", data={"estado": "Resuelto"}, auth=AUTH,
                        headers={"origin": "https://sitio-malicioso.example"}, follow_redirects=False)
    assert malo.status_code == 403
    ok = cliente.post(f"/bandeja/{tid}/estado", data={"estado": "En revisión"}, auth=AUTH, follow_redirects=False)
    assert ok.status_code == 303
    assert "En revisión" in cliente.get(f"/seguimiento?codigo={codigo}").text

    with main.SessionLocal() as s:
        acciones = [a.accion for a in s.query(main.Auditoria).filter_by(tramite_id=tid)]
    assert {"ver_detalle", "descargar_documento", "cambiar_estado"} <= set(acciones)


def test_errores():
    assert cliente.post("/bandeja/1/estado", data={"estado": "Borrado"}, auth=AUTH).status_code == 400
    assert cliente.get("/bandeja/999999", auth=AUTH).status_code == 404
    assert cliente.get("/seguimiento?codigo=codigo-falso").status_code == 404
    assert cliente.post("/tramites", data={"nombre": "X"}).status_code == 422
    assert enviar(documento=b"x" * (8 * 1024 * 1024 + 10)).status_code == 413
    assert enviar(documento=b"<html><script>alert(1)</script></html>").status_code == 415   # no es imagen ni PDF


def test_push_pubsub_requiere_autorizacion(monkeypatch):
    monkeypatch.setattr(main, "PROJECT", "proyecto")
    monkeypatch.setattr(main, "PUBSUB_TOKEN", "t" * 32)
    cuerpo = {"message": {"data": base64.b64encode(json.dumps({"id": 1}).encode()).decode()}}
    assert cliente.post("/pubsub/procesar", json=cuerpo).status_code == 403
    assert cliente.post("/pubsub/procesar?token=" + "t" * 32, json={"basura": 1}).status_code == 204


def test_procesamiento_idempotente():
    r = enviar(asunto="Consulta", mensaje="Horario de atención")
    numero = re.search(r"PDI-\d{4}-(\d+)", r.text).group(1)
    tid = int(numero)
    with main.SessionLocal() as s:
        assert not main.tomar_para_procesar(s, tid)                 # ya clasificado: no se vuelve a procesar


# ---------------------------------------------------------------- bloqueo: un caso, una persona
ROJAS, DIAZ, JEFA = ("rojas", "c1"), ("diaz", "c2"), ("jefa", "c3")


def _equipo(monkeypatch):
    monkeypatch.setattr(main, "BANDEJA_CUENTAS", {"rojas": "c1", "diaz": "c2", "jefa": "c3"})
    monkeypatch.setattr(main, "JEFATURA", {"jefa"})


def _nuevo(asunto="Certificado de viajes", mensaje="Necesito mis entradas y salidas"):
    r = enviar(asunto=asunto, mensaje=mensaje)
    return int(re.search(r"PDI-\d{4}-(\d+)", r.text).group(1))


def test_un_caso_lo_abre_una_sola_persona(monkeypatch):
    _equipo(monkeypatch)
    tid = _nuevo()
    assert cliente.get(f"/bandeja/{tid}", auth=ROJAS).status_code == 200
    ocupado = cliente.get(f"/bandeja/{tid}", auth=DIAZ)
    assert ocupado.status_code == 423 and "rojas" in ocupado.text
    # Díaz no puede cambiar el estado ni descargar mientras Rojas lo tiene abierto
    assert cliente.post(f"/bandeja/{tid}/estado", data={"estado": "Resuelto"}, auth=DIAZ).status_code == 409
    # Díaz no puede liberar el caso de otra persona; la jefatura sí, y queda auditado
    assert cliente.post(f"/bandeja/{tid}/liberar", auth=DIAZ).status_code == 403
    assert cliente.post(f"/bandeja/{tid}/liberar", auth=JEFA, follow_redirects=False).status_code == 303
    assert cliente.get(f"/bandeja/{tid}", auth=DIAZ).status_code == 200
    with main.SessionLocal() as s:
        assert s.query(main.Auditoria).filter_by(tramite_id=tid, accion="forzar_liberacion").count() == 1


def test_bloqueo_vencido_se_libera_solo(monkeypatch):
    _equipo(monkeypatch)
    tid = _nuevo()
    assert cliente.get(f"/bandeja/{tid}", auth=ROJAS).status_code == 200
    with main.SessionLocal() as s:                          # Rojas cerró el navegador hace 10 minutos
        s.execute(main.update(main.Tramite).where(main.Tramite.id == tid)
                  .values(bloqueo_hasta=main.ahora() - main.timedelta(minutes=10)))
        s.commit()
    assert cliente.get(f"/bandeja/{tid}", auth=DIAZ).status_code == 200
    assert cliente.post(f"/bandeja/{tid}/latido", auth=ROJAS).status_code == 409   # Rojas ya no lo tiene


def test_tomar_siguiente_nunca_entrega_el_mismo_caso(monkeypatch):
    _equipo(monkeypatch)
    with main.SessionLocal() as s:                          # fila limpia para la prueba
        s.execute(main.update(main.Tramite).values(estado="Resuelto", bloqueado_por=None))
        s.commit()
    a, b = _nuevo("Expulsión", "Me notificaron una expulsión"), _nuevo()
    r1 = cliente.post("/bandeja/tomar-siguiente", auth=ROJAS, follow_redirects=False)
    r2 = cliente.post("/bandeja/tomar-siguiente", auth=DIAZ, follow_redirects=False)
    t1, t2 = r1.headers["location"], r2.headers["location"]
    assert t1 != t2 and {t1, t2} == {f"/bandeja/{a}", f"/bandeja/{b}"}
    assert t1 == f"/bandeja/{a}"                             # la expulsión (Alta) sale primero
    assert cliente.post("/bandeja/tomar-siguiente", auth=JEFA).status_code == 404   # no quedan casos


def test_limite_de_casos_por_persona(monkeypatch):
    _equipo(monkeypatch)
    monkeypatch.setattr(main, "WIP_MAX", 2)
    with main.SessionLocal() as s:
        s.execute(main.update(main.Tramite).values(estado="Resuelto", bloqueado_por=None))
        s.commit()
    for _ in range(3):
        _nuevo()
    assert cliente.post("/bandeja/tomar-siguiente", auth=ROJAS, follow_redirects=False).status_code == 303
    assert cliente.post("/bandeja/tomar-siguiente", auth=ROJAS, follow_redirects=False).status_code == 303
    assert cliente.post("/bandeja/tomar-siguiente", auth=ROJAS).status_code == 409
