from datetime import date

from conftest import td1
from documentos import (analizar_documentos, codigo_nacionalidad, digito_control, digito_verificador_run, leer_mrz,
                        nombres_coinciden, run_valido)

HOY = date(2026, 12, 14)
# Espécimen oficial del Doc 9303 de la OACI (Utopía, persona ficticia «Anna María Eriksson»)
ESPECIMEN_TD3 = ["P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<",
                 "L898902C36UTO7408122F1204159ZE184226B<<<<<10"]


def codigos(hallazgos):
    return {h.codigo for h in hallazgos}


def test_digito_control_especimen_oaci():
    assert digito_control("L898902C3") == "6"
    assert digito_control("740812") == "2"
    assert digito_control("120415") == "9"


def test_pasaporte_td3_especimen():
    m = leer_mrz(ESPECIMEN_TD3, HOY)
    assert m.formato == "TD3" and m.valida
    assert (m.pais_emisor, m.nacionalidad, m.numero_documento) == ("UTO", "UTO", "L898902C3")
    assert m.fecha_nacimiento == date(1974, 8, 12) and m.apellidos == "ERIKSSON" and m.nombres == "ANNA MARIA"


def test_mrz_alterada_falla_control():
    alterada = [ESPECIMEN_TD3[0], ESPECIMEN_TD3[1].replace("740812", "750812")]
    assert not leer_mrz(alterada, HOY).valida


def test_run():
    assert run_valido("11.111.111-1") and run_valido("12345678-5") and run_valido("5126663-3")
    assert not run_valido("12.345.678-9")
    assert digito_verificador_run(12345678) == "5"


def test_nacionalidad_texto_a_codigo():
    assert codigo_nacionalidad("VENEZOLANA") == "VEN"
    assert codigo_nacionalidad("Peruano") == "PER"
    assert codigo_nacionalidad("CHILENA") == "CHL"
    assert codigo_nacionalidad("HAITIANA") == "HTI"
    assert codigo_nacionalidad("xyz") is None


def test_nombres_tolerantes():
    assert nombres_coinciden("MUÑOZ GONZÁLEZ, JOSÉ ANTONIO", "MUNOZ GONZALEZ JOSE ANTO")   # tildes y truncamiento
    assert not nombres_coinciden("PEREZ GOMEZ ANA", "ROJAS QUISPE MARIA")


def test_cedula_chilena_de_persona_extranjera():
    """Observación del profesor: una cédula chilena puede tener nacionalidad extranjera (en el reverso)."""
    run = f"25123456{digito_verificador_run(25123456)}"
    doc = {"tipo": "cedula_extranjera", "cara": "reverso", "mrz": td1(opcional1=run)}
    hallazgos, titular = analizar_documentos([doc], HOY)
    assert "CEDULA_CHILENA_TITULAR_EXTRANJERO" in codigos(hallazgos)
    assert titular["nacionalidad"] == "VEN" and titular["pais_emisor"] == "CHL"
    assert titular["run"] == f"25123456-{digito_verificador_run(25123456)}"
    assert "MRZ_CONTROL_FALLIDO" not in codigos(hallazgos)


def test_nacionalidad_impresa_distinta_a_mrz():
    docs = [{"tipo": "cedula_chilena", "cara": "anverso", "nacionalidad_texto": "CHILENA"},
            {"tipo": "cedula_chilena", "cara": "reverso", "nacionalidad_texto": "CHILENA", "mrz": td1()}]
    hallazgos, _ = analizar_documentos(docs, HOY)
    assert "NACIONALIDAD_NO_COINCIDE" in codigos(hallazgos)


def test_cedula_sin_reverso_pide_mrz():
    hallazgos, _ = analizar_documentos([{"tipo": "cedula_chilena", "cara": "anverso", "nacionalidad_texto": "CHILENA"}], HOY)
    assert "FALTA_REVERSO_O_MRZ" in codigos(hallazgos)


def test_mrz_mal_leida():
    mrz = td1()
    mrz[1] = mrz[1][:3] + ("6" if mrz[1][3] != "6" else "7") + mrz[1][4:]   # un dígito mal transcrito
    hallazgos, _ = analizar_documentos([{"tipo": "cedula_extranjera", "mrz": mrz}], HOY)
    assert "MRZ_CONTROL_FALLIDO" in codigos(hallazgos)
    assert any(h.requiere_revision for h in hallazgos)


def test_menor_de_edad_es_alta_y_confidencial():
    hallazgos, titular = analizar_documentos([{"tipo": "pasaporte", "mrz": td1(nacimiento="120301")}], HOY)
    menor = [h for h in hallazgos if h.codigo == "MENOR_DE_EDAD"][0]
    assert titular["edad"] == 14 and menor.prioridad_minima == "Alta" and menor.confidencial


def test_documento_vencido_y_por_vencer():
    h1, _ = analizar_documentos([{"tipo": "pasaporte", "mrz": td1(vencimiento="251201")}], HOY)
    h2, _ = analizar_documentos([{"tipo": "pasaporte", "mrz": td1(vencimiento="261230")}], HOY)
    assert "DOCUMENTO_VENCIDO" in codigos(h1) and "DOCUMENTO_POR_VENCER" in codigos(h2)


def test_apatrida_confidencial():
    hallazgos, _ = analizar_documentos([{"tipo": "documento de viaje", "mrz": td1(nacionalidad="XXA")}], HOY)
    h = [x for x in hallazgos if x.codigo == "PERSONA_PROTEGIDA"][0]
    assert h.confidencial and h.prioridad_minima == "Alta"


def test_solicitante_distinto_del_titular_solo_informa():
    hallazgos, _ = analizar_documentos([{"tipo": "pasaporte", "mrz": td1()}], HOY, nombre_solicitante="Juan Soto")
    h = [x for x in hallazgos if x.codigo == "SOLICITANTE_NO_ES_TITULAR"][0]
    assert h.severidad == "info" and not h.requiere_revision
