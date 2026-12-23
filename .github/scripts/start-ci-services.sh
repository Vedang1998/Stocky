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
# refusing must not fail the job before its tests run. A pull that stalls is
# cut off after PULL_TIMEOUT_SECONDS and counts as a refusal.
#
# Once both containers are healthy, each server must report the version its
# tag names (postgres:16-alpine runs PostgreSQL 16.x), so a digest pasted under
# the wrong tag fails here rather than testing another version.
set -euo pipefail

REGISTRIES=(
  public.ecr.aws/docker/library
  mirror.gcr.io/library
  docker.io/library
)
ATTEMPTS_PER_REGISTRY=2
PULL_TIMEOUT_SECONDS="${PULL_TIMEOUT_SECONDS:-120}"
HEALTH_TIMEOUT_SECONDS=120
REFRESH_HELP="If the pinned digest is no longer served, refresh it as stocky-plus/docs/CI_POLICY.md (Database images) describes."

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
      if timeout "${PULL_TIMEOUT_SECONDS}" docker pull --quiet "${registry}/${image}"; then
        docker tag "${registry}/${image}" "${local_name}"
        return 0
      fi
      if ((attempt < ATTEMPTS_PER_REGISTRY)); then
        sleep $((attempt * 5))
      fi
    done
    echo "::warning::${registry} refused ${image}; trying the next registry"
  done
  echo "::error::No registry served ${image}. ${REFRESH_HELP}" >&2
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

# The version the image's tag names: postgres:16-alpine@sha256:... -> 16.
tag_version() {
  local tag="${1#*:}"
  echo "${tag%%-*}"
}

# Fail unless $2 (a server's version) is $3 or a release of it.
check_version() {
  local name="$1" actual="$2" expected="$3"
  echo "${name}=${actual}"
  if [[ "${actual}" != "${expected}" && "${actual}" != "${expected}".* ]]; then
    echo "::error::${name} reports ${actual}, but its image tag names ${expected}" >&2
    return 1
  fi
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

postgres_version="$(docker exec postgres postgres --version)"
redis_version="$(docker exec redis redis-server --version)"
redis_version="${redis_version#* v=}"
check_version postgres "${postgres_version##* }" "$(tag_version "$1")"
check_version redis "${redis_version%% *}" "$(tag_version "$2")"
