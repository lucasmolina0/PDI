# =============================================================================
# Servicio de control de acceso físico (torniquetes + reconocimiento facial)
# Se activa con var.accesos_habilitado = true. Comparte proyecto, región (Santiago)
# e instancia de Cloud SQL con trámites, pero con base de datos, usuario, cuenta de
# servicio y secretos PROPIOS: si se compromete uno, no arrastra al otro.
# =============================================================================

variable "accesos_habilitado" {
  description = "Despliega el servicio de control de acceso (pdi-accesos)"
  type        = bool
  default     = false
}

variable "accesos_google_client_id" {
  description = "Client ID OAuth de Google para la consola de accesos (redirect: <url>/api/auth/callback)"
  type        = string
  default     = ""
}

variable "accesos_google_client_secret" {
  description = "Client secret OAuth (va a Secret Manager; no lo escriba en archivos versionados)"
  type        = string
  default     = ""
  sensitive   = true
}

variable "accesos_correos_admin" {
  description = "Correos que administran personas, puertas y dispositivos"
  type        = list(string)
  default     = []
}

variable "accesos_correos_auditor" {
  description = "Correos con acceso de solo lectura a eventos y auditoría"
  type        = list(string)
  default     = []
}

variable "accesos_dominios" {
  description = "Dominios institucionales permitidos (claim hd de Google Workspace). Vacío = solo la lista de correos"
  type        = list(string)
  default     = []
}

variable "accesos_url_publica" {
  description = "URL pública https del servicio (dominio propio). Vacío = se usa la URL determinística de Cloud Run"
  type        = string
  default     = ""
}

locals {
  acc           = var.accesos_habilitado ? 1 : 0
  acc_nombre    = "pdi-accesos"
  acc_hash      = sha1(join("", [for f in sort(fileset("${path.module}/../accesos", "**")) : filesha1("${path.module}/../accesos/${f}") if !startswith(f, "node_modules/") && !endswith(f, ".db") && !endswith(f, ".sqlite") && !startswith(f, ".env")]))
  acc_imagen    = "${var.region}-docker.pkg.dev/${var.project_id}/${local.nombre}/accesos:${substr(local.acc_hash, 0, 12)}"
  acc_url       = var.accesos_url_publica != "" ? var.accesos_url_publica : "https://${local.acc_nombre}-${data.google_project.this.number}.${var.region}.run.app"
  acc_secretos  = ["accesos-clave-sesiones", "accesos-clave-auditoria", "accesos-claves-datos", "accesos-base-datos", "accesos-google-secret"]
}

resource "null_resource" "imagen_accesos" {
  count    = local.acc
  triggers = { imagen = local.acc_imagen }
  provisioner "local-exec" {
    command = "gcloud builds submit ${path.module}/../accesos --tag ${local.acc_imagen} --project ${var.project_id} --quiet"
  }
  depends_on = [google_artifact_registry_repository.repo, google_project_iam_member.build]
}

# --- base de datos y usuario propios
resource "random_password" "acc_db" {
  count   = local.acc
  length  = 32
  special = false
}

resource "google_sql_database" "accesos" {
  count    = local.acc
  name     = "accesos"
  instance = google_sql_database_instance.db.name
}

resource "google_sql_user" "accesos" {
  count    = local.acc
  name     = "accesos"
  instance = google_sql_database_instance.db.name
  password = random_password.acc_db[0].result
}

# --- claves: sesiones y cifrado de rostros/secretos QR (32 bytes aleatorios cada una)
resource "random_bytes" "acc_sesiones" {
  count  = local.acc
  length = 32
}

resource "random_bytes" "acc_auditoria" {
  count  = local.acc
  length = 32
}

resource "random_bytes" "acc_datos" {
  count  = local.acc
  length = 32
}

resource "google_secret_manager_secret" "acc" {
  for_each  = toset(var.accesos_habilitado ? local.acc_secretos : [])
  secret_id = each.value
  replication {
    user_managed {
      replicas {
        location = var.region
        dynamic "customer_managed_encryption" {
          for_each = local.prod ? [1] : []
          content { kms_key_name = google_kms_crypto_key.datos[0].id }
        }
      }
    }
  }
  depends_on = [google_project_service.apis, google_kms_crypto_key_iam_member.cifran]
}

resource "google_secret_manager_secret_version" "acc" {
  for_each = google_secret_manager_secret.acc
  secret   = each.value.id
  secret_data = {
    "accesos-clave-sesiones"  = random_bytes.acc_sesiones[0].base64
    "accesos-clave-auditoria" = random_bytes.acc_auditoria[0].base64
    # Para rotar: agregar "k2:<nueva>," al inicio y re-cifrar; la k1 queda solo para descifrar.
    "accesos-claves-datos"  = "k1:${random_bytes.acc_datos[0].base64}"
    # POC: socket del conector. PROD: IP privada por la VPC con TLS verificado (BASE_DATOS_CA).
    "accesos-base-datos" = local.prod ? "postgres://accesos:${random_password.acc_db[0].result}@${google_sql_database_instance.db.private_ip_address}:5432/accesos?sslmode=require" : "postgres://accesos:${random_password.acc_db[0].result}@localhost/accesos?host=/cloudsql/${google_sql_database_instance.db.connection_name}"
    "accesos-google-secret" = var.accesos_google_client_secret != "" ? var.accesos_google_client_secret : "sin-configurar"
  }[each.key]
}

# --- identidad propia, permisos mínimos
resource "google_service_account" "accesos" {
  count        = local.acc
  account_id   = "pdi-accesos-app"
  display_name = "Cloud Run · PDI control de acceso"
}

resource "google_project_iam_member" "accesos" {
  for_each = toset(var.accesos_habilitado ? ["roles/cloudsql.client", "roles/logging.logWriter"] : [])
  project  = var.project_id
  role     = each.value
  member   = "serviceAccount:${google_service_account.accesos[0].email}"
}

resource "google_secret_manager_secret_iam_member" "accesos" {
  for_each  = google_secret_manager_secret.acc
  secret_id = each.value.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.accesos[0].email}"
}

resource "google_cloud_run_v2_service" "accesos" {
  count               = local.acc
  name                = local.acc_nombre
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_ALL" # torniquetes y teléfonos entran por internet con token de dispositivo
  deletion_protection = local.prod

  template {
    service_account                  = google_service_account.accesos[0].email
    timeout                          = "30s"
    max_instance_request_concurrency = 40
    scaling {
      # Una sola instancia mínima en PROD: la puerta no puede esperar un arranque en frío.
      min_instance_count = local.prod ? 1 : 0
      max_instance_count = 4
    }
    # POC: conector de Cloud SQL por socket. PROD: sin socket; sale por la VPC a la IP privada.
    dynamic "volumes" {
      for_each = local.prod ? [] : [1]
      content {
        name = "cloudsql"
        cloud_sql_instance { instances = [google_sql_database_instance.db.connection_name] }
      }
    }
    dynamic "vpc_access" {
      for_each = local.prod ? [1] : []
      content {
        network_interfaces {
          network    = google_compute_network.pdi[0].id
          subnetwork = google_compute_subnetwork.run[0].id
        }
        egress = "PRIVATE_RANGES_ONLY"
      }
    }
    containers {
      image = local.acc_imagen
      resources {
        limits   = { cpu = "1", memory = "512Mi" }
        cpu_idle = true
      }
      dynamic "volume_mounts" {
        for_each = local.prod ? [] : [1]
        content {
          name       = "cloudsql"
          mount_path = "/cloudsql"
        }
      }
      dynamic "env" {
        for_each = {
          ENTORNO             = "produccion"
          URL_PUBLICA         = local.acc_url
          GOOGLE_CLIENT_ID    = var.accesos_google_client_id
          CORREOS_ADMIN       = join(",", var.accesos_correos_admin)
          CORREOS_AUDITOR     = join(",", var.accesos_correos_auditor)
          DOMINIOS_PERMITIDOS = join(",", var.accesos_dominios)
          PROXIES_CONFIABLES  = "1" # Cloud Run directo; con balanceador + Cloud Armor delante, "2"
          BASE_DATOS_CA       = local.prod ? google_sql_database_instance.db.server_ca_cert[0].cert : ""
        }
        content {
          name  = env.key
          value = env.value
        }
      }
      dynamic "env" {
        for_each = {
          CLAVE_SESIONES       = "accesos-clave-sesiones"
          CLAVE_AUDITORIA      = "accesos-clave-auditoria"
          CLAVES_DATOS         = "accesos-claves-datos"
          BASE_DATOS           = "accesos-base-datos"
          GOOGLE_CLIENT_SECRET = "accesos-google-secret"
        }
        content {
          name = env.key
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.acc[env.value].secret_id
              version = "latest"
            }
          }
        }
      }
      startup_probe {
        http_get { path = "/salud" }
      }
    }
  }
  depends_on = [null_resource.imagen_accesos, google_project_iam_member.accesos, google_secret_manager_secret_iam_member.accesos,
  google_secret_manager_secret_version.acc, google_sql_user.accesos, google_sql_database.accesos]

  lifecycle {
    precondition {
      condition     = length(var.accesos_correos_admin) > 0
      error_message = "Defina accesos_correos_admin: sin administradores nadie puede gestionar el servicio."
    }
  }
}

# La URL es pública (los torniquetes la necesitan), pero toda operación exige
# sesión de Google autorizada o token de dispositivo. En PROD: Cloud Armor delante.
resource "google_cloud_run_v2_service_iam_member" "accesos_publico" {
  count    = local.acc
  name     = google_cloud_run_v2_service.accesos[0].name
  location = var.region
  role     = "roles/run.invoker"
  member   = "allUsers"
}

output "url_accesos" {
  description = "Consola: /admin · Torniquete: /torniquete · Credencial del teléfono: /credencial"
  value       = var.accesos_habilitado ? google_cloud_run_v2_service.accesos[0].uri : "deshabilitado"
}
