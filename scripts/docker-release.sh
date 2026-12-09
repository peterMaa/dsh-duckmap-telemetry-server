#!/usr/bin/env bash
set -euo pipefail

REGISTRY="${ACR_REGISTRY:-crpi-dxi6oenfpd6hloje.cn-guangzhou.personal.cr.aliyuncs.com}"
NAMESPACE="${ACR_NAMESPACE:-geos}"
REPO_NAME="${ACR_REPO:-dsh-duckmap-telemetry-server}"
VERSION="${1:-V-0.1}"
PLATFORM="${DOCKER_PLATFORM:-linux/amd64}"
ACR_USER="${ACR_USERNAME:-aliyun8066430122}"
PUSH_LATEST="${PUSH_LATEST:-false}"

IMAGE_LOCAL="${REPO_NAME}:${VERSION}"
IMAGE_REMOTE="${REGISTRY}/${NAMESPACE}/${REPO_NAME}:${VERSION}"
IMAGE_REMOTE_LATEST="${REGISTRY}/${NAMESPACE}/${REPO_NAME}:latest"

echo "[1/4] Logging in to ${REGISTRY} as ${ACR_USER} (skip if already authenticated)..."
if [[ -n "${ACR_PASSWORD:-}" ]]; then
  printf '%s' "${ACR_PASSWORD}" | docker login --username="${ACR_USER}" --password-stdin "${REGISTRY}"
else
  docker login --username="${ACR_USER}" "${REGISTRY}"
fi

echo "[2/4] Building Docker image ${IMAGE_LOCAL} (platform=${PLATFORM}, APP_VERSION=${VERSION})..."
# 阿里云个人版 ACR 不支持 Buildx 默认生成的 OCI attestation (application/vnd.oci.empty.v1+json)
docker build \
  --platform "${PLATFORM}" \
  --provenance=false \
  --sbom=false \
  --build-arg "APP_VERSION=${VERSION}" \
  -t "${IMAGE_LOCAL}" \
  -t "${IMAGE_REMOTE}" \
  .

echo "[3/4] Pushing ${IMAGE_REMOTE}..."
docker push "${IMAGE_REMOTE}"

if [[ "${PUSH_LATEST}" == "true" ]]; then
  echo "[4/4] Tagging & pushing ${IMAGE_REMOTE_LATEST}..."
  docker tag "${IMAGE_LOCAL}" "${IMAGE_REMOTE_LATEST}"
  docker push "${IMAGE_REMOTE_LATEST}"
else
  echo "[4/4] Done! Pushed ${IMAGE_REMOTE}"
fi
