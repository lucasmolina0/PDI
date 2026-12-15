#!/usr/bin/env bash
# Despliega toda la prueba de concepto con un solo comando (pensado para Cloud Shell).
set -euo pipefail
cd "$(dirname "$0")/../terraform"
if [ ! -f terraform.tfvars ]; then
  echo "Falta terraform/terraform.tfvars. Copia terraform.tfvars.example y complétalo." >&2
  exit 1
fi
# Cloud Shell ya no trae Terraform: si falta, se instala en ~/bin (una sola vez)
export PATH="$HOME/bin:$PATH"
if ! terraform version >/dev/null 2>&1; then
  echo "Instalando Terraform 1.9.8 en ~/bin ..."
  mkdir -p "$HOME/bin"
  BASE=https://releases.hashicorp.com/terraform/1.9.8
  curl -sSLo /tmp/terraform_1.9.8_linux_amd64.zip "$BASE/terraform_1.9.8_linux_amd64.zip"
  curl -sSLo /tmp/tf_SHA256SUMS "$BASE/terraform_1.9.8_SHA256SUMS"
  # Verifica la integridad del binario antes de ejecutarlo
  (cd /tmp && grep " terraform_1.9.8_linux_amd64.zip$" tf_SHA256SUMS | sha256sum -c -) || { echo "Checksum de Terraform inválido" >&2; exit 1; }
  unzip -o -q /tmp/terraform_1.9.8_linux_amd64.zip -d "$HOME/bin" && rm /tmp/terraform_1.9.8_linux_amd64.zip /tmp/tf_SHA256SUMS
fi
PROYECTO=$(grep -E '^project_id' terraform.tfvars | cut -d'"' -f2)
gcloud config set project "$PROYECTO"
# APIs base que Terraform necesita para poder habilitar el resto
gcloud services enable cloudresourcemanager.googleapis.com serviceusage.googleapis.com iam.googleapis.com --project "$PROYECTO"
terraform init -upgrade
terraform apply -auto-approve
echo
echo "================ LISTO ================"
echo "App (ciudadano):  $(terraform output -raw url_app)"
echo "Bandeja:          $(terraform output -raw url_bandeja)"
echo "Usuario bandeja:  detective"
echo "Clave bandeja:    terraform -chdir=terraform output -raw bandeja_clave   (no la pegues en documentos ni chats)"
echo "Modo IA:          $(terraform output -raw modo_ia)"
echo "Entorno:          $(terraform output -raw entorno)"
echo "Cola de fallidos: $(terraform output -raw cola_fallidos)"
