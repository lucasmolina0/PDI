"""Motor de reglas: decide la prioridad final, la competencia y si el caso requiere revisión humana.

Principio: la IA propone, las reglas ponen un piso y la persona decide.
  - Las reglas solo pueden SUBIR la prioridad que propone la IA, nunca bajarla.
  - Si hay señales de manipulación del texto (prompt injection), se ignora la prioridad de la IA
    y queda la de las reglas, con revisión humana obligatoria.
  - Los plazos legales se calculan con código y fechas, no los «estima» la IA.
Los plazos de la tabla son referenciales y deben ser validados por la asesoría jurídica de la PDI.
"""
from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from datetime import date, timedelta

from documentos import Hallazgo, sin_tildes

ORDEN = {"Alta": 0, "Media": 1, "Baja": 2}

# Plazos referenciales por tipo de medida (validar con Jurídica antes de producción).
# Se usan solo si el documento no indica su propio plazo.
PLAZOS = {
    "expulsion": (10, "corridos", "Reclamación judicial: art. 141 Ley 21.325 (10 días corridos desde la notificación)"),
    "abandono": (None, None, "Orden de abandono: usar el plazo indicado en la resolución"),
}

# Competencia: desde la Ley 21.325 los permisos de residencia los otorga el SERMIG, no la PDI.
CATEGORIAS_SERMIG = ("residencia", "renovacion", "visa", "permiso de residencia", "nacionalidad",
                     "carta de nacionalizacion", "estampado", "refugio")
CATEGORIAS_PDI = ("expulsion", "abandono", "control migratorio", "certificado de viajes", "movimientos migratorios",
                  "ingreso clandestino", "autodenuncia", "salvoconducto", "tarjeta de turismo", "alerta",
                  "orden de detencion", "arraigo", "trata", "trafico de migrantes")

# Frases que intentan dar órdenes al modelo en vez de describir un trámite.
_MANIPULACION = re.compile(
    r"(ignora|olvida|omite|ignore|disregard|forget)\b.{0,40}\b(instruc|indicac|reglas|prompt|anterior|previous|above)"
    r"|system\s*prompt|eres un|you are now|act[uú]a como|responde (solo|únicamente) con"
    r"|asigna(r|le)?\s+(la\s+)?prioridad|\"prioridad\"\s*:|prioridad\s*[:=]\s*alta",
    re.I | re.S)

# Señales en el texto del ciudadano que exigen atención humana rápida (además de lo que diga la IA).
_SENALES_ALTA = {
    "MENCION_MENOR": r"\b(mis? hij[oa]s?|menor(es)? de edad|ni[nñ][oa]s?|adolescentes?|beb[eé]s?|guaguas?)\b",
    "RIESGO_HUMANITARIO": r"\b(amenaza|violencia|golpe|abuso|me quitaron (el|mi) pasaporte|retienen? (mi|los) documento"
                          r"|no me dejan salir|trata de personas|explotaci[oó]n|secuestr|refugio|persecuci[oó]n|asilo)\b",
    "EXPULSION": r"\b(expuls\w*|orden de abandono|abandonar el pa[ií]s)\b",
}


@dataclass
class Decision:
    prioridad: str
    prioridad_ia: str | None
    competencia: str
    requiere_revision: bool
    confidencial: bool
    vencimiento_plazo: date | None
    motivos: list[str] = field(default_factory=list)
    hallazgos: list[Hallazgo] = field(default_factory=list)


def _max_prioridad(a: str | None, b: str | None) -> str:
    candidatos = [p for p in (a, b) if p in ORDEN]
    return min(candidatos, key=ORDEN.get) if candidatos else "Media"


def feriados() -> set[date]:
    """Feriados desde la variable FERIADOS (AAAA-MM-DD separados por coma). En producción, cargar el
    calendario oficial; sin él, los días hábiles solo descuentan fines de semana."""
    salida = set()
    for t in os.getenv("FERIADOS", "").split(","):
        try:
            salida.add(date.fromisoformat(t.strip()))
        except ValueError:
            pass
    return salida


def sumar_dias(desde: date, dias: int, tipo: str, dias_feriados: set[date] | None = None) -> date:
    if tipo != "habiles":
        return desde + timedelta(days=dias)
    dias_feriados = dias_feriados or set()
    d, n = desde, 0
    while n < dias:
        d += timedelta(days=1)
        if d.weekday() < 5 and d not in dias_feriados:
            n += 1
    return d


def _fecha(t) -> date | None:
    try:
        return date.fromisoformat(str(t)[:10]) if t else None
    except ValueError:
        return None


def competencia(categoria: str, competencia_ia: str | None, texto: str) -> str:
    c = sin_tildes(f"{categoria} {texto}").lower()
    es_pdi = any(k in c for k in CATEGORIAS_PDI)
    es_sermig = any(k in c for k in CATEGORIAS_SERMIG)
    if es_pdi:                       # si hay una medida de expulsión, la PDI interviene aunque también haya residencia
        return "PDI"
    if es_sermig:
        return "SERMIG"
    return competencia_ia if competencia_ia in ("PDI", "SERMIG", "OTRO") else "INCIERTO"


def decidir(ia: dict, hallazgos: list[Hallazgo], asunto: str, mensaje: str,
            hoy: date | None = None, motor: str = "") -> Decision:
    hoy = hoy or date.today()
    texto = f"{asunto}\n{mensaje}"
    texto_norm = sin_tildes(texto).lower()
    motivos: list[str] = []
    extra: list[Hallazgo] = []
    piso: str | None = None
    revision = any(h.requiere_revision for h in hallazgos)
    confidencial = any(h.confidencial for h in hallazgos)

    for h in hallazgos:
        if h.prioridad_minima:
            piso = _max_prioridad(piso, h.prioridad_minima)
            motivos.append(f"{h.codigo} → mínimo {h.prioridad_minima}")

    # --- señales en el texto del ciudadano
    for codigo, patron in _SENALES_ALTA.items():
        if re.search(patron, texto_norm, re.I):
            piso = _max_prioridad(piso, "Alta")
            motivos.append(f"texto menciona {codigo.lower().replace('_', ' ')} → Alta")
            if codigo == "RIESGO_HUMANITARIO":
                confidencial = True
                revision = True
    for clave, codigo in (("menciona_menores", "MENCION_MENOR"), ("riesgo_humanitario", "RIESGO_HUMANITARIO"),
                          ("posible_trata_o_violencia", "POSIBLE_TRATA_O_VIOLENCIA"), ("solicita_refugio", "SOLICITA_REFUGIO")):
        if ia.get(clave) is True:
            piso = _max_prioridad(piso, "Alta")
            motivos.append(f"IA detectó {codigo.lower().replace('_', ' ')} → Alta")
            if codigo in ("POSIBLE_TRATA_O_VIOLENCIA", "SOLICITA_REFUGIO", "RIESGO_HUMANITARIO"):
                confidencial = True
                revision = True

    # --- plazo legal calculado con fechas reales
    vencimiento = None
    tipo_medida = sin_tildes(str(ia.get("tipo_medida") or "")).lower()
    notificacion = _fecha(ia.get("fecha_notificacion"))
    dias, tipo_plazo, fuente = None, None, ""
    if isinstance(ia.get("plazo_dias"), (int, float)) and ia.get("plazo_dias") > 0:
        dias, tipo_plazo, fuente = int(ia["plazo_dias"]), ia.get("tipo_plazo") or "corridos", "plazo indicado en el documento"
    elif tipo_medida in PLAZOS and PLAZOS[tipo_medida][0]:
        dias, tipo_plazo, fuente = PLAZOS[tipo_medida]
    if notificacion and dias:
        # Para priorizar se usa la lectura más estricta: si no se sabe si son hábiles, se cuentan corridos.
        tipo_efectivo = "habiles" if tipo_plazo == "habiles" else "corridos"
        vencimiento = sumar_dias(notificacion, dias, tipo_efectivo, feriados())
        quedan = (vencimiento - hoy).days
        if quedan < 0:
            piso = "Alta"
            extra.append(Hallazgo("PLAZO_VENCIDO", "critica",
                                  f"El plazo ({dias} días {tipo_efectivo}, {fuente}) venció el {vencimiento.isoformat()}.",
                                  prioridad_minima="Alta", requiere_revision=True))
        elif quedan <= 7:
            piso = "Alta"
            extra.append(Hallazgo("PLAZO_POR_VENCER", "critica",
                                  f"Quedan {quedan} días para el vencimiento del plazo ({vencimiento.isoformat()}; "
                                  f"{dias} días {tipo_efectivo}, {fuente}).", prioridad_minima="Alta"))
        else:
            extra.append(Hallazgo("PLAZO_CALCULADO", "info",
                                  f"Plazo vence el {vencimiento.isoformat()} ({dias} días {tipo_efectivo}, {fuente})."))
        if tipo_plazo == "habiles" and not feriados():
            extra.append(Hallazgo("CALENDARIO_FERIADOS_FALTANTE", "info",
                                  "Días hábiles calculados sin calendario de feriados (solo se descuentan fines de semana)."))
    elif tipo_medida in ("expulsion", "abandono") and not notificacion:
        extra.append(Hallazgo("FECHA_NOTIFICACION_DESCONOCIDA", "alta",
                              "Hay una medida de expulsión o abandono pero no se pudo leer la fecha de notificación: "
                              "no se puede calcular el plazo.", prioridad_minima="Alta", requiere_revision=True))
        piso = "Alta"

    # --- intento de manipular al modelo
    prioridad_ia = ia.get("prioridad") if ia.get("prioridad") in ORDEN else None
    if _MANIPULACION.search(texto) or _MANIPULACION.search(str(ia.get("texto_ocr") or "")):
        extra.append(Hallazgo("POSIBLE_MANIPULACION_IA", "alta",
                              "El texto contiene instrucciones dirigidas al sistema (p. ej. «asigna prioridad alta»). "
                              "Se descarta la prioridad propuesta por la IA y se aplica solo la de las reglas.",
                              requiere_revision=True))
        motivos.append("posible manipulación: se ignora la prioridad de la IA")
        prioridad_ia_efectiva = None
        revision = True
    else:
        prioridad_ia_efectiva = prioridad_ia

    # --- calidad de la clasificación automática
    confianza = ia.get("confianza")
    if motor.startswith("simulado"):
        revision = True
        motivos.append("clasificado sin IA (reglas simples): revisión humana")
    elif isinstance(confianza, (int, float)) and confianza < 0.7:
        revision = True
        motivos.append(f"confianza de la IA baja ({confianza:.2f})")

    prioridad = _max_prioridad(prioridad_ia_efectiva or "Baja", piso) if (prioridad_ia_efectiva or piso) else "Media"
    if prioridad_ia_efectiva and piso and ORDEN[piso] < ORDEN[prioridad_ia_efectiva]:
        motivos.append(f"reglas suben la prioridad de {prioridad_ia_efectiva} a {prioridad}")

    hallazgos_todos = hallazgos + extra
    revision = revision or any(h.requiere_revision for h in extra)
    comp = competencia(str(ia.get("categoria") or ""), ia.get("competencia"), texto)
    if comp == "SERMIG" and prioridad != "Alta":
        hallazgos_todos.append(Hallazgo("COMPETENCIA_SERMIG", "info",
                                        "Trámite de residencia/visa: es competencia del Servicio Nacional de Migraciones. "
                                        "Responder con la orientación correspondiente y derivar."))
    return Decision(prioridad, prioridad_ia, comp, revision, confidencial, vencimiento, motivos, hallazgos_todos)
