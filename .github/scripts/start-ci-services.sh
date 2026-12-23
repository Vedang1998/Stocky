#!/usr/bin/env bash
# Start the PostgreSQL and Redis containers the database jobs test against.
#
# Usage: start-ci-services.sh <postgres image> <redis image>
# Each image is a Docker Official Image named by tag and digest, for example
# postgres:16-alpine@sha256:<digest>.
#
# The images are pulled by digest from the first registry that serves them:
# Docker's mirror on Amazon ECR Public, then Google's Docker Hub cache, then
# Docker Hub. All three serve the same digests, so the image under test is the
# same whichever answers. Anonymous pulls share a quota per runner IP on each
# of them (ECR Public: 500 GB a month; Docker Hub: 100 pulls in 6 hours), and
# other users of the same GitHub runner IP can use it up, so one registry
# refusing must not fail the job before its tests run.
set -euo pipefail

REGISTRIES=(
  public.ecr.aws/docker/library
  mirror.gcr.io/library
  docker.io/library
)
ATTEMPTS_PER_REGISTRY=2
HEALTH_TIMEOUT_SECONDS=120

if [[ $# -ne 2 ]]; then
  echo "usage: $0 <postgres image> <redis image>" >&2
  exit 2
fi

for image in "$@"; do
  if [[ ! "${image}" =~ ^[a-z0-9._-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$ ]]; then
    echo "::error::${image} is not pinned as name:tag@sha256:digest" >&2
    exit 2
  fi
done

# Pull one image and tag it locally as $2.
pull_image() {
  local image="$1" local_name="$2" registry attempt
  for registry in "${REGISTRIES[@]}"; do
    for ((attempt = 1; attempt <= ATTEMPTS_PER_REGISTRY; attempt++)); do
      echo "Pulling ${registry}/${image} (attempt ${attempt})"
      if docker pull --quiet "${registry}/${image}"; then
        docker tag "${registry}/${image}" "${local_name}"
        return 0
      fi
      if ((attempt < ATTEMPTS_PER_REGISTRY)); then
        sleep $((attempt * 5))
      fi
    done
    echo "::warning::${registry} refused ${image}; trying the next registry"
  done
  echo "::error::No registry served ${image}" >&2
  return 1
}

wait_healthy() {
  local name="$1" deadline=$((SECONDS + HEALTH_TIMEOUT_SECONDS)) status
  while ((SECONDS < deadline)); do
    status="$(docker inspect --format '{{.State.Health.Status}}' "${name}")"
    if [[ "${status}" == "healthy" ]]; then
      echo "${name} is healthy"
      return 0
    fi
    sleep 2
  done
  echo "::error::${name} was not healthy after ${HEALTH_TIMEOUT_SECONDS}s" >&2
  docker logs "${name}" >&2 || true
  return 1
}

pull_image "$1" ci-postgres
pull_image "$2" ci-redis

docker run --detach --name postgres \
  --env POSTGRES_USER=stocky \
  --env POSTGRES_PASSWORD=stocky \
  --env POSTGRES_DB=stocky_plus_ci \
  --publish 5432:5432 \
  --health-cmd "pg_isready -U stocky -d stocky_plus_ci" \
  --health-interval 10s --health-timeout 5s --health-retries 5 \
  ci-postgres

docker run --detach --name redis \
  --publish 6379:6379 \
  --health-cmd "redis-cli ping" \
  --health-interval 10s --health-timeout 5s --health-retries 5 \
  ci-redis

wait_healthy postgres
wait_healthy redis
