/*
 * workspace-sw.js — 把「用户授权的本地目录」映射成同源真实 URL 的 Service Worker。
 *
 * ## 为什么放在 h5 的 public 里（而不是编辑器自己的 public）
 *
 * SW 能拦到哪些页面，取决于页面的 URL 是否落在它的 **scope**（默认 = 脚本所在目录及其子目录）。
 * 本文件随 h5 部署后落在 `{base}/workspace-sw.js`，scope 即 `{base}/`，正好同时覆盖：
 *
 *     {base}/                     ← h5 自身（运行预览的 iframe 加载的就是它）
 *     {base}/editor/meta-editor/  ← meta-editor（注册方）
 *
 * 运行预览改成 iframe 嵌 h5 之后，真正发出资源请求的是 **iframe 里的 h5 页面**（SDK 跑在那），
 * 不是编辑器页面。唯有把 scope 抬到两者的共同上级，iframe 里的请求才会经过这里 —— 脚本留在
 * `editor/meta-editor/` 下就只能管编辑器自己。
 *
 * 编辑器侧用相对路径 `../../workspace-sw.js` 注册（dev 与生产两种 base 都成立），不传 scope
 * 参数（默认即脚本所在目录）。开发环境下 meta 的 dev server 会直接读本文件返回，故本地只维护
 * 这一份脚本，不会出现两份不一致。
 *
 * ## 它解决什么问题
 *
 * 浏览器里网页读不到磁盘路径，SDK 又只认 URL，所以编辑器原先只能把本地文件包成 blob URL
 * 塞给 SDK。但 blob URL 没有目录语义：相对的兄弟文件（点云分页、manifest 里的模块）拼不出
 * 地址，`.rad` 这种按 `rootUrl + '/page0.rad'` 分页请求的格式直接不可用。
 *
 * 这里让 SW 拦截形如
 *
 *     http://host/{base}/.../__workspace__/proj/models/a.glb
 *                                  ^^^^^^^^^^^^^^^ 固定前缀
 *                                                 ^^^^ 相对授权根的路径
 *
 * 的请求，用 IndexedDB 里存着的目录句柄读盘，返回一个**普通 HTTP 响应**。于是 `../`、
 * `baseUrl` 前缀拼接、Range 分块全都能按 http 的规则正常工作。
 *
 * ## 站点根口径的路径（网络优先兜底）
 *
 * SDK 有一批路径是「站点根口径」的，最典型的是 chunked 清单里的 `baseUrl`（形如
 * `/config/xxx/`）：SDK 对它做**纯字符串拼接**（`baseUrl + seg`，见 chunk-dimensions/*.ts），
 * 既不 resolve 也不管相对谁 —— 拼出来的地址就落在站点根，**不带 `__workspace__` 前缀**，
 * 本文件的 fetch 匹配不到 → 放行给网络；而站点根下并没有这份项目（dev 下那是编辑器的
 * dev server，生产下那是 h5 的产物），结果是一整片模块 404 或拿到 SPA 回落。
 *
 * 这不只影响 chunked：`config-manager.resolveUrl` 对 `/` 开头的路径同样按 `origin + path`
 * 处理，一样绕开前缀。
 *
 * 但语义上「站点根」正对应编辑器的「授权根」（assets-loader v2.40.0 的坐标系就是把这两个
 * 口径对齐的），所以这里补上缺失的翻译：**同源的资源型请求先走网络，拿不到真实资源时，
 * 再按同一路径去授权根下找**。于是 `baseUrl` 照旧写站点根口径也能读到项目文件 —— 不必改写
 * 任何配置数据，也不必为每种新出现的字段补一条改写规则。
 *
 * 「拿不到真实资源」的判定（避免误伤 h5 / 编辑器自身的资源）：
 * - 非 2xx（含 404），或
 * - 2xx 但 Content-Type 是 text/html —— 即服务器对未知路径的 SPA 回落
 * 另外只对**带已知资源扩展名**的路径生效（见 isAssetLikePath），API 与页面路由一律不碰。
 *
 * ## 与页面的契约
 *
 * - 目录句柄：复用 draft-storage 的 IndexedDB（库 `meta-editor-draft` / store `handles` /
 *   key `workspace-root`），与本文件顶部常量保持一致。SW 拿不到用户手势，**无法自己申请
 *   权限**，只能检查；未授权时返回 403 并 postMessage 通知页面去引导用户续期。
 * - 缓存失效：页面切换工作区后发 `{ type: 'workspace-changed' }`，本文件清掉内存里的句柄
 *   （连同下面「远程代理项目」的远程基址缓存）。
 *
 * ## 远程代理项目（本地优先覆盖远程）
 *
 * 编辑器还有一类项目形态：**入口是远程 meta 地址，本地目录只放改过的内容**。此时运行预览
 * 用的 sceneUrl 就是那个远程地址，于是 SDK 发出的请求全是跨源的 —— 本文件据此再补一层：
 *
 * - 授权目录里存在 `.meta-editor/remote.json`（结构 `{ version, remoteMetaUrl }`）时，
 *   记下 `remoteBase = new URL('.', remoteMetaUrl)`（= 远程 meta 所在目录，带尾斜杠）；
 * - 跨源请求的地址（忽略 query/hash）落在 `remoteBase` 之下时，取剩余路径段**先查授权目录**：
 *   读到就返回本地内容（覆盖远程），读不到就 `fetch(request)` 放行到远程；
 * - **meta 本体单列一条特例**：请求地址等于 `remoteMetaUrl` 时直接返回授权根下的 `meta.json`
 *   （页面侧的写盘约定），不按「同相对路径」去找 —— 远程文件名与本地文件名不一定同名
 *   （远程可能是 `.../proj_x/chinese-garden.json`），只靠同路径命中会漏掉 meta 本体，
 *   于是运行预览读到的是**改之前**的远程配置。
 *
 * 三条约定值得记下来：
 * 1. **本地优先，缺省放行**，所以「文件缺失」不算异常 —— 这类请求不打
 *    `workspace-file-missing`（否则远程资源每个都报一次，全是噪音）；
 * 2. 远程项目的本地 meta 固定是**授权根下的 `meta.json`**（页面侧 importFromRemoteUrl 写入）；
 *    其余被覆盖的文件按「相对 remoteBase 的同名路径」命中，故本地改动必须落在同名路径上；
 * 3. `../` 跳出 remoteBase、站点根口径的 `/xxx`、以及清单里写成绝对 URL 的 baseUrl，
 *    都不在 `remoteBase` 之下 → 不经本文件，直接走网络（只读远程）。
 *
 * 标记文件路径与字段名在页面侧 `schema/remote-project.ts` 里也有一份常量，
 * 两处必须一致。
 *
 * @changelog
 * | 版本   | 变更说明 |
 * | v1.0.0 | 远程代理项目支持：标记文件 → remoteBase，跨源请求按「本地优先、缺省放行」覆盖 |
 * | v1.1.0 | meta 本体特例：请求地址 === remoteMetaUrl 时返回授权根下的 meta.json（远程文件名与本地不同名时，原先会放行到远程 → 运行预览显示旧配置） |
 * /@changelog
 *
 * ## 为什么必须支持 Range
 *
 * spark 的 PagedSplats 用 `Range: bytes=<offset>-<offset+n-1>` 分块读 `.rad`，且**不校验
 * 响应是否为 206**、直接 `arrayBuffer()` 取内容。若这里忽略 Range 返回整文件，非首个分页
 * 就会读到错误偏移的数据 —— 表现是模型错乱而不是报错，极难排查。
 */

/** URL 前缀（与页面侧 workspace-sw.ts 的 toWorkspaceUrl 保持一致） */
const WORKSPACE_PREFIX = '/__workspace__/';

/**
 * 远程代理项目的标记文件（相对授权根的路径段）。
 *
 * ⚠️ 与页面侧 `schema/remote-project.ts` 的 `REMOTE_MARKER_PATH` 必须一致 ——
 * public 下的脚本不走模块系统，只能两边各写一份。
 */
const REMOTE_MARKER_SEGMENTS = ['.meta-editor', 'remote.json'];

/** 与 schema/draft-storage.ts 共用同一个 IndexedDB 库 */
const DB_NAME = 'meta-editor-draft';
const DB_VERSION = 1;
const HANDLE_STORE = 'handles';
const HANDLE_KEY = 'workspace-root';

/** 按扩展名给出 Content-Type；未列出的一律 octet-stream */
const MIME_BY_EXT = {
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.fbx': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.json': 'application/json',
  '.txt': 'text/plain;charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ktx2': 'image/ktx2',
  '.hdr': 'image/vnd.radiance',
  '.exr': 'image/x-exr',
  '.splat': 'application/octet-stream',
  '.ksplat': 'application/octet-stream',
  '.ply': 'application/octet-stream',
  '.spz': 'application/octet-stream',
  '.sog': 'application/octet-stream',
  // 流式点云：走 Range 分块读，类型不是关键，但给了便于排查
  '.rad': 'application/octet-stream',
  '.radc': 'application/octet-stream',
};

/** 内存里缓存的授权根句柄（undefined = 未加载，null = 已确认没有） */
let cachedRoot;
let rootLoaded = false;

/** 远程代理项目的远程基址缓存（'' = 非远程项目；与 cachedRoot 同时失效） */
let cachedRemoteBase = '';
/**
 * 远程 meta 本体的地址（标记文件里的 remoteMetaUrl 原文）。
 *
 * 为什么要单独留一份：远程文件名**不一定叫 meta.json**，而本地那份一定叫 meta.json（页面侧
 * importFromRemoteUrl 的写盘约定）。只靠「同相对路径」命中会漏掉 meta 本体本身 —— 于是运行
 * 预览加载的是远程那份（旧内容）。见 handleRemoteProjectRequest 的 meta 特例。
 */
let cachedRemoteMetaUrl = '';
let remoteBaseLoaded = false;

self.addEventListener('install', () => {
  // 不等旧页面卸载就接管，避免用户还要手动刷新两次
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (data && data.type === 'workspace-changed') {
    // 页面换了工作区：缓存的句柄已经不是那个目录了，必须丢掉重读（远程标记同理）
    cachedRoot = undefined;
    rootLoaded = false;
    cachedRemoteBase = '';
    cachedRemoteMetaUrl = '';
    remoteBaseLoaded = false;
  }
});

/** 从 IndexedDB 读取授权根句柄（带内存缓存） */
async function getWorkspaceRoot() {
  if (rootLoaded) return cachedRoot;
  rootLoaded = true;
  cachedRoot = null;
  try {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (!db.objectStoreNames.contains(HANDLE_STORE)) {
      db.close();
      return null;
    }
    const handle = await new Promise((resolve, reject) => {
      const tx = db.transaction(HANDLE_STORE, 'readonly');
      const req = tx.objectStore(HANDLE_STORE).get(HANDLE_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    cachedRoot = handle || null;
  } catch {
    cachedRoot = null;
  }
  return cachedRoot;
}

/**
 * 读取「远程代理项目」的远程基址（带内存缓存）。
 *
 * 读的是授权根下的 `.meta-editor/remote.json`（结构与约定见文件头）。任何异常
 * （没打开项目 / 没有该文件 / 内容坏掉 / 地址非法）都收敛成空串 = 「不是远程项目」，
 * 调用方据此原样放行给网络 —— 这一层绝不能因为标记文件有问题就阻断请求。
 */
async function getRemoteBase() {
  if (remoteBaseLoaded) return cachedRemoteBase;
  remoteBaseLoaded = true;
  cachedRemoteBase = '';
  cachedRemoteMetaUrl = '';
  const root = await getWorkspaceRoot();
  if (!root) return cachedRemoteBase;
  try {
    let cursor = root;
    for (let i = 0; i < REMOTE_MARKER_SEGMENTS.length - 1; i++) {
      cursor = await cursor.getDirectoryHandle(REMOTE_MARKER_SEGMENTS[i]);
    }
    const fileHandle = await cursor.getFileHandle(
      REMOTE_MARKER_SEGMENTS[REMOTE_MARKER_SEGMENTS.length - 1],
    );
    const text = await (await fileHandle.getFile()).text();
    const parsed = JSON.parse(text);
    const metaUrl = parsed && typeof parsed.remoteMetaUrl === 'string' ? parsed.remoteMetaUrl : '';
    if (metaUrl) {
      cachedRemoteMetaUrl = metaUrl;
      cachedRemoteBase = new URL('.', metaUrl).href;
    }
  } catch {
    cachedRemoteBase = '';
    cachedRemoteMetaUrl = '';
  }
  return cachedRemoteBase;
}

/** 逐级下钻到目标文件（与 assets-loader.readFileFromDirectory 同构） */
async function resolveFile(root, segments) {
  let cursor = root;
  for (let i = 0; i < segments.length - 1; i++) {
    cursor = await cursor.getDirectoryHandle(segments[i]);
  }
  const fileHandle = await cursor.getFileHandle(segments[segments.length - 1]);
  return fileHandle.getFile();
}

function extOf(name) {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot).toLowerCase() : '';
}

/**
 * 组装响应头。
 *
 * `Cross-Origin-Resource-Policy: same-origin` 是必需的：编辑器页面开了
 * `COEP: require-corp`，SW 造出来的同源响应若不带 CORP，会被当成跨源资源拒收。
 * `no-store` 同理重要 —— 磁盘文件随时可能被 map-editor 或用户改写，缓存住就会看到旧内容。
 */
function buildHeaders(name, extra, crossOrigin) {
  const headers = {
    'Content-Type': MIME_BY_EXT[extOf(name)] || 'application/octet-stream',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'no-store',
    'Accept-Ranges': 'bytes',
  };
  // 远程代理项目的覆盖响应是**替代一个跨源请求**的应答：CORP 必须放开，且要带上
  // ACAO —— 否则在开了 COEP / 走 CORS 校验的页面（h5 的运行预览 iframe）里会被拒收。
  if (crossOrigin) {
    headers['Cross-Origin-Resource-Policy'] = 'cross-origin';
    headers['Access-Control-Allow-Origin'] = '*';
  }
  if (extra) Object.assign(headers, extra);
  return headers;
}

/** 向所有受控页面广播一条消息（页面侧负责去重与展示） */
async function notifyClients(message) {
  const clients = await self.clients.matchAll({ type: 'window' });
  for (const client of clients) {
    client.postMessage(message);
  }
}

/** 通知页面：需要用户重新授权目录（SW 拿不到用户手势，自己没法申请权限） */
function notifyPermissionNeeded() {
  return notifyClients({ type: 'workspace-permission-needed' });
}

/** 解析 `Range: bytes=a-b`；返回 null 表示不是可处理的单段范围 */
function parseRange(value, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(value || '').trim());
  if (!match) return null;
  const hasStart = match[1] !== '';
  const hasEnd = match[2] !== '';
  if (!hasStart && !hasEnd) return null;
  let start;
  let end;
  if (hasStart) {
    start = Number(match[1]);
    end = hasEnd ? Number(match[2]) : size - 1;
  } else {
    // `bytes=-N`：最后 N 字节
    start = Math.max(0, size - Number(match[2]));
    end = size - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return null;
  return { start, end: Math.min(end, size - 1) };
}

/**
 * 从授权目录读文件并构造响应（含 Range / CORP / Content-Type）。
 *
 * 两个入口共用：`__workspace__` 前缀的直达请求（handleRequest）与站点根口径的兜底
 * （handleNetworkFirst）。后者拿到 null 时要**保留网络响应**，所以这里用 null 表达
 * 「授权目录里没有这个文件」，而不是直接构造 404。
 *
 * @param segments 相对授权根的路径段（已 decode，非空）
 * @param rangeHeader 原始 Range 请求头（无则 null）
 * @param opts.silentMissing 读不到文件时**不上报** `workspace-file-missing`（远程代理项目用：
 *        本地没有就该读远程，报出来全是噪音）
 * @param opts.crossOrigin 响应要能跨源被取用（放开 CORP + 带 ACAO，见 buildHeaders）
 * @returns 成功或权限不足时返回 Response；文件不存在返回 null
 */
async function buildWorkspaceResponse(segments, rangeHeader, opts) {
  const options = opts || {};
  const root = await getWorkspaceRoot();
  if (!root) return null;

  // 权限只在授予它的 origin 内有效；重载后会退回 prompt，而 SW 拿不到用户手势
  if (typeof root.queryPermission === 'function') {
    let state;
    try {
      state = await root.queryPermission({ mode: 'read' });
    } catch {
      state = 'granted';
    }
    if (state !== 'granted') {
      await notifyPermissionNeeded();
      return new Response('workspace permission required', { status: 403, headers: buildHeaders('') });
    }
  }

  let file;
  try {
    file = await resolveFile(root, segments);
  } catch {
    // 通知页面（它按路径去重后打印）—— 静默 404 会让「字段指向的文件不存在」变成
    // 难以定位的加载失败。远程代理项目的读取路径显式豁免（本地没有就该走远程）。
    if (!options.silentMissing) {
      void notifyClients({ type: 'workspace-file-missing', path: segments.join('/') });
    }
    return null;
  }

  const name = segments[segments.length - 1];
  if (rangeHeader) {
    const range = parseRange(rangeHeader, file.size);
    if (range) {
      // File.slice 是惰性的，不会把整个文件读进内存
      const slice = file.slice(range.start, range.end + 1);
      return new Response(slice, {
        status: 206,
        headers: buildHeaders(
          name,
          {
            'Content-Range': `bytes ${range.start}-${range.end}/${file.size}`,
            'Content-Length': String(range.end - range.start + 1),
          },
          options.crossOrigin,
        ),
      });
    }
    // 无法满足的范围：按规范回 416，并告知真实大小
    return new Response('range not satisfiable', {
      status: 416,
      headers: buildHeaders(name, { 'Content-Range': `bytes */${file.size}` }, options.crossOrigin),
    });
  }

  return new Response(file, {
    status: 200,
    headers: buildHeaders(name, { 'Content-Length': String(file.size) }, options.crossOrigin),
  });
}

/** `__workspace__` 前缀的直达请求：路径解析 + 直读授权目录（读不到即 404） */
async function handleRequest(request, url, prefixIndex) {
  // 前缀之后的路径即「相对授权根」的路径
  const encoded = url.pathname.slice(prefixIndex + WORKSPACE_PREFIX.length);
  let segments;
  try {
    segments = encoded.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    return new Response('bad path encoding', { status: 400, headers: buildHeaders('') });
  }
  if (segments.length === 0) {
    return new Response('empty workspace path', { status: 400, headers: buildHeaders('') });
  }
  // 未打开工作区时给出明确文案，与「文件不存在」区分开
  if (!(await getWorkspaceRoot())) {
    return new Response('workspace not opened', { status: 404, headers: buildHeaders('') });
  }

  const resp = await buildWorkspaceResponse(segments, request.headers.get('Range'));
  return (
    resp ?? new Response('file not found: ' + segments.join('/'), { status: 404, headers: buildHeaders('') })
  );
}

/** SPA 回落的特征：服务器对未知路径返回 index.html（2xx + text/html） */
function looksLikeHtml(response) {
  return (response.headers.get('Content-Type') || '').toLowerCase().includes('text/html');
}

/**
 * 是否值得走兜底：只认带**已知资源扩展名**的路径。
 *
 * 目的是把兜底面收窄到「SDK 会去加载的资源」，避免对 API、页面路由、Vite 内部路径等做
 * 无谓的磁盘查找 —— 那些在站点根下本来就有正常响应，也走不到兜底分支。
 */
function isAssetLikePath(pathname) {
  const name = pathname.slice(pathname.lastIndexOf('/') + 1);
  return MIME_BY_EXT[extOf(name)] !== undefined;
}

/**
 * 站点根口径路径的兜底：**网络优先，读不到真实资源时再落到授权目录**。
 *
 * 细节见文件头「站点根口径的路径」一节。之所以网络优先而不是直接读盘：站点根下的路径绝大
 * 多数是 h5 / 编辑器自己的真实资源（js、css、wasm、h5 的 `models/**`），先让它们正常通过；
 * 只有「服务器上其实没有」的那些（项目内的资产）才会落到这里。
 */
async function handleNetworkFirst(request, url) {
  let networkResponse = null;
  try {
    const resp = await fetch(request);
    // 真实资源：直接用，不碰授权目录（h5 自己的 models/character/** 就走这条）
    if (resp.ok && !looksLikeHtml(resp)) return resp;
    networkResponse = resp;
  } catch {
    // 网络异常：留给下面的兜底
  }

  let segments;
  try {
    segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    return networkResponse ?? new Response('bad path encoding', { status: 400, headers: buildHeaders('') });
  }
  if (segments.length === 0) {
    return networkResponse ?? new Response('', { status: 404, headers: buildHeaders('') });
  }

  const fromWorkspace = await buildWorkspaceResponse(segments, request.headers.get('Range'));
  return fromWorkspace ?? networkResponse ?? new Response('', { status: 404, headers: buildHeaders('') });
}

/**
 * 远程代理项目的请求：地址落在远程基址之下时，**本地有就返回本地，没有就放行到远程**。
 *
 * 见文件头「远程代理项目」一节。没有远程标记（绝大多数项目）时，本函数只是
 * `fetch(request)` 原样放行 —— 这也是跨源请求唯一被接管的原因：需要先异步读到远程基址，
 * 才知道该不该插手。
 */
async function handleRemoteProjectRequest(request, url) {
  // 这条分支接管的是**所有跨源 GET**（要读到远程基址才知道该不该插手），所以任何意外
  // 都必须降级为「原样放行」—— 不能因为我们这一层把本来好好的跨源请求弄失败。
  try {
    const base = await getRemoteBase();
    if (!base) return fetch(request);

    // 忽略 query / hash：SDK 常给配置地址挂缓存参数，不该因此错过本地覆盖
    const clean = url.href.split('#')[0].split('?')[0];
    const baseClean = base.split('#')[0].split('?')[0];
    if (!clean.startsWith(baseClean)) return fetch(request);

    // ① **meta 本体**：请求地址就是 remoteMetaUrl 时，本地那份才是当前内容。
    //
    // 为什么要单列（而不是靠下面的「同相对路径」命中）：本地那份固定叫 `meta.json`
    // （页面侧 importFromRemoteUrl 的写盘约定），而远程文件名可能完全不同 —— 例如远程是
    // `.../proj_x/chinese-garden.json`，按剩余路径段去找只会去找 `chinese-garden.json`，
    // 本地没有 → 放行到远程 → 运行预览加载的是**改之前**的配置（用户感知为「预览是旧数据」）。
    const metaClean = cachedRemoteMetaUrl.split('#')[0].split('?')[0];
    if (metaClean && clean === metaClean) {
      const localMeta = await buildWorkspaceResponse(['meta.json'], request.headers.get('Range'), {
        silentMissing: true,
        crossOrigin: true,
      });
      // 本地这份读不到（没授权 / 被删）→ 老实回远程，不假装有本地改动
      return localMeta ?? fetch(request);
    }

    const rest = clean.slice(baseClean.length);
    let segments;
    try {
      segments = rest.split('/').filter(Boolean).map(decodeURIComponent);
    } catch {
      return fetch(request);
    }
    if (segments.length === 0) return fetch(request);

    // silentMissing：本地缺这个文件是**正常**的（它本来就只在远程），不该上报缺失
    // crossOrigin：这条响应要替代一个跨源请求，必须能跨源取用（见 buildHeaders）
    const fromWorkspace = await buildWorkspaceResponse(segments, request.headers.get('Range'), {
      silentMissing: true,
      crossOrigin: true,
    });
    // 403（目录读权限失效）是有意保留的信号：远程项目下若静默降级到远程，用户会看到
    // 「像是生效了、其实本地改动全被忽略」的假象，比直接失败更难发现。
    return fromWorkspace ?? fetch(request);
  } catch {
    return fetch(request);
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // 跨源：只有「远程代理项目」需要处理，其余一律原样放行（见 handleRemoteProjectRequest）
  if (url.origin !== self.location.origin) {
    event.respondWith(handleRemoteProjectRequest(request, url));
    return;
  }

  const prefixIndex = url.pathname.indexOf(WORKSPACE_PREFIX);
  if (prefixIndex >= 0) {
    event.respondWith(handleRequest(request, url, prefixIndex));
    return;
  }

  // 站点根口径的资源路径：网络优先，读不到再落到授权目录（见 handleNetworkFirst）
  if (isAssetLikePath(url.pathname)) {
    event.respondWith(handleNetworkFirst(request, url));
  }
});
