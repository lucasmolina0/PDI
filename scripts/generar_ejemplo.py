"""Genera documentos FICTICIOS para probar el OCR y las validaciones (ninguno tiene validez legal).

  ejemplos/documento_ejemplo.png   notificación de orden de abandono (prioridad Alta por plazo)
  ejemplos/cedula_reverso.png      reverso de una cédula chilena de persona EXTRANJERA, con MRZ OACI
                                   válida (prueba la observación: «cédula chilena con otra nacionalidad»)
  ejemplos/cedula_mrz_alterada.png la misma, con un dígito cambiado (debe marcar MRZ_CONTROL_FALLIDO)

Uso: python3 scripts/generar_ejemplo.py   (requiere Pillow: pip install pillow)"""
import os
import sys

from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "app"))
from documentos import digito_control, digito_verificador_run  # noqa: E402


def fuente(tam, negrita=False, mono=False):
    nombre = "DejaVuSansMono" if mono else "DejaVuSans" + ("-Bold" if negrita else "")
    try:
        return ImageFont.truetype(f"/usr/share/fonts/truetype/dejavu/{nombre}.ttf", tam)
    except OSError:
        return ImageFont.load_default()


def notificacion():
    W, H = 900, 560
    im = Image.new("L", (W, H), 255)
    d = ImageDraw.Draw(im)
    d.rectangle([10, 10, W - 10, H - 10], outline=0, width=3)
    d.text((40, 35), "DOCUMENTO DE EJEMPLO — SIN VALIDEZ LEGAL", font=fuente(22, True), fill=0)
    d.text((40, 75), "Notificación de resolución migratoria (caso ficticio de prueba)", font=fuente(20), fill=0)
    y = 130
    for k, v in [("Nombre", "María Fernanda Rojas Quispe"), ("Nacionalidad", "Peruana"),
                 ("Documento", "Pasaporte N° ZX0000000 (ficticio)"), ("Materia", "Orden de abandono del país"),
                 ("Plazo para descargos", "5 días hábiles desde la notificación"),
                 ("Fecha de notificación", "20-11-2026"), ("Vencimiento del plazo", "27-11-2026")]:
        d.text((40, y), k + ":", font=fuente(19, True), fill=0)
        d.text((330, y), v, font=fuente(19), fill=0)
        y += 42
    d.text((40, y + 20), "La persona puede presentar antecedentes ante la autoridad migratoria", font=fuente(18), fill=0)
    d.text((40, y + 48), "dentro del plazo indicado. Este archivo se usa solo para probar el OCR.", font=fuente(18), fill=0)
    return im


def mrz_td1(numero, run, nacimiento, sexo, vencimiento, nacionalidad, apellidos, nombres):
    n = numero.ljust(9, "<")[:9]
    l1 = ("IN" + "CHL" + n + digito_control(n) + run.ljust(15, "<"))[:30]
    l2 = nacimiento + digito_control(nacimiento) + sexo + vencimiento + digito_control(vencimiento) + nacionalidad
    l2 = l2.ljust(29, "<")[:29]
    l2 += digito_control(l1[5:30] + l2[0:7] + l2[8:15] + l2[18:29])
    l3 = (apellidos + "<<" + nombres).ljust(30, "<")[:30]
    return [l1, l2, l3]


def cedula_reverso(alterar=False):
    run = f"25999999{digito_verificador_run(25999999)}"
    lineas = mrz_td1("X00000001", run, "910315", "F", "281120", "PER", "ROJAS<QUISPE", "MARIA<FERNANDA")
    if alterar:
        lineas[1] = lineas[1].replace("910315", "910316", 1)           # un dígito cambiado
    W, H = 860, 540
    im = Image.new("L", (W, H), 255)
    d = ImageDraw.Draw(im)
    d.rectangle([8, 8, W - 8, H - 8], outline=0, width=3)
    d.text((30, 25), "ESPÉCIMEN DE PRUEBA — SIN VALIDEZ — NO ES UN DOCUMENTO REAL", font=fuente(20, True), fill=0)
    d.text((30, 60), "Reverso de cédula de identidad para extranjeros (datos ficticios)", font=fuente(18), fill=0)
    for i, (k, v) in enumerate([("Nacionalidad", "PERUANA"), ("Estado emisor", "CHILE"),
                                ("RUN", f"25.999.999-{run[-1]}"), ("Vence", "20 NOV 2028")]):
        d.text((30, 110 + 36 * i), f"{k}: {v}", font=fuente(19), fill=0)
    d.rectangle([20, 300, W - 20, H - 20], outline=0, width=1)
    for i, linea in enumerate(lineas):
        d.text((40, 325 + 62 * i), linea, font=fuente(30, mono=True), fill=0)
    return im, lineas


if __name__ == "__main__":
    os.makedirs("ejemplos", exist_ok=True)
    notificacion().save("ejemplos/documento_ejemplo.png")
    im, lineas = cedula_reverso()
    im.save("ejemplos/cedula_reverso.png")
    cedula_reverso(alterar=True)[0].save("ejemplos/cedula_mrz_alterada.png")
    print("ejemplos/documento_ejemplo.png\nejemplos/cedula_reverso.png\nejemplos/cedula_mrz_alterada.png")
    print("MRZ generada:", *lineas, sep="\n  ")
