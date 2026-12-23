#!/usr/bin/env bash
# Self-test for start-ci-services.sh with stand-in docker and sleep commands:
# registry order, fallback, pinning check, and failure when no registry serves.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="${ROOT}/.github/scripts/start-ci-services.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT
PASS=0
FAIL=0

PG="postgres:16-alpine@sha256:$(printf 'a%.0s' {1..64})"
RD="redis:7-alpine@sha256:$(printf 'b%.0s' {1..64})"

mkdir -p "${WORK}/bin"
cat > "${WORK}/bin/docker" <<'STUB'
#!/usr/bin/env bash
echo "docker $*" >> "${DOCKER_LOG}"
if [[ "$1" == "pull" ]]; then
  for refused in ${REFUSED_REGISTRIES}; do
    [[ "$3" == "${refused}/"* ]] && { echo "error from registry: Data limit exceeded" >&2; exit 1; }
  done
fi
[[ "$1" == "inspect" ]] && echo healthy
exit 0
STUB
printf '#!/usr/bin/env bash\nexit 0\n' > "${WORK}/bin/sleep"
chmod +x "${WORK}/bin/docker" "${WORK}/bin/sleep"

run() {
  : > "${WORK}/docker.log"
  set +e
  PATH="${WORK}/bin:${PATH}" DOCKER_LOG="${WORK}/docker.log" REFUSED_REGISTRIES="$1" \
    bash "${SCRIPT}" "${@:2}" > "${WORK}/out.log" 2>&1
  STATUS=$?
  set -e
  PULLS="$( (grep '^docker pull' "${WORK}/docker.log" || true) | awk '{print $4}' | cut -d/ -f1 | paste -sd, -)"
}

check() {
  if [[ "$2" == "$3" ]]; then
    PASS=$((PASS + 1)); echo "PASS: $1"
  else
    FAIL=$((FAIL + 1)); echo "FAIL: $1: expected '$3', got '$2'"
  fi
}

run "" "${PG}" "${RD}"
check "first registry serves both images" "${STATUS}:${PULLS}" "0:public.ecr.aws,public.ecr.aws"
check "both containers start" "$(grep -c '^docker run' "${WORK}/docker.log")" "2"

run "public.ecr.aws" "${PG}" "${RD}"
check "falls back to the Docker Hub cache after two refusals" \
  "${STATUS}:${PULLS}" "0:public.ecr.aws,public.ecr.aws,mirror.gcr.io,public.ecr.aws,public.ecr.aws,mirror.gcr.io"
check "tags the fallback image for docker run" \
  "$(grep -c "^docker tag mirror.gcr.io/library/${PG} ci-postgres$" "${WORK}/docker.log")" "1"

run "public.ecr.aws mirror.gcr.io" "${PG}" "${RD}"
check "falls back to Docker Hub last" "${STATUS}:${PULLS##*,}" "0:docker.io"

run "public.ecr.aws mirror.gcr.io docker.io" "${PG}" "${RD}"
check "fails when no registry serves the image" "${STATUS}" "1"
check "starts no container when the pull fails" "$(grep -c '^docker run' "${WORK}/docker.log")" "0"

run "" "postgres:16-alpine" "${RD}"
check "refuses an image without a digest" "${STATUS}:${PULLS}" "2:"

echo "start-ci-services self-test: ${PASS} passed, ${FAIL} failed"
[[ "${FAIL}" -eq 0 && "${PASS}" -gt 0 ]]
