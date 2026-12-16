/**
 * 前端分片参数补丁（EdgeOne 请求体 / KV 限制）
 *
 * CloudFlare-ImgBed 前端默认按 16MB 分片、20MB 以下整包直传。
 * EdgeOne 适配需要改三处参数：
 *   1. 分片大小：普通渠道 4.5MB（实测边缘函数请求体上限约 5MB：4.9MB 200、5.8MB 545），
 *      分片请求数减少 5 倍，大幅缩短大文件上传与合并耗时；
 *      S3 渠道仍保持 900KB（S3 staged 模式要把分片数据暂存到 KV，单值上限 1MB）；
 *   2. 整包直传阈值 4.5MB：实测边缘函数请求体 4.9MB 可正常处理、5.8MB 返回 545。
 *      低于 4.5MB 的图片一次请求直传（不会再走分片、也不会出现「分块上传完成，正在合并文件」提示），
 *      只有超过 4.5MB 的大图才走分片。
 *
 * 运行：node scripts/patch-frontend-edgeone.mjs
 * 幂等：重复执行不会破坏文件。
 */
import { readFileSync, writeFileSync, readdirSync } from 'fs';
import { createHash } from 'crypto';
import { gzipSync } from 'zlib';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const JS_DIR = join(ROOT, 'frontend-dist', 'js');

// S3 分片需暂存 KV（单值上限 1MB），保持 900000 字节 ≈ 0.86MB
const S3_CHUNK_BYTES = '900000';
// 其它渠道分片大小：4.5MB，给 multipart 字段与请求体 5MB 上限留出余量
const CHUNK_BYTES = '4500000';
// 整包直传阈值（文件字节数）：4.5MB，实测请求体上限约 5MB，留出表单字段余量
const DIRECT_BYTES = '4500000';
// 分片并发数（上游为 3；EdgeOne 请求体上限 4.5MB/片，并发 6 让大文件更快传完）
const UPLOAD_CONCURRENCY = '6';

/**
 * 上游每次发版都会重算 chunk 哈希，文件名不固定，所以这里按内容定位：
 * 找同时含「discord 分片大小」和「整包直传阈值」的那个 chunk。
 * 未打过补丁时是 9437184 / 20971520；旧补丁是 900000 / 900000；当前补丁是 900000 / 4500000。
 */
function findBundle() {
    const raw = ['"discord"===o?9437184:16777216', 'const i=20971520;e.file.size>i'];
    const patched = [
        `"s3"===o?${S3_CHUNK_BYTES}:${CHUNK_BYTES}`,
        `"discord"===o?${S3_CHUNK_BYTES}:${S3_CHUNK_BYTES}`,
        `"discord"===o?${CHUNK_BYTES}:${CHUNK_BYTES}`,
        `const i=${DIRECT_BYTES};e.file.size>i`,
        'const i=900000;e.file.size>i',
    ];
    const hits = [];
    for (const name of readdirSync(JS_DIR)) {
        if (!name.endsWith('.js')) continue;
        const text = readFileSync(join(JS_DIR, name), 'utf8');
        const isRaw = raw.some((a) => text.includes(a));
        const isPatched = patched.some((a) => text.includes(a));
        if (isRaw || isPatched) hits.push({ file: join(JS_DIR, name), isRaw });
    }
    if (hits.length !== 1) {
        throw new Error(`无法唯一定位分片逻辑所在 chunk（命中 ${hits.length} 个：${hits.map((h) => h.file.split(/[\\/]/).pop()).join(', ')}）`);
    }
    return hits[0];
}

const bundle = findBundle();
const BUNDLE = bundle.file;
console.log(`bundle: ${BUNDLE.split(/[\\/]/).pop()}${bundle.isRaw ? '' : '（已打过补丁）'}`);

const PRELINK_OWNER_PATTERN = 'ownerName(){return this.configuredOwnerName||"Sanyue"},';
const PRELINK_TITLE_METHOD = 'titleHref(){return this.userConfig?.logoLink||""},';
const DUP_TITLE = PRELINK_TITLE_METHOD + PRELINK_TITLE_METHOD;

const REPLACEMENTS = [
    // 分片大小：discord 9MB / 其它 16MB -> S3 900KB（分片落 KV，单值上限 1MB），其它渠道 4.5MB
    ['"discord"===o?9437184:16777216', `"s3"===o?${S3_CHUNK_BYTES}:${CHUNK_BYTES}`],
    // 旧补丁迁移：分片 900KB（全渠道） -> S3 保持 900KB，其它渠道 4.5MB
    [`"discord"===o?${S3_CHUNK_BYTES}:${S3_CHUNK_BYTES}`, `"s3"===o?${S3_CHUNK_BYTES}:${CHUNK_BYTES}`],
    [`"discord"===o?${CHUNK_BYTES}:${CHUNK_BYTES}`, `"s3"===o?${S3_CHUNK_BYTES}:${CHUNK_BYTES}`],
    // 整包直传阈值：20MB -> 4.5MB（超过才走分片，实测 EdgeOne 请求体约 5MB 上限）
    ['const i=20971520;e.file.size>i', `const i=${DIRECT_BYTES};e.file.size>i`],
    // 旧补丁迁移：整包直传阈值 900KB -> 4.5MB
    ['const i=900000;e.file.size>i', `const i=${DIRECT_BYTES};e.file.size>i`],
    // 分片并发数：3 -> 6（固定数量的 worker 循环取下一片）
    ['const y=3,b=new Array(s).fill(0)', `const y=${UPLOAD_CONCURRENCY},b=new Array(s).fill(0)`],
    // 旧补丁迁移：分片并发 4 -> 6
    ['const y=4,b=new Array(s).fill(0)', `const y=${UPLOAD_CONCURRENCY},b=new Array(s).fill(0)`],
    // Logo 跳转：上游只有首页头部传了 useConfigLink，其余页面永远跳默认 GitHub。
    // 这里去掉 useConfigLink 限制，只要后台配置了 logoLink 就一律使用它。
    ['this.useConfigLink&&this.userConfig?.logoLink', 'this.userConfig?.logoLink'],
    // 首页中间「站名/作者名」链接：上游写死成 GitHub 仓库地址，这里改成读取后台
    // 配置的「Logo跳转链接」(logoLink)，未配置时回落到站点根路径。
    // 幂等：只在还没有 titleHref 时插一次
    [PRELINK_OWNER_PATTERN, PRELINK_OWNER_PATTERN + PRELINK_TITLE_METHOD],
    [
        '(0,l.Lk)("a",Oo,(0,n.v_)(d.ownerName),1)',
        '(0,l.Lk)("a",{class:"main-title",href:d.titleHref||"/",target:"_blank"},(0,n.v_)(d.ownerName),1)',
    ],
];

let source = readFileSync(BUNDLE, 'utf8');
let changed = 0;

// 历史上这个补丁重复插入过 titleHref，先收敛成一次，保证幂等
if (source.includes(DUP_TITLE)) {
    source = source.split(DUP_TITLE).join(PRELINK_TITLE_METHOD);
    changed += 1;
}

for (const [from, to] of REPLACEMENTS) {
    if (from === PRELINK_OWNER_PATTERN && source.includes(PRELINK_TITLE_METHOD)) {
        continue;
    }
    if (!source.includes(from)) {
        if (source.includes(to)) {
            console.log(`already patched: ${from.slice(0, 28)}…`);
            continue;
        }
        console.warn(`pattern not found (bundle changed?): ${from}`);
        continue;
    }
    source = source.split(from).join(to);
    changed += 1;
}

if (changed > 0) {
    writeFileSync(BUNDLE, source);
    console.log(`patched ${changed} pattern(s) in ${BUNDLE}`);
} else {
    console.log('nothing to patch');
}

// Logo 跳转补丁可能落在任意 chunk 里，这里全量扫一遍 frontend-dist/js。
{
    const JS_DIR = join(ROOT, 'frontend-dist', 'js');
    const LOGO_FROM = 'this.useConfigLink&&this.userConfig?.logoLink';
    const LOGO_TO = 'this.userConfig?.logoLink';
    let files = 0;
    for (const name of readdirSync(JS_DIR)) {
        if (!name.endsWith('.js')) continue;
        const file = join(JS_DIR, name);
        const text = readFileSync(file, 'utf8');
        if (!text.includes(LOGO_FROM)) continue;
        writeFileSync(file, text.split(LOGO_FROM).join(LOGO_TO));
        files += 1;
        console.log(`patched logo link in ${name}`);
    }
    if (files === 0) console.log('logo link patch: nothing to do');
}

// ---------------------------------------------------------------------------
// 上游更新提示脚本：每次上游发版都会整包换掉 frontend-dist，这里补回 script 标签，
// 并重新生成 index.html.gz（静态层优先返回 gz）。
// ---------------------------------------------------------------------------
const INDEX_HTML_PATH = join(ROOT, 'frontend-dist', 'index.html');
const INDEX_GZ_PATH = INDEX_HTML_PATH + '.gz';
const BADGE_TAG = '<script data-cfasync="false" defer="defer" src="/js/upstream-badge.js"></script>';

// ---------------------------------------------------------------------------
// 首页图片优化：原始背景图 2560x1440 1.8MB、深色背景 346KB、logo 2000x2000 182KB，
// 首屏需要几秒才能下完。frontend-dist/img 下已放好对应的 WebP 压缩图（内容哈希文件名），
// 这里把 JS chunk 里的图片引用原地替换过去（幂等）。
// ---------------------------------------------------------------------------
const IMAGE_REFS = [
    ['img/background-light.f17603bc.jpg', 'img/background-light.a7ba08f6.webp'],
    ['img/background.de27f549.jpg', 'img/background.2b5cad3e.webp'],
    ['img/logo.e8dbfa27.png', 'img/logo.231055ee.webp'],
];
{
    let touched = 0;
    for (const name of readdirSync(JS_DIR)) {
        if (!name.endsWith('.js')) continue;
        const file = join(JS_DIR, name);
        const text = readFileSync(file, 'utf8');
        const next = IMAGE_REFS.reduce((acc, [from, to]) => acc.split(from).join(to), text);
        if (next !== text) {
            writeFileSync(file, next);
            touched += 1;
        }
    }
    console.log(`image refs: ${touched ? `patched ${touched} js file(s)` : 'nothing to do'}`);
}

// ---------------------------------------------------------------------------
// 缓存失效（静态层对 js 设置为 max-age=31536000, immutable）：
// 本脚本是原地改 chunk 内容而不改文件名，浏览器会继续命中旧缓存、拿不到新的上传阈值逻辑。
// 这里用补丁后 JS 内容的短哈希作为版本号：
//   - 入口 app.<hash>.js 里 webpack 的异步 chunk 加载地址统一追加 ?v=<token>；
//   - index.html 引用入口脚本也加 ?v=<token>（index.html 本身 no-cache）。
// 静态层缓存键包含 query，版本变化后浏览器就会拉取新 JS。
// 计算 token 时先把已写入的 ?v=xxxxxxxx 归一化，保证重复执行 token 稳定。
// ---------------------------------------------------------------------------
function computeToken() {
    const hash = createHash('sha1');
    const names = readdirSync(JS_DIR).filter((n) => n.endsWith('.js')).sort();
    for (const name of names) {
        const text = readFileSync(join(JS_DIR, name), 'utf8').replace(/\?v=[0-9a-f]{8}/g, '?v=');
        hash.update(name);
        hash.update('\0');
        hash.update(text);
    }
    return hash.digest('hex').slice(0, 8);
}

// 首屏路由守卫依赖 /api/auth/sessionCheck（冷启动约 200~300ms），把它提前到 HTML 解析阶段发起，
// 再把 app.js 里的 axios 调用改为优先复用这个请求，守卫无需再等一次往返。
// 安全性：预取结果只消费一次；任何登录/登出请求发出前都作废预取，避免登录后守卫误用旧会话状态。
{
    const SESSION_CALL = 'l.A.get("/api/auth/sessionCheck",{withCredentials:!0})';
    const SESSION_RE = /l\.A\.get\("\/api\/auth\/sessionCheck",\{withCredentials:!0\}\)/g;
    const NEW_HOOK = '(function(){var b=window.__siteEntryBootstrap;if(b&&b.sessionCheck){var p=b.sessionCheck;b.sessionCheck=null;return p.then(function(d){return{data:d}})}return ' + SESSION_CALL + '})()';
    const AXIOS_CREATE = 'const n=o.A.create({baseURL:"/",withCredentials:!0});a.A=n';
    const AXIOS_PATCHED = 'const n=o.A.create({baseURL:"/",withCredentials:!0});n.interceptors.request.use(function(c){try{if(/\\/api\\/auth\\/(login|adminLogin|logout|resetAuth)/.test(c.url||"")){var b=window.__siteEntryBootstrap;if(b)b.sessionCheck=null}}catch(e){}return c});a.A=n';
    let touched = 0;
    for (const name of readdirSync(JS_DIR)) {
        if (!name.endsWith('.js')) continue;
        const file = join(JS_DIR, name);
        let text = readFileSync(file, 'utf8');
        const before = text;
        if (text.includes(SESSION_CALL) && !text.includes('if(b&&b.sessionCheck)')) {
            text = text.replace(SESSION_RE, NEW_HOOK);
        }
        if (text.includes(AXIOS_CREATE)) {
            text = text.replace(AXIOS_CREATE, AXIOS_PATCHED);
        }
        if (text !== before) {
            writeFileSync(file, text);
            touched += 1;
        }
    }
    console.log(`sessionCheck prefetch hook: ${touched ? `patched ${touched} js file(s)` : 'nothing to do'}`);
}

const TOKEN = computeToken();
{
    const html = readFileSync(INDEX_HTML_PATH, 'utf8');
    const appMatch = html.match(/src="\/js\/(app\.[0-9a-f]+\.js)(?:\?v=[0-9a-f]+)?"/);
    if (appMatch) {
        const appPath = join(JS_DIR, appMatch[1]);
        let app = readFileSync(appPath, 'utf8');
        const before = app;
        const chunkLoaderRe = /\[e\]\+"\.js(?:\?v=[0-9a-f]+)?"/g;
        if (chunkLoaderRe.test(app)) {
            app = app.replace(/\[e\]\+"\.js(?:\?v=[0-9a-f]+)?"/g, `[e]+".js?v=${TOKEN}"`);
        }
        if (app !== before) {
            writeFileSync(appPath, app);
            console.log(`cache-bust: chunk loader patched in ${appMatch[1]} (?v=${TOKEN})`);
        } else if (!app.includes(`?v=${TOKEN}`)) {
            console.warn('cache-bust: chunk loader pattern not found (bundle changed?)');
        } else {
            console.log(`cache-bust: chunk loader already at ?v=${TOKEN}`);
        }
        const appRe = new RegExp(`src="/js/${appMatch[1].replace(/\./g, '\\.')}(\\?v=[0-9a-f]+)?"`);
        const nextHtml = html.replace(appRe, `src="/js/${appMatch[1]}?v=${TOKEN}"`);
        if (nextHtml !== html) {
            writeFileSync(INDEX_HTML_PATH, nextHtml);
            console.log(`cache-bust: index.html entry -> ?v=${TOKEN}`);
        }

        // 首页首屏资源预加载：
        //   - sessionCheck 提前发起（并 hook 进 app.js 的路由守卫），省掉一次 200~300ms 往返；
        //   - 首页路由用到的 JS/CSS chunk（903/336/783 等）原本要等 app.js 执行、守卫放行后才下载，
        //     这里与入口 JS 并行拉取；
        //   - 壁纸背景按深浅色预加载，logo 所有页面预加载。
        const appNow = readFileSync(appPath, 'utf8');
        const chunkMapText = (kind) => {
            const marker = kind === 'js' ? '"js/"+e+"."+{' : '"css/"+e+"."+{';
            const i = appNow.indexOf(marker);
            if (i < 0) return null;
            const start = i + marker.length;
            const end = appNow.indexOf('}', start);
            return end < 0 ? null : appNow.slice(start, end);
        };
        const hashOf = (mapText, id) => {
            if (!mapText) return null;
            const m = mapText.match(new RegExp(`(?:^|,)${id}:"([0-9a-f]+)"`));
            return m ? m[1] : null;
        };
        const jsMap = chunkMapText('js');
        const cssMap = chunkMapText('css');
        const bgLight = '/img/' + IMAGE_REFS[0][1].replace(/^img\//, '');
        const bgDark = '/img/' + IMAGE_REFS[1][1].replace(/^img\//, '');
        const logo = '/img/' + IMAGE_REFS[2][1].replace(/^img\//, '');
        const extra = [];
        for (const id of ['903', '336', '783']) {
            const h = hashOf(jsMap, id);
            if (h) extra.push(`var s=document.createElement('link');s.rel='preload';s.as='script';s.href='/js/${id}.${h}.js?v=${TOKEN}';head.appendChild(s);`);
        }
        for (const id of ['173', '336', '783']) {
            const h = hashOf(cssMap, id);
            if (h) extra.push(`var c=document.createElement('link');c.rel='preload';c.as='style';c.href='/css/${id}.${h}.css';head.appendChild(c);`);
        }
        const preloadScript = `<script data-cfasync="false" id="entry-preload">(function(){try{var b=window.__siteEntryBootstrap=window.__siteEntryBootstrap||{};if(!b.sessionCheck){b.sessionCheck=fetch('/api/auth/sessionCheck',{credentials:'same-origin'}).then(function(r){return r.ok?r.json():Promise.reject(new Error('session '+r.status))});}if(b.sessionCheck){b.sessionCheck.then(function(d){if(d&&d.valid&&!b.channelsPrefetched){b.channelsPrefetched=1;fetch('/api/channels',{credentials:'same-origin'}).catch(function(){})}}).catch(function(){})}var head=document.head;var lg=document.createElement('link');lg.rel='preload';lg.as='image';lg.href='${logo}';head.appendChild(lg);var p=location.pathname;if(p==='/'||p==='/index.html'){var im=document.createElement('link');im.rel='preload';im.as='image';im.href=document.documentElement.classList.contains('dark')?'${bgDark}':'${bgLight}';head.appendChild(im);${extra.join('')}}}catch(e){}})();</script>`;
        const current = readFileSync(INDEX_HTML_PATH, 'utf8');
        const PRELOAD_RE = /<script data-cfasync="false" id="entry-preload">[\s\S]*?<\/script>/;
        if (current.includes('</head>')) {
            const cleaned = current.replace(PRELOAD_RE, '');
            // 放在 <head> 开头内联脚本之后、样式表之前：内联脚本要等前面的 CSS 加载完才会执行，
            // 提前到样式表前面，preload/预取才能在 HTML 解析一开始就发出（不再等 300ms 的 CSSOM）。
            const boot = cleaned.match(/<script data-cfasync="false">[\s\S]*?<\/script>/);
            let next;
            if (boot) {
                const at = boot.index + boot[0].length;
                next = cleaned.slice(0, at) + preloadScript + cleaned.slice(at);
            } else {
                next = cleaned.replace('</head>', () => `${preloadScript}</head>`);
            }
            if (next !== current) {
                writeFileSync(INDEX_HTML_PATH, next);
                console.log('index.html: 已写入首屏资源 preload（sessionCheck / 渠道 / logo / 背景壁纸 / 首页 chunk）');
            }
        } else {
            console.warn('index.html: 找不到 </head>，跳过 preload 注入');
        }
    } else {
        console.warn('cache-bust: app entry script not found in index.html');
    }
}

{
    const html = readFileSync(INDEX_HTML_PATH, 'utf8');
    if (!html.includes('/js/upstream-badge.js')) {
        if (!html.includes('</head>')) throw new Error('index.html 里找不到 </head>，无法插入更新提示脚本');
        writeFileSync(INDEX_HTML_PATH, html.replace('</head>', `${BADGE_TAG}</head>`));
        console.log('index.html: 已插入 upstream-badge 脚本');
    }
    const next = readFileSync(INDEX_HTML_PATH, 'utf8');
    writeFileSync(INDEX_GZ_PATH, gzipSync(Buffer.from(next, 'utf8'), { level: 9 }));
    console.log(`frontend-dist/index.html.gz 已重新生成 (${next.length} bytes)`);
}

// ---------------------------------------------------------------------------
// SPA 回退页：EdgeOne 静态层对不存在的路径（如 /dashboard、/adminLogin）返回 404，
// 而本项目的 catch-all 边缘函数会先接到这些请求。这里把构建好的 index.html 内联进
// 函数包，未命中业务路由的 GET 请求直接返回它，刷新后台页面就不会再 404。
// ---------------------------------------------------------------------------
const INDEX_HTML = INDEX_HTML_PATH;
const SPA_MODULE = join(ROOT, 'deploy', 'edgeone', 'spa-index.js');

try {
    const html = readFileSync(INDEX_HTML, 'utf8');
    const body = `// AUTO-GENERATED by scripts/patch-frontend-edgeone.mjs — 内容来自 frontend-dist/index.html\n`
        + `export const SPA_INDEX_HTML = ${JSON.stringify(html)};\n`;
    const prev = (() => {
        try { return readFileSync(SPA_MODULE, 'utf8'); } catch { return ''; }
    })();
    if (prev !== body) {
        writeFileSync(SPA_MODULE, body);
        console.log(`generated ${SPA_MODULE}`);
    } else {
        console.log('spa-index.js up to date');
    }
} catch (err) {
    console.warn(`skip spa-index generation: ${err.message}`);
}
