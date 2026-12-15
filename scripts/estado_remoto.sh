#!/usr/bin/env bash
# PROD: mueve el estado de Terraform desde el computador a un bucket protegido en Santiago.
# El estado contiene las contraseñas generadas: no debe quedar en un notebook ni en git.
# Uso (una sola vez, antes del primer despliegue de prod):  ./scripts/estado_remoto.sh
set -euo pipefail
cd "$(dirname "$0")/../terraform"
PROYECTO=$(grep -E '^project_id' terraform.tfvars | cut -d'"' -f2)
REGION=$(grep -E '^region' terraform.tfvars | cut -d'"' -f2 || true); REGION=${REGION:-southamerica-west1}
BUCKET="${PROYECTO}-tfstate"

if ! gcloud storage buckets describe "gs://${BUCKET}" --project "$PROYECTO" >/dev/null 2>&1; then
  echo "Creando gs://${BUCKET} en ${REGION} (versionado, sin acceso público)..."
  gcloud storage buckets create "gs://${BUCKET}" --project "$PROYECTO" --location "$REGION" \
    --uniform-bucket-level-access --public-access-prevention
  gcloud storage buckets update "gs://${BUCKET}" --versioning   # se puede volver a un estado anterior
fi

cat > backend.tf <<TF
# Generado por scripts/estado_remoto.sh: estado de Terraform en un bucket protegido.
terraform {
  backend "gcs" {
    bucket = "${BUCKET}"
    prefix = "tramites"
  }
}
TF

terraform init -migrate-state -force-copy
echo
echo "Estado movido a gs://${BUCKET}/tramites."
echo "Revise que todo funcione (terraform plan) y luego borre las copias locales:"
echo "  rm -f terraform.tfstate terraform.tfstate.backup"
echo "Dé acceso al bucket solo a quienes despliegan (roles/storage.objectAdmin sobre ese bucket)."
