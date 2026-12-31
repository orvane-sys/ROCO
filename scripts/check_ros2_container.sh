#!/usr/bin/env bash
# Runs scripts/check_ros2.py in a container with one ROS 2 distribution, and ROCO's wheel in it as pipx installs it. CI runs it for all three.
#
#   bash scripts/check_ros2_container.sh humble|jazzy|lyrical [what check_ros2.py takes ...]
#   SAVE=DIR ...      also writes DIR/<distro>.json, four messages of that ROS for scripts/fixtures/ros2
#
# Needs docker. The container gets a copy of ROCO's files and no folder of this computer. It has a network of its own only until its packages are
# installed: the checks run with the loopback interface alone, so no ROS program in it can meet one outside. It is removed at the end.
set -euo pipefail
cd "$(dirname "$0")/.."

case "${1:-}" in # the ros-base images of 2026-12-31, by digest: a tag can be moved
  humble) image=ros@sha256:8e702b87749590be2c77dff5445624015f3a6637b6757da1b9984ec8cd3fc9b3 more="demo-nodes-cpp" ;;
  jazzy) image=ros@sha256:87607f86c5b50042f4f0c966554e0e0b8ebf31b95834b7fd37855a81995be363 more="" ;;
  lyrical) image=ros@sha256:fcc6bb91c41241d25100fd7129cc3d290de08d43befef14f6fa091c7ff4bfed5 more="rmw-zenoh-cpp" ;;
  *) echo "usage: $0 humble|jazzy|lyrical [parts and options of check_ros2.py]" >&2; exit 2 ;;
esac
distro=$1
shift

docker image inspect "$image" >/dev/null 2>&1 || docker pull -q "$image"
box=$(docker run -d --rm --pull=never --memory 8g "$image" sleep 1500)
trap 'docker rm -f "$box" >/dev/null 2>&1 || true' EXIT
inside() { docker exec -i -e DEBIAN_FRONTEND=noninteractive -e DISTRO="$distro" -e MORE="$more" "$box" bash -euo pipefail -s -- "$@"; }

git ls-files -co --exclude-standard -z -- scripts tools pyproject.toml README.md LICENSE | tar c --null --files-from=- | docker exec -i "$box" bash -c 'mkdir /roco && tar x --no-same-owner -C /roco'

inside <<'IN'
packages() { dpkg-query -W -f '${db:Status-Abbrev} ${Package} ${Version}\n' 'ros-*-rmw-*-cpp' 'ros-*-cyclonedds' 2>/dev/null | sed -n 's/^ii  *//p' | paste -sd,; }
echo "== $DISTRO as the image has it: $(packages)"
apt-get update -qq
apt-get install -y -qq --no-install-recommends "ros-$DISTRO-rmw-cyclonedds-cpp" ${MORE:+"ros-$DISTRO-$MORE"} pipx python3-venv python3-pip >/tmp/apt.log 2>&1 || { tail -20 /tmp/apt.log; exit 1; }
echo "== with what the checks need: $(packages)"
# only Humble's Python has a cyclonedds-python 0.10.2: the native path is checked there
if [ "$DISTRO" = humble ]; then pip3 install -q cyclonedds==0.10.2; fi

cp -r /roco /tmp/src
echo '<!doctype html><title>ROCO</title>' > /tmp/src/scripts/roco_page/index.html # the page itself is checked elsewhere
python3 -m venv /tmp/build
/tmp/build/bin/pip -q wheel --no-deps -w /tmp/wheel /tmp/src
pipx install /tmp/wheel/*.whl >/dev/null 2>&1
if [ "$DISTRO" = lyrical ]; then # the way that ROCO names there, see below
  PIPX_HOME=/tmp/whole PIPX_BIN_DIR=/tmp/whole/bin pipx install --system-site-packages /tmp/wheel/*.whl >/dev/null 2>&1
fi
IN

docker network disconnect bridge "$box"
inside <<'IN'
test "$(ls /sys/class/net)" = lo || { echo "FAIL  the container still has a network"; exit 1; }
if [ "$DISTRO" = lyrical ]; then
  # its rclpy needs a Python package that only apt has: ROCO must say so, and the way it names must work
  set +u; source /opt/ros/$DISTRO/setup.bash; set -u
  said=$(ROS_DOMAIN_ID=60 ROS_AUTOMATIC_DISCOVERY_RANGE=LOCALHOST timeout 30 ~/.local/bin/roco ros2 2>&1) && code=0 || code=$?
  case "$code $said" in *"pipx install --force --system-site-packages roco-telemetry"*) echo "PASS  pipx without the system's packages: ROCO says what to do" ;;
    *) echo "FAIL  pipx without the system's packages: $code $said"; exit 1 ;; esac
fi
IN
roco=/root/.local/bin/roco
if [ "$distro" = lyrical ]; then roco=/tmp/whole/bin/roco; fi
code=0
docker exec "$box" python3 -B /roco/scripts/check_ros2.py --roco $roco ${SAVE:+--save /tmp} "$@" || code=$?
if [ -n "${SAVE:-}" ]; then docker cp -q "$box:/tmp/$distro.json" "$SAVE/"; fi
exit $code
