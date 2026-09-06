#!/usr/bin/env bash
# 云机一次性准备：Rust 工具链（国内镜像）+ 编译流水线。用 nohup 跑，stdin 必须是 /dev/null。
set -u
export RUSTUP_DIST_SERVER=https://mirrors.tuna.tsinghua.edu.cn/rustup
export RUSTUP_UPDATE_ROOT=https://mirrors.tuna.tsinghua.edu.cn/rustup/rustup
export PATH="$HOME/.cargo/bin:$PATH"
echo "=== rustup ($(date))"
if ! "$HOME/.cargo/bin/rustc" --version >/dev/null 2>&1; then
  if [ ! -f /tmp/rustup-init.sh ]; then
    curl --proto '=https' -sSf --max-time 120 https://sh.rustup.rs -o /tmp/rustup-init.sh \
      || curl -sSf --max-time 120 https://mirrors.tuna.tsinghua.edu.cn/rustup/rustup-init.sh -o /tmp/rustup-init.sh
  fi
  sh /tmp/rustup-init.sh -y --profile minimal --default-toolchain stable < /dev/null
  echo "rustup-init exit $?"
  rustup default stable < /dev/null
fi
cargo --version || { echo "cargo unavailable"; exit 1; }
mkdir -p "$HOME/.cargo"
if [ ! -f "$HOME/.cargo/config.toml" ]; then
  cat > "$HOME/.cargo/config.toml" <<'CFG'
[source.crates-io]
replace-with = 'tuna'
[source.tuna]
registry = "sparse+https://mirrors.tuna.tsinghua.edu.cn/crates.io-index/"
CFG
fi
for i in $(seq 1 60); do command -v cc >/dev/null && break; sleep 5; done
cc --version | head -1
echo "=== cargo build ($(date))"
cd /root/autodl-tmp/gto-trainer/pipeline || exit 1
time cargo build --release < /dev/null
echo "build exit $?"
ls -la target/release/gto-pipeline
echo "=== done ($(date))"
