# =============================================================================
# Endurecimiento de PRODUCCIÓN (solo con var.entorno = "prod"; en "poc" no crea nada)
#  1. Cloud Armor + balanceador HTTPS delante del portal (firewall de aplicaciones,
#     límite de envíos por IP, defensa adaptativa ante DDoS). Cloud Run deja de ser
#     alcanzable directo desde internet.
#  2. Cloud KMS con llaves propias (CMEK) para Cloud SQL, Cloud Storage y Secret Manager.
#  3. Cloud SQL solo con IP privada (VPC + Private Service Access); Cloud Run llega
#     por Direct VPC egress y TLS verificado contra la CA de la instancia.
# El estado remoto de Terraform se configura con scripts/estado_remoto.sh (un bloque
# backend no puede depender de una variable).
# =============================================================================

variable "dominio" {
  description = "Dominio del portal en PROD (ej. tramites.ejemplo.cl). Se crea un certificado administrado; hay que apuntar un registro A a la IP del balanceador"
  type        = string
  default     = ""
}

variable "waf_solo_registrar" {
  description = "true = las reglas del firewall solo registran (modo preview) para afinar falsos positivos; false = bloquean. Primer despliegue en true, luego false"
  type        = bool
  default     = true
}

locals {
  n_prod = local.prod ? 1 : 0
}

# ----------------------------------------------------------------- KMS (llaves propias)
resource "google_kms_key_ring" "pdi" {
  count      = local.n_prod
  name       = "pdi-llaves"
  location   = var.region # las llaves también quedan en Santiago
  depends_on = [google_project_service.apis]
}

resource "google_kms_crypto_key" "datos" {
  count           = local.n_prod
  name            = "pdi-datos"
  key_ring        = google_kms_key_ring.pdi[0].id
  rotation_period = "7776000s" # rotación automática cada 90 días
  lifecycle {
    prevent_destroy = true # borrar la llave dejaría ilegibles la BD y los adjuntos
  }
}

# Agentes de servicio que cifran con la llave (Cloud SQL y Secret Manager se crean con google-beta)
resource "google_project_service_identity" "sql" {
  count    = local.n_prod
  provider = google-beta
  service  = "sqladmin.googleapis.com"
}

resource "google_project_service_identity" "secretos" {
  count    = local.n_prod
  provider = google-beta
  service  = "secretmanager.googleapis.com"
}

data "google_storage_project_service_account" "gcs" {}

resource "google_kms_crypto_key_iam_member" "cifran" {
  for_each      = toset(local.prod ? ["sql", "secretos", "storage"] : [])
  crypto_key_id = google_kms_crypto_key.datos[0].id
  role          = "roles/cloudkms.cryptoKeyEncrypterDecrypter"
  member = {
    sql      = "serviceAccount:${google_project_service_identity.sql[0].email}"
    secretos = "serviceAccount:${google_project_service_identity.secretos[0].email}"
    storage  = "serviceAccount:${data.google_storage_project_service_account.gcs.email_address}"
  }[each.key]
}

# ----------------------------------------------------------------- red privada
resource "google_compute_network" "pdi" {
  count                   = local.n_prod
  name                    = "pdi-red"
  auto_create_subnetworks = false
  depends_on              = [google_project_service.apis]
}

# Subred desde la que Cloud Run sale hacia la VPC (Direct VPC egress)
resource "google_compute_subnetwork" "run" {
  count                    = local.n_prod
  name                     = "pdi-cloudrun"
  network                  = google_compute_network.pdi[0].id
  region                   = var.region
  ip_cidr_range            = "10.10.0.0/24"
  private_ip_google_access = true
}

# Rango reservado para los servicios administrados de Google (Cloud SQL)
resource "google_compute_global_address" "servicios" {
  count         = local.n_prod
  name          = "pdi-servicios-google"
  purpose       = "VPC_PEERING"
  address_type  = "INTERNAL"
  prefix_length = 20
  network       = google_compute_network.pdi[0].id
}

resource "google_service_networking_connection" "sql" {
  count                   = local.n_prod
  network                 = google_compute_network.pdi[0].id
  service                 = "servicenetworking.googleapis.com"
  reserved_peering_ranges = [google_compute_global_address.servicios[0].name]
  deletion_policy         = "ABANDON"
}

# ----------------------------------------------------------------- Cloud Armor
resource "google_compute_security_policy" "portal" {
  count       = local.n_prod
  name        = "pdi-portal-waf"
  description = "Firewall de aplicaciones del portal de trámites"
  type        = "CLOUD_ARMOR"

  adaptive_protection_config {
    layer_7_ddos_defense_config { enable = true }
  }

  # Reglas preconfiguradas OWASP (inyección SQL, XSS, inclusión de archivos, ejecución remota, escáneres).
  # El formulario con adjuntos (POST /tramites) queda fuera: los bytes de una foto generan falsos
  # positivos, y esa ruta ya valida el tipo real del archivo y usa consultas parametrizadas.
  dynamic "rule" {
    for_each = {
      1000 = "sqli-v33-stable"
      1001 = "xss-v33-stable"
      1002 = "lfi-v33-stable"
      1003 = "rce-v33-stable"
      1004 = "scannerdetection-v33-stable"
      1005 = "protocolattack-v33-stable"
    }
    content {
      action      = "deny(403)"
      priority    = rule.key
      preview     = var.waf_solo_registrar
      description = "OWASP ${rule.value}"
      match {
        expr {
          expression = "evaluatePreconfiguredWaf('${rule.value}', {'sensitivity': 1}) && !(request.path == '/tramites' && request.method == 'POST')"
        }
      }
    }
  }

  # Envío de trámites: máx. 10 por minuto por IP; quien insiste queda fuera 10 minutos.
  rule {
    action      = "rate_based_ban"
    priority    = 2000
    description = "Límite de envíos del formulario"
    match {
      expr { expression = "request.path == '/tramites' && request.method == 'POST'" }
    }
    rate_limit_options {
      conform_action   = "allow"
      exceed_action    = "deny(429)"
      enforce_on_key   = "IP"
      ban_duration_sec = 600
      rate_limit_threshold {
        count        = 10
        interval_sec = 60
      }
    }
  }

  # Límite general: 300 solicitudes por minuto por IP.
  rule {
    action      = "throttle"
    priority    = 3000
    description = "Límite general por IP"
    match {
      versioned_expr = "SRC_IPS_V1"
      config { src_ip_ranges = ["*"] }
    }
    rate_limit_options {
      conform_action = "allow"
      exceed_action  = "deny(429)"
      enforce_on_key = "IP"
      rate_limit_threshold {
        count        = 300
        interval_sec = 60
      }
    }
  }

  rule {
    action      = "allow"
    priority    = 2147483647
    description = "Resto permitido"
    match {
      versioned_expr = "SRC_IPS_V1"
      config { src_ip_ranges = ["*"] }
    }
  }
}

# ----------------------------------------------------------------- balanceador HTTPS
resource "google_compute_region_network_endpoint_group" "portal" {
  count                 = local.n_prod
  name                  = "pdi-portal-neg"
  region                = var.region
  network_endpoint_type = "SERVERLESS"
  cloud_run {
    service = google_cloud_run_v2_service.app.name
  }
}

resource "google_compute_backend_service" "portal" {
  count                 = local.n_prod
  name                  = "pdi-portal-backend"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  security_policy       = google_compute_security_policy.portal[0].id
  backend {
    group = google_compute_region_network_endpoint_group.portal[0].id
  }
  log_config {
    enable      = true
    sample_rate = 1
  }
}

resource "google_compute_url_map" "portal" {
  count           = local.n_prod
  name            = "pdi-portal"
  default_service = google_compute_backend_service.portal[0].id
}

resource "google_compute_managed_ssl_certificate" "portal" {
  count = local.n_prod
  name  = "pdi-portal-cert"
  managed {
    domains = [var.dominio]
  }
  lifecycle {
    precondition {
      condition     = var.dominio != ""
      error_message = "En PROD defina var.dominio: el certificado HTTPS necesita un dominio propio."
    }
  }
}

resource "google_compute_target_https_proxy" "portal" {
  count            = local.n_prod
  name             = "pdi-portal-https"
  url_map          = google_compute_url_map.portal[0].id
  ssl_certificates = [google_compute_managed_ssl_certificate.portal[0].id]
}

resource "google_compute_global_address" "portal" {
  count = local.n_prod
  name  = "pdi-portal-ip"
}

resource "google_compute_global_forwarding_rule" "https" {
  count                 = local.n_prod
  name                  = "pdi-portal-443"
  ip_address            = google_compute_global_address.portal[0].id
  port_range            = "443"
  target                = google_compute_target_https_proxy.portal[0].id
  load_balancing_scheme = "EXTERNAL_MANAGED"
}

# HTTP -> HTTPS
resource "google_compute_url_map" "redireccion" {
  count = local.n_prod
  name  = "pdi-portal-redireccion"
  default_url_redirect {
    https_redirect         = true
    strip_query            = false
    redirect_response_code = "MOVED_PERMANENTLY_DEFAULT"
  }
}

resource "google_compute_target_http_proxy" "redireccion" {
  count   = local.n_prod
  name    = "pdi-portal-http"
  url_map = google_compute_url_map.redireccion[0].id
}

resource "google_compute_global_forwarding_rule" "http" {
  count                 = local.n_prod
  name                  = "pdi-portal-80"
  ip_address            = google_compute_global_address.portal[0].id
  port_range            = "80"
  target                = google_compute_target_http_proxy.redireccion[0].id
  load_balancing_scheme = "EXTERNAL_MANAGED"
}

output "ip_balanceador" {
  description = "PROD: cree un registro DNS tipo A de var.dominio hacia esta IP (el certificado se emite al resolver)"
  value       = local.prod ? google_compute_global_address.portal[0].address : "solo en prod"
}
