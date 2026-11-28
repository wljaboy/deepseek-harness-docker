# ============================================================
# DeepSeek Harness NAS —— 中国大陆网络加速版
# 全部组件来自官方渠道：DSH = 官方 npm 包 @deepseek-ai/dsh，Node = 官方 node:24.22.3-bookworm（dsh 0.2.3+ 要求 Node ^24.22.3），
# Caddy = 官方 GitHub Release（sha512/256 双重校验）。部署壳（HTTPS+登录）为本仓库原创。
# 内置国内镜像加速（apt=阿里云、npm=npmmirror、pip=清华、git=ghfast.top 代理、Caddy=gh-proxy 下载），部署后无需额外配置。
#
# 官方项目: https://github.com/deepseek-ai/deepseek-harness（发布为 npm 包 @deepseek-ai/dsh）
# 本镜像额外提供:
#   - apt 国内镜像源 + 下载重试策略（解决 apt 中断/龟速）
#   - npm 国内镜像源（registry.npmmirror.com）
#   - pip 国内镜像源（清华 PyPI）
#   - git clone GitHub 加速（可选，通过 GH_PROXY 环境变量开启）
#   - 构建产物直接 docker load 使用，无需访问 Docker Hub
#   - dsh web「新设备免 token 首访」：Caddy 登录（Basic Auth）后直达 GUI，
#     无需再带 dsh web 启动 token（原理见 docker/patch/web-tokenless-patch.mjs；
#     构建期硬校验，官方 dsh 代码变动时构建会显式失败而非静默跳过）
# ============================================================

# ---- 构建参数（构建时可用 --build-arg 覆盖）----
# DSH 版本号（兜底默认值）
# - CI 会在检测到上游新版本后自动用 --build-arg DSH_VERSION=<新版本> 触发构建
# - 本地构建建议直接用 ./scripts/build.sh（已实现自动检测最新版本；也可手动指定 DSH_VERSION）
ARG DSH_VERSION=0.2.3-alpha.2
# 基础镜像（国内构建时 build.sh 会自动换成可用镜像源）
ARG NODE_IMAGE=node:24.22.3-bookworm
# apt 镜像源（默认阿里云；海外构建可传 deb.debian.org 保持官方源）
ARG APT_MIRROR=mirrors.aliyun.com
# npm 构建期安装源（默认 npmmirror；CI 海外构建可传官方源避免镜像同步延迟）
ARG NPM_REGISTRY=https://registry.npmmirror.com
# 运行期容器内 npm 默认源（与构建期解耦，保持国内加速）
ARG RUNTIME_NPM_REGISTRY=https://registry.npmmirror.com
# pip 镜像源
ARG PIP_MIRROR=https://pypi.tuna.tsinghua.edu.cn/simple
# GitHub 代理前缀（构建期与运行期 git 加速；默认 ghfast.top，传 GH_PROXY= 可关闭）
ARG GH_PROXY=https://ghfast.top/

FROM ${NODE_IMAGE}

ARG DSH_VERSION
ARG APT_MIRROR
ARG NPM_REGISTRY
# 运行期 npm 默认源：必须像上方其它 ARG 一样在 FROM 之后重新声明，
# 否则下面 ENV NPM_CONFIG_REGISTRY=${RUNTIME_NPM_REGISTRY} 会取到空值
# （buildx 报 UndefinedVar 告警，容器内 npm 实际不走国内源）。
ARG RUNTIME_NPM_REGISTRY
ARG PIP_MIRROR
ARG GH_PROXY

# ---- 环境变量（运行时也生效，容器内所有下载自动走国内源）----
ENV HOME=/data/dsh \
    DSH_HOME=/data/dsh \
    DSH_TELEMETRY_DISABLED=1 \
    NPM_CONFIG_REGISTRY=${RUNTIME_NPM_REGISTRY} \
    PIP_INDEX_URL=${PIP_MIRROR} \
    PIP_TRUSTED_HOST=pypi.tuna.tsinghua.edu.cn

# ---- 1. apt 国内镜像源 + 重试策略（解决 apt 下载中断/龟速）----
RUN set -eux; \
    if [ "${APT_MIRROR}" != "deb.debian.org" ]; then \
      sed -i \
        -e "s|https\?://deb\.debian\.org|https://${APT_MIRROR}|g" \
        -e "s|https\?://security\.debian\.org|https://${APT_MIRROR}/debian-security|g" \
        /etc/apt/sources.list.d/debian.sources; \
    fi; \
    # 下载中断自动重试 5 次，超时 60 秒
    printf 'Acquire::Retries "5";\nAcquire::http::Timeout "60";\nAcquire::https::Timeout "60";\n' \
      > /etc/apt/apt.conf.d/99-china-mirror; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates git python3 make g++; \
    rm -rf /var/lib/apt/lists/*

# ---- 2. npm 全局配置（构建期与运行期均走国内源，npx 临时安装也加速）----
RUN npm config set registry "${NPM_REGISTRY}" --location=global; \
    npm config set fetch-retries 5 --location=global; \
    npm config set fetch-retry-mintimeout 20000 --location=global; \
    npm config set fetch-retry-maxtimeout 120000 --location=global

# npm 11+ 默认阻止 postinstall 脚本（安全策略）；显式允许 DSH 依赖的原生模块安装脚本，
# 兼容未来升级 Node 24/26（npm 10 下自动跳过，不影响当前构建）
RUN major="$(npm --version | cut -d. -f1)"; \
    if [ "${major}" -ge 11 ] 2>/dev/null; then \
      npm config set allow-scripts "@deepseek-ai/dsh-subprocess-local,koffi,node-pty,@google/genai,protobufjs,pnpm" --location=global; \
    fi

# ---- 3. 构建期 git clone GitHub 加速（可选）----
RUN if [ -n "${GH_PROXY}" ]; then \
      git config --system url."${GH_PROXY}https://github.com/".insteadOf "https://github.com/"; \
    fi

# ---- 4. 安装 DeepSeek Harness（从国内 npm 镜像，速度快且不会中断）----
RUN npm install --global --no-audit --no-fund "@deepseek-ai/dsh@${DSH_VERSION}" \
    && dsh --help >/dev/null

# ---- 4.5 pnpm（dsh 插件 / 插件市场 dshmarket 的管理依赖）----
RUN npm install --global --no-audit --no-fund pnpm

# ---- 4.6 dsh web「新设备免 token 首访」补丁（本仓库原创）----
# 背景：dsh web 要求每个新设备首次访问首页带启动 token（?token=...），否则 401。
# 本部署入口已有 Caddy HTTPS + Basic Auth（docker/caddy/Caddyfile 把 Host 改写为
# 127.0.0.1:3080），该 token 层为多余摩擦。补丁使回环 Host 的首页请求自动签发
# 会话 Cookie（等效 ?token= 交换），非回环 Host 仍要求 token，安全边界不变。
# 放在所有 npm 安装之后执行；脚本自带幂等 + 语法自检，官方代码变动时构建显式失败。
COPY docker/patch/web-tokenless-patch.mjs /opt/dsh-web-tokenless/apply.mjs
RUN node /opt/dsh-web-tokenless/apply.mjs apply

# ---- 5. Caddy 反向代理（HTTPS + 登录保护）----
# 优先使用构建上下文 docker/caddy/caddy（官方 2.10.2 静态二进制，由 build.sh 自动提取）
# 若不存在则使用 apt 源安装的 caddy
COPY docker/caddy/caddy /usr/local/bin/caddy
RUN chmod +x /usr/local/bin/caddy && /usr/local/bin/caddy version

# ---- 6. 配置文件与入口脚本 ----
COPY docker/caddy/Caddyfile /etc/caddy/Caddyfile
COPY docker/caddy/Caddyfile.setup /etc/caddy/Caddyfile.setup
COPY docker/entrypoint/entrypoint.sh /usr/local/bin/dsh-entrypoint
COPY docker/entrypoint/dsh-setup-server.js /usr/local/bin/dsh-setup-server.js
COPY docker/setup/loopback-proxy.js /usr/local/bin/dsh-loopback-proxy.js
RUN sed -i 's/\r$//' /usr/local/bin/dsh-entrypoint \
    && chmod 0755 /usr/local/bin/dsh-entrypoint \
    && mkdir -p /data/dsh /workspace

EXPOSE 8443
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/dsh-entrypoint"]
