"""Configuración común: corre la app en modo local (SQLite temporal, sin nube, IA simulada)."""
import os
import sys
import tempfile

RAIZ = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(RAIZ, "app"))

_tmp = tempfile.mkdtemp(prefix="pdi-pruebas-")
os.environ.setdefault("DATABASE_URL", f"sqlite:///{_tmp}/pruebas.db")
os.environ.setdefault("TEMPLATES_DIR", os.path.join(RAIZ, "app", "templates"))
os.environ.setdefault("BANDEJA_CLAVE", "clave-de-prueba")
os.chdir(_tmp)                      # los adjuntos locales quedan en la carpeta temporal

from documentos import digito_control  # noqa: E402


def td1(emisor="CHL", numero="A12345678", opcional1="", nacimiento="900515", sexo="F", vencimiento="300101",
        nacionalidad="VEN", opcional2="", apellidos="PEREZ<GOMEZ", nombres="ANA<MARIA"):
    """Arma una MRZ TD1 ficticia con dígitos de control correctos."""
    n = numero.ljust(9, "<")[:9]
    l1 = ("ID" + emisor + n + digito_control(n) + opcional1.ljust(15, "<"))[:30]
    l2 = nacimiento + digito_control(nacimiento) + sexo + vencimiento + digito_control(vencimiento) + nacionalidad
    l2 = (l2 + opcional2.ljust(11, "<"))[:29]
    l2 += digito_control(l1[5:30] + l2[0:7] + l2[8:15] + l2[18:29])
    l3 = (apellidos + "<<" + nombres).ljust(30, "<")[:30]
    return [l1, l2, l3]
