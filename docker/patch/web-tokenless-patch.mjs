#!/usr/bin/env node
// ============================================================
// DeepSeek Harness NAS —— dsh web「新设备免 token 首访」补丁工具（本仓库原创）
//
// 解决什么问题
//   dsh web 要求每个新设备首次访问首页时必须带启动 token（?token=...），
//   否则返回 401: "dsh web authentication required; reopen the URL printed by dsh web."
//   本部署的入口已有 Caddy HTTPS + Basic Auth 登录（见 docker/caddy/Caddyfile，
//   reverse_proxy 会把 Host/Origin 改写为 127.0.0.1:3080），这层“每设备 token”是多余摩擦。
//
// 补丁做什么（按官方代码结构自动分派）
//   A. dsh <= 0.2.2.x：认证代码在 @deepseek-ai/dsh-client-connection 的 BrowserAuth.authorizeIndex。
//      修改该方法：回环 Host 且无会话 Cookie 时，自动签发与 ?token= 等价的会话 Cookie 并 303。
//   B. dsh >= 0.2.3.x：认证 provider 已迁到 @deepseek-ai/dsh-host-authentication-token。
//      首页由 host-webserver 的 auth:'required' 门禁 + frontend-static 处理；token 只在
//      webserver/request 钩子里被消费，因此只改 authorizeIndex 已不再生效。
//      改为在该插件注册的 connection.authentication.authenticate 里，对回环 Host 直接放行
//      owner peer（等价于持有效 Cookie），无需签发 Cookie。
//   - 效果：新设备经 Caddy 登录后直接打开网址即进 GUI，不再需要 token。
//   - 安全边界保留：非回环 Host（直连/公网主机名）仍要求 token/Cookie；
//     回环 Host 只可能来自容器内 Caddy（dsh web 绑 127.0.0.1，3080 不对外发布）。
//   - 老设备已存的 Cookie 仍有效（签名密钥持久化，重启不丢）。
//
// 版本适配记录：
//   v1/v2 → dsh 0.1.x：requestAuthority(req.headers)
//   v3    → dsh 0.2.x：requestAudience(req.headers, secure)；
//           authorizeIndex/isAuthenticated 增加 secure 形参；
//           sessionCookie 增加第 5 个实参 secure；
//           无 token 分支的 303 目标由 "/" 改为目录相对 "./"。
//   v4    → dsh 0.2.3+：BrowserAuth 迁至 dsh-host-authentication-token，
//           新增 connection.authentication provider 注册；改为 provider 级回环放行。
//   v5    → dsh 0.3.x：provider 改用 authenticateBrowser + peers.admit，
//           移除 isAuthenticated；改用专用的 loopback owner peer 放行。
//
// 设计原则：构建期硬校验（fail loud）。
//   dsh 为 npm 预发布（alpha/rc），官方改动代码后本补丁必须同步跟进。
//   匹配失败时本工具以非零退出，docker build 直接失败——绝不静默产出未打补丁的镜像。
//
// 补丁不变式（自动自检，勿删）：
//   legacy(v3)：短路行 `if (this.isAuthenticated(req)) return true;` 恰好 1 处，且在注入块之前。
//   registry(v4)：Cookie 短路行 `if (auth.isAuthenticated(request, secure)) return peer;`
//                 恰好 1 处，且在回环放行块之前——已有 Cookie 的请求仍走官方校验。
//   历史教训（v1→v2）：v1 用整体替换尾段时误删了该短路行，导致每个已带有效会话
//   Cookie 的首页请求仍被当作未认证，反复重签 Cookie + 303 -> "/"，浏览器报
//   ERR_TOO_MANY_REDIRECTS。回归判据：带 Cookie 的第二次 GET / 必须返回 200
//   （而非 303）。自检在写入前执行，不满足即抛错中止，避免同类事故复发。
//
// 用法（docker build 时由 Dockerfile 调用；容器内亦可手工执行）：
//   node /opt/dsh-web-tokenless/apply.mjs apply     # 打补丁（幂等，失败即退出非零）
//   node /opt/dsh-web-tokenless/apply.mjs status    # patched / pristine / 目标缺失
//   node /opt/dsh-web-tokenless/apply.mjs restore   # 还原官方原版（需先 apply 过生成快照）
//   可选环境变量：
//     DSH_NPM_ROOT   npm 全局安装根（默认由 node 可执行文件位置推导，
//                     即 <prefix>/lib/node_modules，如 /usr/local/lib/node_modules）
// ============================================================

import { readFileSync, writeFileSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const MARKER_V3 = "// [dsh-nas patch v3] Auto-grant loopback-Host index requests";
const MARKER_V4 = "// [dsh-nas patch v4] Auto-admit loopback-Host requests without a launch cookie";
const MARKER_V5 = "// [dsh-nas patch v5] Auto-admit loopback-Host requests without a launch cookie:";
const MARKERS = [MARKER_V3, MARKER_V4, MARKER_V5];

// authorizeIndex 无 token 分支的尾段（语义锚点）。命中后在其后插入自动签发块。
// 格式容错：允许任意 [ \t]* 缩进（当前官方包为两个制表符；未来重排为空格也能命中）。
const TAIL_RE = /\n([ \t]*)if \(this\.isAuthenticated\(req, secure\)\) return true;\n[ \t]*this\.writeUnauthorized\(req, res\);\n[ \t]*return false;/u;

// 插入的代码块依赖这些标识符（均在同一 bundle 内定义）。改名/移除则视为官方大改，报错。
const REQUIRED_IDENTIFIERS_LEGACY = [
  "authorizeIndex",
  "requestAudience",
  "isLoopbackHostname",
  "isAuthenticated",
  "writeUnauthorized",
  "encodeCookie",
  "cookieName",
  "sessionCookie",
  "COOKIE_PAYLOAD_VERSION",
  "maxAgeMilliseconds"
];

// ---- registry target (dsh >= 0.2.3.x): authentication provider ----
// 官方 provider 在当前版本的收尾两行。命中后把最后一行 return 替换为
// “API 凭证优先 → 回环 Host 放行 owner peer → 其余拒绝”。
const REGISTRY_TAIL_RE = /([ \t]*)const id = auth\.authenticateApi\(request, secure\);\n[ \t]*return id === void 0 \? void 0 : apiPeers\.get\(id\);/u;
const REGISTRY_COOKIE_SHORT_CIRCUIT = "if (auth.isAuthenticated(request, secure)) return peer;";
const REQUIRED_IDENTIFIERS_REGISTRY = [
  "authentication.register",
  "authenticateApi",
  "isAuthenticated",
  "apiPeers"
];
const REQUIRED_IDENTIFIERS_REGISTRY_V5 = [
  "authentication.register",
  "authenticateBrowser",
  "peers.admit",
  "authenticateApi",
  "apiPeers",
  "createPeer"
];
const REGISTRY_V5_BROWSER_SHORT_CIRCUIT = "if (browser !== void 0) return peers.admit(request, browser, browserDeviceIdentity(browser, request, secure));";

const LEGACY_PACKAGE = "@deepseek-ai/dsh-client-connection";
const REGISTRY_PACKAGE = "@deepseek-ai/dsh-host-authentication-token";

function indentBlock(indent) {
  const i = indent; // 尾部 if 所在行的缩进（如两个制表符）
  return (
    `${i}// [dsh-nas patch v3] Auto-grant loopback-Host index requests: clients that\n` +
    `${i}// reach this server through the deployment TLS reverse proxy (Host\n` +
    `${i}// rewritten to 127.0.0.1:3080) get the same authority-bound session\n` +
    `${i}// cookie a valid ?token= exchange would mint, then a redirect to clean\n` +
    `${i}// /. Non-loopback authorities still require the launch token, so the\n` +
    `${i}// browser-session fence is unchanged for direct/public hosts.\n` +
    `${i}// v2 fix: the original patch dropped the isAuthenticated short-circuit,\n` +
    `${i}// causing an endless 303 -> / loop for every index request; the\n` +
    `${i}// authenticated-return-true check is now preserved above this block.\n` +
    `${i}// v3: adapted to dsh 0.2.x — requestAudience(req.headers, secure),\n` +
    `${i}// secured session cookie, directory-relative clean redirect.\n` +
    `${i}const loopbackAuthority = requestAudience(req.headers, secure);\n` +
    `${i}const loopbackUrl = loopbackAuthority === void 0 ? void 0 : new URL(\`http://\${loopbackAuthority}\`);\n` +
    `${i}if (loopbackUrl !== void 0 && isLoopbackHostname(loopbackUrl.hostname)) {\n` +
    `${i}\tconst issuedAt = Date.now();\n` +
    `${i}\tconst expiresAt = issuedAt + this.maxAgeMilliseconds;\n` +
    `${i}\tconst value = encodeCookie({\n` +
    `${i}\t\tversion: COOKIE_PAYLOAD_VERSION,\n` +
    `${i}\t\tauthority: loopbackAuthority,\n` +
    `${i}\t\tissuedAt,\n` +
    `${i}\t\texpiresAt\n` +
    `${i}\t}, this.secret);\n` +
    `${i}\tres.writeHead(303, {\n` +
    `${i}\t\t"cache-control": "no-store",\n` +
    `${i}\t\t"location": "./",\n` +
    `${i}\t\t"referrer-policy": "no-referrer",\n` +
    `${i}\t\t"set-cookie": sessionCookie(cookieName(loopbackAuthority), value, expiresAt, Math.floor(this.maxAgeMilliseconds / 1e3), secure)\n` +
    `${i}\t});\n` +
    `${i}\tres.end();\n` +
    `${i}\treturn false;\n` +
    `${i}}\n` +
    `${i}this.writeUnauthorized(req, res);\n` +
    `${i}return false;`
  );
}

function registryBlock(indent) {
  const i = indent;
  return (
    `${i}// [dsh-nas patch v4] Auto-admit loopback-Host requests without a launch cookie:\n` +
    `${i}// the deployment TLS reverse proxy rewrites Host to 127.0.0.1:3080 before\n` +
    `${i}// dsh web sees the request, so treating loopback authority as the owner is\n` +
    `${i}// equivalent to a valid ?token= session cookie for this deployment. Non-loopback\n` +
    `${i}// authorities still fall through to the official rejection path.\n` +
    `${i}const dshNasHeaders = request.headers;\n` +
    `${i}const dshNasRawHost = dshNasHeaders && typeof dshNasHeaders.get === "function" ? dshNasHeaders.get("host") : dshNasHeaders && dshNasHeaders.host;\n` +
    `${i}const dshNasAuthority = Array.isArray(dshNasRawHost) ? dshNasRawHost[0] : dshNasRawHost;\n` +
    `${i}if (typeof dshNasAuthority === "string") {\n` +
    `${i}\tlet dshNasHostname = dshNasAuthority;\n` +
    `${i}\tif (dshNasHostname.startsWith("[")) {\n` +
    `${i}\t\tconst close = dshNasHostname.indexOf("]");\n` +
    `${i}\t\tdshNasHostname = close === -1 ? dshNasHostname : dshNasHostname.slice(1, close);\n` +
    `${i}\t} else {\n` +
    `${i}\t\tconst colon = dshNasHostname.indexOf(":");\n` +
    `${i}\t\tif (colon !== -1) dshNasHostname = dshNasHostname.slice(0, colon);\n` +
    `${i}\t}\n` +
    `${i}\tconst dshNasParts = dshNasHostname.split(".");\n` +
    `${i}\tconst dshNasLoopbackV4 = dshNasParts.length === 4 && dshNasParts[0] === "127" && dshNasParts.every((part) => part.length > 0 && part.length <= 3 && Number(part) <= 255 && String(Number(part)) === part);\n` +
    `${i}\tif (dshNasHostname === "localhost" || dshNasHostname === "::1" || dshNasLoopbackV4) return peer;\n` +
    `${i}}\n` +
    `${i}return void 0;`
  );
}

function registryBlockV5(indent) {
  const i = indent;
  return (
    `${i}// [dsh-nas patch v5] Auto-admit loopback-Host requests without a launch cookie:\n` +
    `${i}// the deployment TLS reverse proxy rewrites Host to 127.0.0.1:3080 before\n` +
    `${i}// dsh web sees the request, so treating loopback authority as the owner is\n` +
    `${i}// equivalent to a valid ?token= session cookie for this deployment. Non-loopback\n` +
    `${i}// authorities still fall through to the official rejection path.\n` +
    `${i}const dshNasHeaders = request.headers;\n` +
    `${i}const dshNasRawHost = dshNasHeaders && typeof dshNasHeaders.get === "function" ? dshNasHeaders.get("host") : dshNasHeaders && dshNasHeaders.host;\n` +
    `${i}const dshNasAuthority = Array.isArray(dshNasRawHost) ? dshNasRawHost[0] : dshNasRawHost;\n` +
    `${i}if (typeof dshNasAuthority === "string") {\n` +
    `${i}\tlet dshNasHostname = dshNasAuthority;\n` +
    `${i}\tif (dshNasHostname.startsWith("[")) {\n` +
    `${i}\t\tconst close = dshNasHostname.indexOf("]");\n` +
    `${i}\t\tdshNasHostname = close === -1 ? dshNasHostname : dshNasHostname.slice(1, close);\n` +
    `${i}\t} else {\n` +
    `${i}\t\tconst colon = dshNasHostname.indexOf(":");\n` +
    `${i}\t\tif (colon !== -1) dshNasHostname = dshNasHostname.slice(0, colon);\n` +
    `${i}\t}\n` +
    `${i}\tconst dshNasParts = dshNasHostname.split(".");\n` +
    `${i}\tconst dshNasLoopbackV4 = dshNasParts.length === 4 && dshNasParts[0] === "127" && dshNasParts.every((part) => part.length > 0 && part.length <= 3 && Number(part) <= 255 && String(Number(part)) === part);\n` +
    `${i}\tif (dshNasHostname === "localhost" || dshNasHostname === "::1" || dshNasLoopbackV4) return dshNasLoopbackPeer;\n` +
    `${i}}\n` +
    `${i}return void 0;`
  );
}

function npmRoot() {
  if (process.env.DSH_NPM_ROOT) return process.env.DSH_NPM_ROOT;
  // node 位于 <prefix>/bin/node => 全局模块根 <prefix>/lib/node_modules
  const prefix = dirname(dirname(process.execPath));
  return join(prefix, "lib", "node_modules");
}

function resolveTarget() {
  const root = npmRoot();
  const dshDir = join(root, "@deepseek-ai", "dsh");
  if (!existsSync(join(dshDir, "package.json"))) {
    throw new Error(`找不到 @deepseek-ai/dsh 安装（${dshDir}）。请确认 dsh 已全局安装，或用 DSH_NPM_ROOT 指定 npm 全局根。`);
  }
  let version = "?";
  try {
    version = JSON.parse(readFileSync(join(dshDir, "package.json"), "utf8")).version;
  } catch {
    /* 版本号仅用于诊断 */
  }

  // dsh 0.2.3+：认证在 dsh-host-authentication-token 的 authentication provider 里。
  // 该包可能被 npm 提升到全局根，用 paths:[dshDir] 让 Node 沿父目录查找。
  const registry = resolveFrom(dshDir, REGISTRY_PACKAGE);
  if (registry !== undefined) {
    const src = readFileSync(registry, "utf8");
    if (src.includes("authentication.register") && src.includes("authenticateApi")) {
      return { kind: "registry", target: registry, version, dshDir };
    }
  }

  // dsh <= 0.2.2.x：认证在 dsh-client-connection 的 BrowserAuth 里。
  const legacy = resolveFrom(dshDir, LEGACY_PACKAGE);
  if (legacy !== undefined) {
    const src = readFileSync(legacy, "utf8");
    if (src.includes("authorizeIndex")) {
      return { kind: "legacy", target: legacy, version, dshDir };
    }
  }

  throw new Error(
    `在 dsh@${version} 下找不到可打补丁的认证实现（已尝试 ${REGISTRY_PACKAGE} 与 ${LEGACY_PACKAGE}）。\n` +
    `官方代码结构可能已大改，需更新本补丁（docker/patch/web-tokenless-patch.mjs）。`
  );
}

function resolveFrom(dshDir, name) {
  try {
    return require.resolve(name, { paths: [dshDir] });
  } catch {
    return undefined;
  }
}

function checkSyntax(file) {
  const r = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`补丁后语法校验失败（node --check ${file}）:\n${(r.stderr || r.stdout || "").trim()}`);
  }
}

function assertIdentifiers(src, identifiers, label) {
  const missing = identifiers.filter((id) => !src.includes(id));
  if (missing.length > 0) {
    throw new Error(`${label} 代码结构已变化：找不到标识符 ${missing.join(", ")}。\n本补丁需随官方 dsh 版本更新，请对照 docker/patch/web-tokenless-patch.mjs 调整。`);
  }
}

const SHORT_CIRCUIT = "if (this.isAuthenticated(req)) return true;";
const V1_MARKER = "// [dsh-nas patch] Auto-grant loopback-Host index requests";

// 补丁不变式自检（v2.1）：见文件头「补丁不变式」注释。写入前对产物字符串校验，
// 防止未来修改补丁时再次删掉官方短路行（v1 事故）导致无限 303 重定向。
function assertPatchInvariant(patched) {
  const count = patched.split(SHORT_CIRCUIT).length - 1;
  if (count !== 1) {
    throw new Error(
      `补丁不变式校验失败：官方短路行 \`${SHORT_CIRCUIT}\` 出现 ${String(count)} 次（应为恰好 1 次）。\n` +
      `历史教训：v1 版整体替换尾段误删该行导致每个首页请求都被当未认证，反复重签 cookie + 303，` +
      `浏览器报 ERR_TOO_MANY_REDIRECTS。请保留该短路行（位于注入块之前）。未写入任何修改。`
    );
  }
  const scIndex = patched.indexOf(SHORT_CIRCUIT);
  const markerIndex = patched.indexOf(MARKER_V3);
  if (markerIndex === -1 || scIndex > markerIndex) {
    throw new Error(
      `补丁不变式校验失败：短路行必须在自动签发块（${MARKER_V3}）之前。未写入任何修改。`
    );
  }
}

function snapshotAndWrite(target, patched) {
  // 首次 apply 时在旁边留一份官方原版快照，供 restore 使用
  const snapshot = `${target}.pristine`;
  if (!existsSync(snapshot)) {
    copyFileSync(target, snapshot);
    console.log(`[web-tokenless] 已保存官方原版快照: ${snapshot}`);
  }
  writeFileSync(target, patched, "utf8");
  checkSyntax(target);
}

function applyLegacy(info) {
  const { target, version } = info;
  const src = readFileSync(target, "utf8");
  const SHORT_CIRCUIT = "if (this.isAuthenticated(req)) return true;";
  assertIdentifiers(src, REQUIRED_IDENTIFIERS_LEGACY, "dsh-client-connection");
  const match = TAIL_RE.exec(src);
  if (match === null) {
    throw new Error(
      `dsh@${version} 的 client-connection 未命中预期尾段（authorizeIndex 无 token 分支）。\n` +
      `官方代码结构可能已变化，需更新本补丁（docker/patch/web-tokenless-patch.mjs）。未做任何修改。`
    );
  }
  const indent = match[1];
  const start = match.index + 1; // 保留开头的换行
  const end = match.index + match[0].length;
  // v2 fix: 先保留官方“已有有效会话 cookie 即放行”的短路，再注入回环自动签发块。
  // 旧版补丁把这一行一起替换掉了，导致每次请求都重签 cookie + 303，形成无限重定向。
  const patched =
    src.slice(0, start) +
    `${indent}if (this.isAuthenticated(req)) return true;\n` +
    indentBlock(indent) +
    src.slice(end);
  assertPatchInvariant(patched); // 写入前自检（短路保留且位于注入块之前）
  snapshotAndWrite(target, patched);
  console.log(`[web-tokenless] 补丁已应用（v3 路径）: ${target}（dsh@${version}）`);
}

function applyRegistry(info) {
  const { target, version } = info;
  const src = readFileSync(target, "utf8");
  if (src.includes("authenticateBrowser") && src.includes("peers.admit")) {
    applyRegistryV5(info, src);
    return;
  }
  assertIdentifiers(src, REQUIRED_IDENTIFIERS_REGISTRY, "dsh-host-authentication-token");
  const match = REGISTRY_TAIL_RE.exec(src);
  if (match === null) {
    throw new Error(
      `dsh@${version} 的 host-authentication-token provider 未命中预期尾段（authenticateApi/apiPeers）。\n` +
      `官方代码结构可能已变化，需更新本补丁（docker/patch/web-tokenless-patch.mjs）。未做任何修改。`
    );
  }
  const indent = match[1];
  const start = match.index;
  const end = match.index + match[0].length;
  const patched =
    src.slice(0, start) +
    `${indent}const id = auth.authenticateApi(request, secure);\n` +
    `${indent}if (id !== void 0) return apiPeers.get(id);\n` +
    registryBlock(indent) +
    src.slice(end);
  const count = patched.split(REGISTRY_COOKIE_SHORT_CIRCUIT).length - 1;
  if (count !== 1) {
    throw new Error(
      `补丁不变式校验失败：Cookie 短路行 \`${REGISTRY_COOKIE_SHORT_CIRCUIT}\` 出现 ${String(count)} 次（应为恰好 1 次）。未写入任何修改。`
    );
  }
  const scIndex = patched.indexOf(REGISTRY_COOKIE_SHORT_CIRCUIT);
  const markerIndex = patched.indexOf(MARKER_V4);
  if (markerIndex === -1 || scIndex > markerIndex) {
    throw new Error(`补丁不变式校验失败：Cookie 短路行必须在回环放行块（${MARKER_V4}）之前。未写入任何修改。`);
  }
  if (patched.split(MARKER_V4).length - 1 !== 1) {
    throw new Error(`${MARKER_V4} 出现次数不为 1。未写入任何修改。`);
  }
  snapshotAndWrite(target, patched);
  console.log(`[web-tokenless] 补丁已应用（v4 路径）: ${target}（dsh@${version}）`);
}

function applyRegistryV5(info, src) {
  const { target, version } = info;
  assertIdentifiers(src, REQUIRED_IDENTIFIERS_REGISTRY_V5, "dsh-host-authentication-token");
  const match = REGISTRY_TAIL_RE.exec(src);
  if (match === null) {
    throw new Error(
      `dsh@${version} 的 host-authentication-token provider 未命中预期尾段（authenticateApi/apiPeers）。\n` +
      `官方代码结构可能已变化，需更新本补丁（docker/patch/web-tokenless-patch.mjs）。未做任何修改。`
    );
  }
  const indent = match[1];
  const start = match.index;
  const end = match.index + match[0].length;
  let patched =
    src.slice(0, start) +
    `${indent}const id = auth.authenticateApi(request, secure);\n` +
    `${indent}if (id !== void 0) return apiPeers.get(id);\n` +
    registryBlockV5(indent) +
    src.slice(end);
  const count = patched.split(REGISTRY_V5_BROWSER_SHORT_CIRCUIT).length - 1;
  if (count !== 1) {
    throw new Error(
      `补丁不变式校验失败：浏览器 Cookie 短路行 \`${REGISTRY_V5_BROWSER_SHORT_CIRCUIT}\` 出现 ${String(count)} 次（应为恰好 1 次）。未写入任何修改。`
    );
  }
  const scIndex = patched.indexOf(REGISTRY_V5_BROWSER_SHORT_CIRCUIT);
  const markerIndex = patched.indexOf(MARKER_V5);
  if (markerIndex === -1 || scIndex > markerIndex) {
    throw new Error(`补丁不变式校验失败：浏览器 Cookie 短路行必须在回环放行块（${MARKER_V5}）之前。未写入任何修改。`);
  }
  if (patched.split(MARKER_V5).length - 1 !== 1) {
    throw new Error(`${MARKER_V5} 出现次数不为 1。未写入任何修改。`);
  }
  const apiPeersLine = "const apiPeers = /* @__PURE__ */ new Map();";
  if (patched.split(apiPeersLine).length - 1 !== 1) {
    throw new Error("补丁不变式校验失败：找不到唯一的 apiPeers 声明行，无法注入回环 peer。未做任何修改。");
  }
  const declRe = /^([ \t]*)const apiPeers = \/\* @__PURE__ \*\/ new Map\(\);/mu;
  const declFind = declRe.exec(patched);
  if (declFind === null) {
    throw new Error("补丁不变式校验失败：apiPeers 声明行缩进匹配失败。未做任何修改。");
  }
  const declIndent = declFind[1];
  patched = patched.replace(
    declFind[0],
    declFind[0] +
      "\n" + declIndent + "const dshNasLoopbackPeer = ctx.connection.createPeer({ principal: { kind: \"owner\" } });" +
      "\n" + declIndent + "ctx.effect(() => () => dshNasLoopbackPeer.dispose(), \"dsh-nas: loopback peer\");"
  );
  snapshotAndWrite(target, patched);
  console.log(`[web-tokenless] 补丁已应用（v5 路径）: ${target}（dsh@${version}）`);
}

function doApply(info) {
  const src = readFileSync(info.target, "utf8");
  const existing = MARKERS.find((m) => src.includes(m));
  if (existing !== undefined) {
    console.log(`[web-tokenless] 已打过补丁（幂等跳过，${existing.split("]")[0]}]）: ${info.target}`);
    return;
  }
  if (src.includes(V1_MARKER)) {
    throw new Error(
      `检测到 v1 旧版补丁残留（${info.target}）。无法原位升级：请先执行 restore 还原官方原版，再重新 apply。`
    );
  }
  if (info.kind === "registry") applyRegistry(info);
  else applyLegacy(info);
  console.log("[web-tokenless] 重启 dsh web 后生效；还原: node <本脚本> restore");
}

function doStatus() {
  let info;
  try {
    info = resolveTarget();
  } catch (error) {
    console.error(`[web-tokenless] ${error.message}`);
    process.exitCode = 1;
    return;
  }
  const src = readFileSync(info.target, "utf8");
  const marker = MARKERS.find((m) => src.includes(m));
  const state = marker === undefined ? "pristine (官方原版)" : `patched (${marker.split("]")[0]}] 已打补丁)`;
  console.log(`[web-tokenless] ${info.target}（${info.kind}，dsh@${info.version}）: ${state}`);
}

function doRestore() {
  const info = resolveTarget();
  const snapshot = `${info.target}.pristine`;
  if (!existsSync(snapshot)) {
    throw new Error(`找不到官方原版快照 ${snapshot}——请先 install 官方 dsh 或删除后重新安装，再执行 apply。`);
  }
  copyFileSync(snapshot, info.target);
  checkSyntax(info.target);
  console.log(`[web-tokenless] 已还原官方原版: ${info.target}（dsh@${info.version}）。重启 dsh web 后生效。`);
}

const cmd = process.argv[2] ?? "status";
try {
  if (cmd === "apply") {
    doApply(resolveTarget());
  } else if (cmd === "status") {
    doStatus();
  } else if (cmd === "restore") {
    doRestore();
  } else {
    console.error("用法: node web-tokenless-patch.mjs <apply|status|restore>   (环境变量: DSH_NPM_ROOT)");
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`[web-tokenless] ERROR: ${error.message}`);
  process.exitCode = 1;
}
