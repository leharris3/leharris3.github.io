#!/bin/sh
# Rebuilds ../assets/mrms-map from the dataset. With no arguments, only the engine.
#
#   build.sh V3_DIR ARTIFACT_INPUTS WORK_DIR   (python with numpy, scipy, netCDF4, pillow; `pip install ziglang` for the engine)
set -e
cd "$(dirname "$0")"
out=../assets/mrms-map
mkdir -p $out
if [ $# = 3 ]; then
  python3 extract.py "$1" "$2/gauges.bin" "$3"
  python3 prepare.py "$2" "$3" $out
  ${CC:-cc} -O3 -Wall -Wextra -o "$3/pack" pack.c -lm -lpthread
  "$3/pack" "$3" $out
fi
python3 -m ziglang cc -target wasm32-freestanding -mcpu=generic+simd128+bulk_memory+nontrapping_fptoint \
  -O3 -ffast-math -fno-finite-math-only -fno-builtin -fvisibility=hidden -Wall -Wextra \
  -nostdlib -Wl,--no-entry -Wl,--strip-all -Wl,--export-dynamic -o $out/engine.wasm engine.c
chmod 644 $out/engine.wasm
