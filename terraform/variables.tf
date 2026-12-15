variable "project_id" {
  description = "ID del proyecto de GCP (ej.: pdi-lab3-515621)"
  type        = string
}

variable "region" {
  description = "Región de GCP. Santiago, igual que en el Lab 2."
  type        = string
  default     = "southamerica-west1"
}

variable "azure_openai_endpoint" {
  description = "Endpoint del recurso de Microsoft Foundry / Azure OpenAI (ej.: https://mi-recurso.openai.azure.com/)"
  type        = string
  default     = ""
}

variable "azure_openai_deployment" {
  description = "Nombre del deployment del modelo en Foundry (ej.: gpt-4o-mini)"
  type        = string
  default     = ""
}

variable "azure_openai_api_version" {
  description = "Versión de la API de Azure OpenAI"
  type        = string
  default     = "2024-10-21"
}

variable "azure_openai_key" {
  description = "Clave del recurso de Foundry. Se guarda en Secret Manager. Vacía = clasificación simulada."
  type        = string
  default     = ""
  sensitive   = true
}

variable "vertex_model" {
  description = "Modelo Gemini en Vertex AI (se cobra a los créditos del proyecto). Vacío = no usar Vertex"
  type        = string
  default     = "gemini-3.8-flash"
}

variable "vertex_location" {
  description = "Ubicación del endpoint de Vertex AI"
  type        = string
  default     = "global"
}

variable "entorno" {
  description = "poc (barato, desechable) o prod (alta disponibilidad, protección contra borrado, auditoría de datos)"
  type        = string
  default     = "poc"
  validation {
    condition     = contains(["poc", "prod"], var.entorno)
    error_message = "entorno debe ser \"poc\" o \"prod\"."
  }
}

variable "db_tier_prod" {
  description = "Tamaño de Cloud SQL en PROD (2 vCPU / 7,5 GB por defecto; ajustar tras pruebas de carga)"
  type        = string
  default     = "db-custom-2-7680"
}

variable "auth_modo" {
  description = "Acceso a la bandeja: basic (usuario y clave compartidos, solo PoC) o iap (cuentas institucionales individuales)"
  type        = string
  default     = "basic"
  validation {
    condition     = contains(["basic", "iap"], var.auth_modo)
    error_message = "auth_modo debe ser \"basic\" o \"iap\"."
  }
}

variable "iap_audience" {
  description = "Audiencia del JWT de Identity-Aware Proxy (solo con auth_modo = iap)"
  type        = string
  default     = ""
}

variable "feriados" {
  description = "Feriados (AAAA-MM-DD) para contar días hábiles. Cargar el calendario oficial vigente."
  type        = list(string)
  default     = []
}

variable "billing_account" {
  description = "ID de la cuenta de facturación para crear la alerta de presupuesto (vacío = no se crea)"
  type        = string
  default     = ""
}

variable "presupuesto_mensual_usd" {
  description = "Monto mensual que dispara avisos al 50 %, 90 % y 100 %"
  type        = number
  default     = 50
}
