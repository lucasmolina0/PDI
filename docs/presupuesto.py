"""Modelo de presupuesto (supuestos explícitos; cambiar y volver a correr)."""
USD_CLP = 1025            # dólar ~ $1.025 (dic-2026)
TRAMITES = 15_000

# --- IA en cascada, precios de lista desde el 1-ene-2027 en endpoint regional (USD por millón de tokens)
#     Flash-Lite lee y clasifica todo; Gemini 4 Argon revisa el 20 % con alertas (análisis del equipo)
tok_in, tok_out = 3_500, 1_500        # prompt + mensaje + anverso + reverso; salida + razonamiento
lite = tok_in * 0.275e-6 + tok_out * 1.65e-6
argon = tok_in * 4.40e-6 + tok_out * 22.0e-6
ia_tramite = lite + 0.20 * argon
ia_mes = ia_tramite * TRAMITES * 1.5  # +50 % por reprocesos, PDF de varias páginas y pruebas
solo_38 = (tok_in * 1.65e-6 + tok_out * 8.25e-6) * TRAMITES * 1.5   # alternativa: todo con Gemini 3.8 Flash

nube = {
  "Cloud SQL PROD alta disponibilidad (cotización Lab 2)": 284.95,
  "Cloud SQL DEV/QA (cotización Lab 2)": 13.17,
  f"IA en cascada Flash-Lite + Argon 20 % ({TRAMITES:,} trámites, +50 % margen)": round(ia_mes, 2),
  "Cloud Vision: segundo lector de MRZ (cotización Lab 2)": 43.50,
  "Cloud Storage con versionado (anverso + reverso)": 6.00,
  "Cloud Run (1 instancia mínima siempre lista)": 30.00,
  "Balanceador + Cloud Armor (WAF: 1 política, 10 reglas)": 40.00,
  "Cloud Logging: auditoría retenida 1 año": 25.00,
  "Cloud KMS (claves propias CMEK)": 5.00,
  "Tráfico de salida (cotización Lab 2)": 18.20,
  "Pub/Sub, Secret Manager, Monitoring": 5.00,
}
sub = sum(nube.values())
soporte = max(100, 0.10 * sub)
nube["Soporte Google Cloud Enhanced (mín. USD 100 o 10 %)"] = soporte
nube_mes = sum(nube.values())

# --- Implementación (6 meses), costo empresa mensual en CLP, referencial
equipo = [("Líder técnico / arquitecto cloud", 1, 5_000_000, 6),
          ("Desarrolladores backend", 2, 3_500_000, 6),
          ("DevSecOps / SRE", 1, 4_500_000, 6),
          ("QA y pruebas de accesibilidad", 1, 2_800_000, 4),
          ("UX/UI (multilenguaje, lectura fácil)", 1, 3_200_000, 3),
          ("Abogado/a de protección de datos (EIPD)", 1, 3_000_000, 3)]
impl_clp = sum(n * s * m for _, n, s, m in equipo)
otros_clp = {"Pentest externo + re-test": 12 * USD_CLP * 1000,
             "Evaluación de sesgo y calidad de la IA (set etiquetado de 2.000 casos)": 6_000_000,
             "Capacitación de detectives y manual de operación": 5_000_000}
impl_total = impl_clp + sum(otros_clp.values())
contingencia = 0.15 * impl_total

# --- Operación anual de personas
ops_clp_mes = 0.5 * 4_500_000 + 0.5 * 3_500_000   # medio DevSecOps + medio desarrollador

# --- Beneficio (capacidad liberada)
min_manual = (3, 4)                  # lectura y derivación manual por correo
min_con_sistema = 1                  # el detective revisa un caso ya leído y ordenado
func_clp = (1_000_000, 1_200_000)    # remuneración usada en el documento maestro (conservadora)
horas_jornada = 176

def fmt(x): return f"{x:,.0f}".replace(",", ".")
print("IA por trámite USD", round(ia_tramite, 5), "| IA mes", round(ia_mes, 2), "| solo 3.8 Flash", round(solo_38, 2))
for k, v in nube.items(): print(f"  {k}: {v:.2f}")
print("NUBE MES USD", round(nube_mes, 2), "| por trámite", round(nube_mes / TRAMITES, 4), "| año", round(nube_mes * 12))
print("IMPLEMENTACIÓN CLP", fmt(impl_clp), "otros", fmt(sum(otros_clp.values())), "total", fmt(impl_total),
      "+15%", fmt(impl_total + contingencia), "USD", fmt((impl_total + contingencia) / USD_CLP))
print("OPERACIÓN personas CLP/año", fmt(ops_clp_mes * 12), "USD", fmt(ops_clp_mes * 12 / USD_CLP))
nube_anual_clp = nube_mes * 12 * USD_CLP
print("NUBE anual CLP", fmt(nube_anual_clp))
for mm in min_manual:
    h_ahorro = TRAMITES * (mm - min_con_sistema) / 60
    fte = h_ahorro / horas_jornada
    for sal in func_clp:
        print(f"  manual {mm} min, sueldo {fmt(sal)}: horas liberadas {h_ahorro:.0f}/mes = {fte:.1f} jornadas, "
              f"valor CLP/año {fmt(fte*sal*12)}")
print("AÑO 1 total CLP", fmt(impl_total + contingencia + nube_anual_clp + ops_clp_mes * 6),
      "(implementación + 12 meses nube + 6 meses operación)")
print("AÑOS 2+ CLP/año", fmt(nube_anual_clp + ops_clp_mes * 12))
