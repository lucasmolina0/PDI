# =============================================================================
# PDI · Trámites migratorios — Infraestructura como código
# Crea en GCP (región Santiago) todo lo que necesita la aplicación:
# APIs, Artifact Registry, imagen del contenedor, Cloud Storage, Pub/Sub (con cola de fallidos),
# Cloud SQL PostgreSQL (con respaldos), Secret Manager, cuentas de servicio, Cloud Run y presupuesto.
# IA por defecto: Gemini en Vertex AI (sin claves, con la cuenta de servicio de Cloud Run).
# Alternativa: Microsoft Foundry (Azure OpenAI), con su clave en Secret Manager.
#
# var.entorno = "poc"  → barato y desechable (zonal, se puede destruir).
# var.entorno = "prod" → alta disponibilidad, protección contra borrado, auditoría de acceso a datos.
# =============================================================================

terraform {
  required_version = ">= 1.5"
  required_providers {
    google      = { source = "hashicorp/google", version = "~> 6.0" }
    google-beta = { source = "hashicorp/google-beta", version = "~> 6.0" } # agentes de servicio para CMEK
    random = { source = "hashicorp/random", version = "~> 3.6" }
    null   = { source = "hashicorp/null", version = "~> 3.2" }
  }
  # En PROD el estado debe vivir en un bucket con versionado y acceso restringido (contiene secretos):
  # backend "gcs" { bucket = "pdi-tfstate"  prefix = "tramites" }
}

provider "google" {
  project = var.project_id
  region  = var.region
}

provider "google-beta" {
  project = var.project_id
  region  = var.region
}

locals {
  nombre          = "pdi-tramites"
  prod            = var.entorno == "prod"
  imagen          = "${var.region}-docker.pkg.dev/${var.project_id}/${local.nombre}/app:${substr(local.hash_app, 0, 12)}"
  hash_app        = sha1(join("", [for f in sort(fileset("${path.module}/../app", "**")) : filesha1("${path.module}/../app/${f}") if !startswith(f, "__pycache__") && f != "local.db"]))
  usa_azure       = nonsensitive(var.azure_openai_key != "")
  prioridades     = ["alta", "media", "baja"]
  pubsub_audience = "${local.nombre}-pubsub-push"
  pubsub_agente   = "serviceAccount:service-${data.google_project.this.number}@gcp-sa-pubsub.iam.gserviceaccount.com"
}

data "google_project" "this" {}

# ----------------------------------------------------------------- APIs
resource "google_project_service" "apis" {
  for_each = toset([
    "run.googleapis.com", "artifactregistry.googleapis.com", "sqladmin.googleapis.com",
    "pubsub.googleapis.com", "secretmanager.googleapis.com", "storage.googleapis.com", "iam.googleapis.com",
    "compute.googleapis.com", "servicenetworking.googleapis.com", "cloudkms.googleapis.com",
    "cloudbuild.googleapis.com", "aiplatform.googleapis.com", "billingbudgets.googleapis.com",
  ])
  service            = each.value
  disable_on_destroy = false
}

# ----------------------------------------------------------------- contenedor
resource "google_artifact_registry_repository" "repo" {
  repository_id = local.nombre
  location      = var.region
  format        = "DOCKER"
  depends_on    = [google_project_service.apis]
}

# Construye y sube la imagen de la app con Cloud Build cada vez que cambia el código.
resource "null_resource" "imagen" {
  triggers = { imagen = local.imagen }
  provisioner "local-exec" {
    command = <<-EOT
      set -e
      gcloud builds submit ${path.module}/../app --tag ${local.imagen} --project ${var.project_id} --quiet
    EOT
  }
  depends_on = [google_artifact_registry_repository.repo, google_project_iam_member.build]
}

# Cloud Build corre con la cuenta de servicio de Compute por defecto: necesita subir la imagen y leer el código.
# (En PROD: usar una cuenta de servicio dedicada para Cloud Build con permisos solo sobre su bucket.)
resource "google_project_iam_member" "build" {
  for_each   = toset(["roles/cloudbuild.builds.builder", "roles/artifactregistry.writer", "roles/storage.objectAdmin", "roles/logging.logWriter"])
  project    = var.project_id
  role       = each.value
  member     = "serviceAccount:${data.google_project.this.number}-compute@developer.gserviceaccount.com"
  depends_on = [google_project_service.apis]
}

# ----------------------------------------------------------------- Cloud Storage (adjuntos)
resource "google_storage_bucket" "adjuntos" {
  name                        = "${var.project_id}-adjuntos"
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = !local.prod # en PROD no se puede borrar un bucket con expedientes
  versioning { enabled = true }             # un archivo sobrescrito o borrado se puede recuperar
  dynamic "encryption" {                    # PROD: cifrado con la llave propia de la PDI (CMEK)
    for_each = local.prod ? [1] : []
    content { default_kms_key_name = google_kms_crypto_key.datos[0].id }
  }
  lifecycle_rule {
    condition { age = 90 }
    action {
      type          = "SetStorageClass"
      storage_class = "NEARLINE"
    }
  }
  lifecycle_rule {
    condition {
      days_since_noncurrent_time = 30
      with_state                 = "ARCHIVED"
    }
    action { type = "Delete" }
  }
  # La retención definitiva de expedientes la fija la normativa de archivo de la PDI (no se borra automáticamente).
  depends_on = [google_project_service.apis, google_kms_crypto_key_iam_member.cifran]
}

# ----------------------------------------------------------------- Pub/Sub
resource "google_pubsub_topic" "ingesta" {
  name       = "tramites-ingesta"
  depends_on = [google_project_service.apis]
}

resource "google_pubsub_topic" "prioridad" {
  for_each   = toset(local.prioridades)
  name       = "tramites-prioridad-${each.value}"
  depends_on = [google_project_service.apis]
}

# Suscripción por prioridad (para ver los mensajes en la consola / integrar otros sistemas).
resource "google_pubsub_subscription" "prioridad" {
  for_each                   = google_pubsub_topic.prioridad
  name                       = "${each.value.name}-bandeja"
  topic                      = each.value.id
  message_retention_duration = "86400s"
}

# Cola de fallidos: si un trámite no se logra procesar tras 5 intentos, no se pierde; queda aquí 7 días.
resource "google_pubsub_topic" "fallidos" {
  name       = "tramites-ingesta-fallidos"
  depends_on = [google_project_service.apis]
}

resource "google_pubsub_subscription" "fallidos" {
  name                       = "tramites-ingesta-fallidos-revision"
  topic                      = google_pubsub_topic.fallidos.id
  message_retention_duration = "604800s"
}

# Identidad con la que Pub/Sub firma cada push (OIDC). Reemplaza el token en la URL, que quedaba en los logs.
resource "google_service_account" "pubsub_push" {
  account_id   = "pdi-pubsub-push"
  display_name = "Pub/Sub push · PDI trámites"
}

resource "google_service_account_iam_member" "pubsub_firma" {
  service_account_id = google_service_account.pubsub_push.name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = local.pubsub_agente
}

resource "google_pubsub_topic_iam_member" "fallidos_publicar" {
  topic  = google_pubsub_topic.fallidos.id
  role   = "roles/pubsub.publisher"
  member = local.pubsub_agente
}

resource "google_pubsub_subscription_iam_member" "ingesta_reenviar" {
  subscription = google_pubsub_subscription.ingesta_push.id
  role         = "roles/pubsub.subscriber"
  member       = local.pubsub_agente
}

# Pub/Sub empuja cada trámite nuevo a Cloud Run para procesarlo (asíncrono, con reintentos y cola de fallidos).
resource "google_pubsub_subscription" "ingesta_push" {
  name                 = "tramites-ingesta-push"
  topic                = google_pubsub_topic.ingesta.id
  ack_deadline_seconds = 180
  push_config {
    push_endpoint = "${google_cloud_run_v2_service.app.uri}/pubsub/procesar"
    oidc_token {
      service_account_email = google_service_account.pubsub_push.email
      audience              = local.pubsub_audience
    }
  }
  retry_policy {
    minimum_backoff = "10s"
    maximum_backoff = "300s"
  }
  dead_letter_policy {
    dead_letter_topic     = google_pubsub_topic.fallidos.id
    max_delivery_attempts = 5
  }
  depends_on = [google_service_account_iam_member.pubsub_firma, google_pubsub_topic_iam_member.fallidos_publicar]
}

# ----------------------------------------------------------------- Cloud SQL (PostgreSQL)
resource "random_password" "db" {
  length  = 32
  special = false
}

resource "google_sql_database_instance" "db" {
  name                = "${local.nombre}-db"
  database_version    = "POSTGRES_15"
  region              = var.region
  deletion_protection = local.prod
  encryption_key_name = local.prod ? google_kms_crypto_key.datos[0].id : null # PROD: CMEK (solo al crear la instancia)
  settings {
    edition                     = "ENTERPRISE"
    tier                        = local.prod ? var.db_tier_prod : "db-f1-micro"
    availability_type           = local.prod ? "REGIONAL" : "ZONAL" # PROD: réplica síncrona en otra zona de Santiago
    disk_size                   = local.prod ? 50 : 10
    disk_type                   = "PD_SSD"
    disk_autoresize             = true
    deletion_protection_enabled = local.prod
    ip_configuration {
      # POC: IP pública SIN redes autorizadas (solo se entra con el conector: IAM + TLS).
      # PROD: solo IP privada en la VPC; sin dirección pública.
      ipv4_enabled                                  = !local.prod
      private_network                               = local.prod ? google_compute_network.pdi[0].id : null
      enable_private_path_for_google_cloud_services = local.prod
      ssl_mode     = "ENCRYPTED_ONLY"
    }
    backup_configuration {
      enabled                        = true
      point_in_time_recovery_enabled = true # permite volver a cualquier minuto de los últimos días
      start_time                     = "06:00"
      location                       = var.region # los respaldos también quedan en Chile
      transaction_log_retention_days = local.prod ? 7 : 2
      backup_retention_settings {
        retained_backups = local.prod ? 30 : 3
      }
    }
    insights_config {
      query_insights_enabled = true
    }
  }
  depends_on = [google_project_service.apis, google_service_networking_connection.sql, google_kms_crypto_key_iam_member.cifran]
}

resource "google_sql_database" "tramites" {
  name     = "tramites"
  instance = google_sql_database_instance.db.name
}

resource "google_sql_user" "app" {
  name     = "pdi"
  instance = google_sql_database_instance.db.name
  password = random_password.db.result
}

# ----------------------------------------------------------------- Secret Manager
resource "random_password" "bandeja" {
  length  = 20
  special = false
}

resource "google_secret_manager_secret" "s" {
  for_each  = toset(concat(["db-password", "bandeja-clave"], local.usa_azure ? ["azure-openai-key"] : []))
  secret_id = each.value
  replication {
    user_managed {
      replicas {
        location = var.region # los secretos tampoco salen de Chile
        dynamic "customer_managed_encryption" {
          for_each = local.prod ? [1] : []
          content { kms_key_name = google_kms_crypto_key.datos[0].id }
        }
      }
    }
  }
  depends_on = [google_project_service.apis, google_kms_crypto_key_iam_member.cifran]
}

resource "google_secret_manager_secret_version" "v" {
  for_each = google_secret_manager_secret.s
  secret   = each.value.id
  secret_data = {
    "db-password"      = random_password.db.result
    "bandeja-clave"    = random_password.bandeja.result
    "azure-openai-key" = var.azure_openai_key
  }[each.key]
}

# ----------------------------------------------------------------- identidad de la app
resource "google_service_account" "app" {
  account_id   = "pdi-tramites-app"
  display_name = "Cloud Run · PDI trámites"
}

resource "google_project_iam_member" "app" {
  for_each = toset(["roles/cloudsql.client", "roles/logging.logWriter", "roles/aiplatform.user"])
  project  = var.project_id
  role     = each.value
  member   = "serviceAccount:${google_service_account.app.email}"
}

# Permisos acotados al recurso exacto (no a todo el proyecto)
resource "google_pubsub_topic_iam_member" "app_publica" {
  for_each = merge({ ingesta = google_pubsub_topic.ingesta.id }, { for k, v in google_pubsub_topic.prioridad : k => v.id })
  topic    = each.value
  role     = "roles/pubsub.publisher"
  member   = "serviceAccount:${google_service_account.app.email}"
}

resource "google_secret_manager_secret_iam_member" "app_lee" {
  for_each  = google_secret_manager_secret.s
  secret_id = each.value.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.app.email}"
}

resource "google_storage_bucket_iam_member" "app" {
  bucket = google_storage_bucket.adjuntos.name
  role   = "roles/storage.objectUser" # leer y crear; sin cambiar permisos del bucket
  member = "serviceAccount:${google_service_account.app.email}"
}

# Auditoría de acceso a datos (quién leyó qué documento) en PROD
resource "google_project_iam_audit_config" "datos" {
  for_each = local.prod ? toset(["storage.googleapis.com", "secretmanager.googleapis.com", "cloudsql.googleapis.com"]) : toset([])
  project  = var.project_id
  service  = each.value
  audit_log_config { log_type = "ADMIN_READ" }
  audit_log_config { log_type = "DATA_READ" }
  audit_log_config { log_type = "DATA_WRITE" }
}

# ----------------------------------------------------------------- Cloud Run
resource "google_cloud_run_v2_service" "app" {
  name                = local.nombre
  location            = var.region
  # PROD: solo por el balanceador con Cloud Armor (Pub/Sub del mismo proyecto cuenta como interno).
  ingress             = local.prod ? "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER" : "INGRESS_TRAFFIC_ALL"
  deletion_protection = local.prod

  template {
    service_account                  = google_service_account.app.email
    timeout                          = "180s"
    max_instance_request_concurrency = 20
    scaling {
      min_instance_count = local.prod ? 1 : 0 # PROD: sin arranque en frío para el ciudadano
      max_instance_count = 10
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
      image = local.imagen
      resources {
        limits   = { cpu = "1", memory = "1Gi" } # varios adjuntos en memoria + respuesta de la IA
        cpu_idle = true                          # facturación por petición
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
          GOOGLE_CLOUD_PROJECT     = var.project_id
          BUCKET                   = google_storage_bucket.adjuntos.name
          TOPIC_INGESTA            = google_pubsub_topic.ingesta.name
          PUBSUB_AUDIENCE          = local.pubsub_audience
          PUBSUB_SA                = google_service_account.pubsub_push.email
          DB_SOCKET                = local.prod ? "" : "/cloudsql/${google_sql_database_instance.db.connection_name}/.s.PGSQL.5432"
          DB_HOST                  = local.prod ? google_sql_database_instance.db.private_ip_address : ""
          DB_CA                    = local.prod ? google_sql_database_instance.db.server_ca_cert[0].cert : ""
          AUTH_MODO                = var.auth_modo
          IAP_AUDIENCE             = var.iap_audience
          VERTEX_MODEL             = var.vertex_model
          VERTEX_LOCATION          = var.vertex_location
          AZURE_OPENAI_ENDPOINT    = var.azure_openai_endpoint
          AZURE_OPENAI_DEPLOYMENT  = var.azure_openai_deployment
          AZURE_OPENAI_API_VERSION = var.azure_openai_api_version
          FERIADOS                 = join(",", var.feriados)
        }
        content {
          name  = env.key
          value = env.value
        }
      }
      env {
        name = "DB_PASSWORD"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.s["db-password"].secret_id
            version = "latest"
          }
        }
      }
      env {
        name = "BANDEJA_CLAVE"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.s["bandeja-clave"].secret_id
            version = "latest"
          }
        }
      }
      dynamic "env" {
        for_each = local.usa_azure ? [1] : []
        content {
          name = "AZURE_OPENAI_KEY"
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.s["azure-openai-key"].secret_id
              version = "latest"
            }
          }
        }
      }
    }
  }
  depends_on = [null_resource.imagen, google_project_iam_member.app, google_secret_manager_secret_iam_member.app_lee,
  google_secret_manager_secret_version.v, google_sql_user.app, google_sql_database.tramites, google_storage_bucket_iam_member.app]
}

# Acceso público a la URL (el portal del ciudadano es público; la bandeja exige usuario y clave o IAP).
# En PROD: bandeja en un servicio aparte, sin acceso público, detrás de IAP + Cloud Armor.
resource "google_cloud_run_v2_service_iam_member" "publico" {
  name     = google_cloud_run_v2_service.app.name
  location = var.region
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# ----------------------------------------------------------------- presupuesto y alertas de gasto
resource "google_billing_budget" "mensual" {
  count           = var.billing_account != "" ? 1 : 0
  billing_account = var.billing_account
  display_name    = "PDI trámites · ${var.entorno}"
  budget_filter { projects = ["projects/${data.google_project.this.number}"] }
  amount {
    specified_amount {
      currency_code = "USD"
      units         = tostring(var.presupuesto_mensual_usd)
    }
  }
  dynamic "threshold_rules" {
    for_each = [0.5, 0.9, 1.0]
    content { threshold_percent = threshold_rules.value }
  }
}
