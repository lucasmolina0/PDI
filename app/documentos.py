"""Validaciones deterministas de documentos de identidad (no dependen de la IA).

La IA transcribe lo que ve; este módulo comprueba con reglas fijas si lo transcrito es coherente:
  - Zona de lectura mecánica (MRZ) según OACI/ICAO Doc 9303: cédulas TD1 (3 líneas de 30)
    y pasaportes TD3 (2 líneas de 44), con verificación de dígitos de control.
  - RUN chileno con dígito verificador (módulo 11).
  - Coherencia entre lo impreso (zona visual) y la MRZ: nacionalidad, fecha de nacimiento, nombres.
  - Casos que la PDI necesita ver de inmediato: cédula chilena de persona extranjera, menor de edad,
    documento vencido, apátrida o refugiado, falta el reverso del documento, etc.

Si un dígito de control falla, la MRZ se leyó mal o el documento fue alterado: en ambos casos
el trámite queda marcado para revisión humana. Nada de esto decide por sí solo; ordena y avisa.
"""
from __future__ import annotations

import re
import unicodedata
from dataclasses import asdict, dataclass, field
from datetime import date

# --------------------------------------------------------------------------- países (ISO 3166 alfa-3)
# Nacionalidades más frecuentes en trámites migratorios en Chile, más los códigos especiales de la OACI.
NACIONALIDADES = {
    "CHL": "CHILENA", "VEN": "VENEZOLANA", "PER": "PERUANA", "COL": "COLOMBIANA", "BOL": "BOLIVIANA",
    "HTI": "HAITIANA", "ARG": "ARGENTINA", "ECU": "ECUATORIANA", "DOM": "DOMINICANA", "CUB": "CUBANA",
    "BRA": "BRASILEÑA", "PRY": "PARAGUAYA", "URY": "URUGUAYA", "CHN": "CHINA", "MEX": "MEXICANA",
    "ESP": "ESPAÑOLA", "USA": "ESTADOUNIDENSE", "ITA": "ITALIANA", "FRA": "FRANCESA", "D": "ALEMANA",
    "GBR": "BRITÁNICA", "IND": "INDIA", "SEN": "SENEGALESA", "PAN": "PANAMEÑA", "CRI": "COSTARRICENSE",
    "GTM": "GUATEMALTECA", "HND": "HONDUREÑA", "SLV": "SALVADOREÑA", "NIC": "NICARAGÜENSE",
    "RUS": "RUSA", "UKR": "UCRANIANA", "KOR": "COREANA", "JPN": "JAPONESA", "CAN": "CANADIENSE",
    "PRT": "PORTUGUESA", "SYR": "SIRIA", "PSE": "PALESTINA", "LBN": "LIBANESA",
    # Códigos especiales OACI Doc 9303
    "XXA": "APÁTRIDA", "XXB": "REFUGIADA (Convención 1951)", "XXC": "REFUGIADA (otra)", "XXX": "NO ESPECIFICADA",
}
CODIGOS_PROTECCION = {"XXA", "XXB", "XXC"}          # apátridas y refugiados: trato confidencial y prioritario
_NACIONALIDAD_A_CODIGO = {}
for _c, _n in NACIONALIDADES.items():
    _NACIONALIDAD_A_CODIGO[_n.split(" ")[0]] = _c
# variantes habituales en la zona visual
_NACIONALIDAD_A_CODIGO.update({"CHILENO": "CHL", "VENEZOLANO": "VEN", "PERUANO": "PER", "COLOMBIANO": "COL",
                               "BOLIVIANO": "BOL", "HAITIANO": "HTI", "ARGENTINO": "ARG", "ECUATORIANO": "ECU",
                               "DOMINICANO": "DOM", "CUBANO": "CUB", "BRASILERA": "BRA", "BRASILEÑO": "BRA",
                               "PARAGUAYO": "PRY", "URUGUAYO": "URY", "CHINO": "CHN", "MEXICANO": "MEX",
                               "ESPAÑOL": "ESP", "APATRIDA": "XXA"})


def sin_tildes(texto: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFD", texto or "") if unicodedata.category(c) != "Mn")


def codigo_nacionalidad(texto: str | None) -> str | None:
    """'VENEZOLANA', 'Venezolano', 'VEN' → 'VEN'. None si no se reconoce."""
    if not texto:
        return None
    t = sin_tildes(texto).upper().strip()
    if t in NACIONALIDADES:
        return t
    t = re.sub(r"[^A-Z ]", "", t).split(" ")[0] if t else ""
    for nombre, codigo in _NACIONALIDAD_A_CODIGO.items():
        if sin_tildes(nombre) == t:
            return codigo
    return None


# --------------------------------------------------------------------------- RUN chileno
def normalizar_run(run: str | None) -> str | None:
    """'12.345.678-5' → '12345678-5'. None si no tiene forma de RUN."""
    if not run:
        return None
    t = re.sub(r"[^0-9Kk]", "", run).upper()
    if len(t) < 2 or not t[:-1].isdigit():
        return None
    return f"{int(t[:-1])}-{t[-1]}"


def digito_verificador_run(cuerpo: int) -> str:
    suma, factor = 0, 2
    for d in reversed(str(cuerpo)):
        suma += int(d) * factor
        factor = 2 if factor == 7 else factor + 1
    resto = 11 - (suma % 11)
    return {11: "0", 10: "K"}.get(resto, str(resto))


def run_valido(run: str | None) -> bool:
    n = normalizar_run(run)
    if not n:
        return False
    cuerpo, dv = n.split("-")
    return digito_verificador_run(int(cuerpo)) == dv


# --------------------------------------------------------------------------- MRZ (OACI Doc 9303)
_VALORES = {**{str(i): i for i in range(10)}, **{chr(65 + i): 10 + i for i in range(26)}, "<": 0}


def digito_control(campo: str) -> str:
    pesos = (7, 3, 1)
    return str(sum(_VALORES.get(c, 0) * pesos[i % 3] for i, c in enumerate(campo)) % 10)


def _limpiar_linea(linea: str) -> str:
    # Errores típicos al transcribir la MRZ: espacios, «, minúsculas, 'O' por '0' en zonas numéricas se revisa aparte
    return re.sub(r"\s+", "", (linea or "").upper().replace("«", "<").replace("‹", "<"))


def _fecha_mrz(aammdd: str, es_vencimiento: bool, hoy: date) -> date | None:
    if not re.fullmatch(r"\d{6}", aammdd or ""):
        return None
    aa, mm, dd = int(aammdd[:2]), int(aammdd[2:4]), int(aammdd[4:])
    if es_vencimiento:
        anio = 2000 + aa                         # los documentos vigentes vencen en este siglo
    else:
        anio = 2000 + aa if aa <= hoy.year % 100 else 1900 + aa
    try:
        return date(anio, mm, dd)
    except ValueError:
        return None


def _nombres_mrz(campo: str) -> tuple[str, str]:
    partes = campo.strip("<").split("<<", 1)
    apellidos = partes[0].replace("<", " ").strip()
    nombres = partes[1].replace("<", " ").strip() if len(partes) > 1 else ""
    return apellidos, nombres


@dataclass
class LecturaMRZ:
    formato: str                         # TD1 (cédula) o TD3 (pasaporte)
    tipo: str                            # I, ID, P, ...
    pais_emisor: str
    numero_documento: str
    nacionalidad: str
    fecha_nacimiento: date | None
    sexo: str
    fecha_vencimiento: date | None
    apellidos: str
    nombres: str
    opcional: str
    controles: dict = field(default_factory=dict)   # campo → True/False

    @property
    def valida(self) -> bool:
        return all(self.controles.values())

    def a_dict(self) -> dict:
        d = asdict(self)
        d["fecha_nacimiento"] = self.fecha_nacimiento.isoformat() if self.fecha_nacimiento else None
        d["fecha_vencimiento"] = self.fecha_vencimiento.isoformat() if self.fecha_vencimiento else None
        d["valida"] = self.valida
        return d


def leer_mrz(lineas: list[str] | str | None, hoy: date | None = None) -> LecturaMRZ | None:
    """Interpreta una MRZ TD1 o TD3. Devuelve None si no tiene ese formato."""
    hoy = hoy or date.today()
    if isinstance(lineas, str):
        lineas = lineas.splitlines()
    lineas = [_limpiar_linea(l) for l in (lineas or []) if _limpiar_linea(l)]

    if len(lineas) == 3 and all(len(l) == 30 for l in lineas):        # TD1: cédulas de identidad
        l1, l2, l3 = lineas
        numero, opcional1 = l1[5:14], l1[15:30]
        controles = {
            "numero_documento": digito_control(numero) == l1[14],
            "fecha_nacimiento": digito_control(l2[0:6]) == l2[6],
            "fecha_vencimiento": digito_control(l2[8:14]) == l2[14],
            "compuesto": digito_control(l1[5:30] + l2[0:7] + l2[8:15] + l2[18:29]) == l2[29],
        }
        apellidos, nombres = _nombres_mrz(l3)
        return LecturaMRZ("TD1", l1[0:2].strip("<"), l1[2:5].strip("<"), numero.strip("<"),
                          l2[15:18].strip("<"), _fecha_mrz(l2[0:6], False, hoy), l2[7],
                          _fecha_mrz(l2[8:14], True, hoy), apellidos, nombres,
                          (opcional1 + "|" + l2[18:29]).strip("<|"), controles)

    if len(lineas) == 2 and all(len(l) == 44 for l in lineas):        # TD3: pasaportes
        l1, l2 = lineas
        controles = {
            "numero_documento": digito_control(l2[0:9]) == l2[9],
            "fecha_nacimiento": digito_control(l2[13:19]) == l2[19],
            "fecha_vencimiento": digito_control(l2[21:27]) == l2[27],
            "compuesto": digito_control(l2[0:10] + l2[13:20] + l2[21:43]) == l2[43],
        }
        if l2[28:42].strip("<"):                                       # número personal opcional
            controles["numero_personal"] = digito_control(l2[28:42]) == l2[42] or l2[42] == "<"
        apellidos, nombres = _nombres_mrz(l1[5:44])
        return LecturaMRZ("TD3", l1[0:2].strip("<"), l1[2:5].strip("<"), l2[0:9].strip("<"),
                          l2[10:13].strip("<"), _fecha_mrz(l2[13:19], False, hoy), l2[20],
                          _fecha_mrz(l2[21:27], True, hoy), apellidos, nombres, l2[28:42].strip("<"), controles)
    return None


def run_en_mrz(lectura: LecturaMRZ) -> str | None:
    """Busca un RUN válido en los campos opcionales de la MRZ (la cédula chilena lo incluye ahí)."""
    for m in re.finditer(r"(\d{7,9})<?([0-9K])", lectura.opcional.replace("|", "")):
        candidato = f"{int(m.group(1))}-{m.group(2)}"
        if run_valido(candidato):
            return candidato
    return None


# --------------------------------------------------------------------------- comparación tolerante de nombres
def _tokens(nombre: str) -> set[str]:
    t = sin_tildes(nombre).upper().replace("Ñ", "N")
    return {p for p in re.split(r"[^A-Z]+", t) if len(p) > 1}


def nombres_coinciden(visual: str, mrz: str) -> bool:
    """La MRZ trunca nombres largos y quita tildes/ñ (ej. «MUÑOZ» → «MUNOZ»). Se exige que todo token
    de la MRZ calce con un token impreso (completo o como prefijo, por el truncamiento)."""
    a, b = _tokens(visual), _tokens(mrz)
    if not a or not b:
        return True                      # no hay con qué comparar: no se acusa inconsistencia
    return all(any(v == m or v.startswith(m) for v in a) for m in b)


# --------------------------------------------------------------------------- hallazgos
SEVERIDADES = ("critica", "alta", "media", "info")


@dataclass
class Hallazgo:
    codigo: str
    severidad: str                       # critica | alta | media | info
    mensaje: str
    prioridad_minima: str | None = None  # Alta | Media | None
    requiere_revision: bool = False
    confidencial: bool = False

    def a_dict(self) -> dict:
        return asdict(self)


def edad(nacimiento: date, hoy: date) -> int:
    return hoy.year - nacimiento.year - ((hoy.month, hoy.day) < (nacimiento.month, nacimiento.day))


def _fecha_iso(texto: str | None) -> date | None:
    try:
        return date.fromisoformat((texto or "")[:10])
    except ValueError:
        return None


def analizar_documentos(documentos: list[dict], hoy: date | None = None,
                        nombre_solicitante: str = "") -> tuple[list[Hallazgo], dict]:
    """Revisa los documentos que transcribió la IA. Devuelve (hallazgos, datos consolidados del titular).

    Cada documento es un dict con lo que la IA leyó: tipo, cara, pais_emisor_texto, nacionalidad_texto,
    numero_documento, run, apellidos, nombres, fecha_nacimiento (AAAA-MM-DD), fecha_vencimiento, mrz (lista).
    """
    hoy = hoy or date.today()
    hallazgos: list[Hallazgo] = []
    titular: dict = {}
    hay_identidad = False
    hay_mrz = False

    for i, doc in enumerate(documentos or []):
        tipo = (doc.get("tipo") or "").lower()
        es_identidad = any(k in tipo for k in ("cedula", "cédula", "pasaporte", "identidad", "dni"))
        hay_identidad |= es_identidad
        etiqueta = f"documento {i + 1} ({doc.get('cara') or tipo or 'sin tipo'})"

        nac_visual = codigo_nacionalidad(doc.get("nacionalidad_texto"))
        nacimiento_visual = _fecha_iso(doc.get("fecha_nacimiento"))
        vencimiento_visual = _fecha_iso(doc.get("fecha_vencimiento"))
        run_visual = normalizar_run(doc.get("run"))

        # --- RUN impreso
        if doc.get("run") and not run_valido(doc.get("run")):
            hallazgos.append(Hallazgo("RUN_INVALIDO", "alta",
                                      f"El RUN leído en {etiqueta} ({doc.get('run')}) no pasa el dígito verificador: "
                                      "puede ser un error de lectura o un documento adulterado.",
                                      requiere_revision=True))

        # --- MRZ
        lectura = leer_mrz(doc.get("mrz"), hoy) if doc.get("mrz") else None
        if doc.get("mrz") and lectura is None:
            hallazgos.append(Hallazgo("MRZ_FORMATO", "media",
                                      f"La zona de lectura mecánica de {etiqueta} no tiene un formato OACI reconocible "
                                      "(se esperaban 3×30 o 2×44 caracteres). Revisar la imagen.",
                                      requiere_revision=True))
        if lectura:
            hay_mrz = True
            if not lectura.valida:
                malos = ", ".join(k for k, v in lectura.controles.items() if not v)
                hallazgos.append(Hallazgo("MRZ_CONTROL_FALLIDO", "alta",
                                          f"Dígitos de control de la MRZ que no cuadran en {etiqueta}: {malos}. "
                                          "La lectura no es confiable o el documento pudo ser alterado.",
                                          requiere_revision=True))
            else:
                titular.update({k: v for k, v in lectura.a_dict().items()
                                if k in ("pais_emisor", "nacionalidad", "numero_documento", "fecha_nacimiento",
                                         "fecha_vencimiento", "apellidos", "nombres", "formato") and v})
                rm = run_en_mrz(lectura)
                if rm:
                    titular["run"] = rm
                    if run_visual and run_visual != rm:
                        hallazgos.append(Hallazgo("RUN_NO_COINCIDE", "alta",
                                                  f"El RUN impreso ({run_visual}) no coincide con el de la MRZ ({rm}).",
                                                  requiere_revision=True))

            # Cédula chilena de una persona extranjera: es válida, pero hay que verlo (observación del profesor)
            if lectura.pais_emisor == "CHL" and lectura.nacionalidad and lectura.nacionalidad != "CHL":
                hallazgos.append(Hallazgo("CEDULA_CHILENA_TITULAR_EXTRANJERO", "info",
                                          f"Cédula emitida por Chile a una persona de nacionalidad "
                                          f"{NACIONALIDADES.get(lectura.nacionalidad, lectura.nacionalidad)}. "
                                          "Su vigencia depende del permiso de residencia: verificar la situación migratoria."))
            if nac_visual and lectura.nacionalidad and nac_visual != lectura.nacionalidad:
                hallazgos.append(Hallazgo("NACIONALIDAD_NO_COINCIDE", "alta",
                                          f"La nacionalidad impresa ({doc.get('nacionalidad_texto')}) no coincide con la de la "
                                          f"MRZ ({lectura.nacionalidad}).", requiere_revision=True))
            if nacimiento_visual and lectura.fecha_nacimiento and nacimiento_visual != lectura.fecha_nacimiento:
                hallazgos.append(Hallazgo("FECHA_NACIMIENTO_NO_COINCIDE", "alta",
                                          "La fecha de nacimiento impresa no coincide con la de la MRZ.",
                                          requiere_revision=True))
            visual = f"{doc.get('apellidos') or ''} {doc.get('nombres') or ''}"
            if visual.strip() and not nombres_coinciden(visual, f"{lectura.apellidos} {lectura.nombres}"):
                hallazgos.append(Hallazgo("NOMBRE_NO_COINCIDE", "media",
                                          "Los nombres impresos no calzan con los de la MRZ (se toleran tildes y truncamiento).",
                                          requiere_revision=True))
            if lectura.nacionalidad in CODIGOS_PROTECCION:
                hallazgos.append(Hallazgo("PERSONA_PROTEGIDA", "alta",
                                          f"Documento de persona {NACIONALIDADES[lectura.nacionalidad].lower()}. "
                                          "Tratar con confidencialidad: no compartir datos con el país de origen.",
                                          prioridad_minima="Alta", requiere_revision=True, confidencial=True))

        # Si no hubo MRZ válida, se usan los datos impresos
        if nac_visual:
            titular.setdefault("nacionalidad", nac_visual)
        if nacimiento_visual:
            titular.setdefault("fecha_nacimiento", nacimiento_visual.isoformat())
        if vencimiento_visual:
            titular.setdefault("fecha_vencimiento", vencimiento_visual.isoformat())
        if run_visual and run_valido(run_visual):
            titular.setdefault("run", run_visual)
        for k in ("apellidos", "nombres"):
            if doc.get(k):
                titular.setdefault(k, doc[k])

        # Cédula chilena con nacionalidad extranjera leída solo en la zona visual
        emisor_visual = sin_tildes(doc.get("pais_emisor_texto") or "").upper()
        if not lectura and "CHILE" in emisor_visual and nac_visual and nac_visual != "CHL":
            hallazgos.append(Hallazgo("CEDULA_CHILENA_TITULAR_EXTRANJERO", "info",
                                      f"Cédula chilena de persona de nacionalidad {NACIONALIDADES.get(nac_visual, nac_visual)} "
                                      "(leída en la zona visual; sin MRZ para confirmarlo)."))

    # --- conclusiones sobre el titular
    if hay_identidad and not hay_mrz:
        hallazgos.append(Hallazgo("FALTA_REVERSO_O_MRZ", "media",
                                  "Se adjuntó un documento de identidad sin zona de lectura mecánica legible. "
                                  "Pedir el reverso de la cédula (o la página de datos del pasaporte) para confirmar "
                                  "nacionalidad, número y vigencia.", requiere_revision=True))

    nac = _fecha_iso(titular.get("fecha_nacimiento"))
    if nac:
        e = edad(nac, hoy)
        titular["edad"] = e
        if 0 <= e < 18:
            hallazgos.append(Hallazgo("MENOR_DE_EDAD", "critica",
                                      f"El titular del documento tiene {e} años. Aplica el interés superior del niño, "
                                      "niña o adolescente: verificar si viaja o está acompañado por un adulto responsable.",
                                      prioridad_minima="Alta", requiere_revision=True, confidencial=True))
        elif e > 110:
            hallazgos.append(Hallazgo("FECHA_NACIMIENTO_IMPROBABLE", "media",
                                      f"Edad calculada de {e} años: probable error de lectura.", requiere_revision=True))

    venc = _fecha_iso(titular.get("fecha_vencimiento"))
    if venc:
        dias = (venc - hoy).days
        if dias < 0:
            hallazgos.append(Hallazgo("DOCUMENTO_VENCIDO", "media",
                                      f"El documento venció el {venc.isoformat()} (hace {-dias} días).",
                                      prioridad_minima="Media"))
        elif dias <= 30:
            hallazgos.append(Hallazgo("DOCUMENTO_POR_VENCER", "media",
                                      f"El documento vence el {venc.isoformat()} (en {dias} días).",
                                      prioridad_minima="Media"))

    # Quien escribe no siempre es el titular (abogado, familiar, ONG): se informa, no se acusa.
    titular_nombre = f"{titular.get('nombres', '')} {titular.get('apellidos', '')}"
    if nombre_solicitante.strip() and titular_nombre.strip() and not (
            _tokens(nombre_solicitante) & _tokens(titular_nombre)):
        hallazgos.append(Hallazgo("SOLICITANTE_NO_ES_TITULAR", "info",
                                  "El nombre de quien envía el trámite no coincide con el del documento: "
                                  "puede ser un representante, familiar u organización. Verificar la representación."))

    return _sin_duplicados(hallazgos), titular


def _sin_duplicados(hallazgos: list[Hallazgo]) -> list[Hallazgo]:
    vistos, salida = set(), []
    for h in hallazgos:
        if (h.codigo, h.mensaje) not in vistos:
            vistos.add((h.codigo, h.mensaje))
            salida.append(h)
    return salida
