#!/usr/bin/env bash
# Install the Intel NPU userspace driver bundled with this plugin.
#
# The packages are version-pinned Intel releases (1.39.1) for Ubuntu 26.04
# (kernel 6.x/7.x). They add /dev/accel0 and the Level Zero NPU plugin that
# OpenVINO needs for the NPU device. Installing them needs root; the plugin
# itself never runs this automatically.
set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
debs=("$here"/debs/*.deb)
if [ ! -e "${debs[0]}" ]; then
  echo "no bundled .deb files found under $here/debs" >&2
  exit 1
fi

if [ "$(id -u)" -ne 0 ]; then
  echo "re-running with sudo (driver install needs root)" >&2
  exec sudo -n -- "$0" "$@"
fi

echo "installing ${#debs[@]} NPU driver package(s)"
dpkg -i "${debs[@]}" || true
# The compiler package depends on libtbb12 from the distribution; finish the
# dependency graph the way apt would.
apt-get -y -f install
dpkg --configure -a

echo
if [ -e /dev/accel0 ]; then
  echo "NPU device node present: /dev/accel0"
else
  echo "warning: /dev/accel0 is missing; check 'dmesg | grep -i intel_vpu'" >&2
fi
echo "check OpenVINO devices with:"
echo "  <venv>/bin/python -c \"import openvino as ov; print(ov.Core().available_devices)\""
