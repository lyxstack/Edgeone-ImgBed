#!/usr/bin/env node
/**
 * CloudFlare-ImgBed (CF KV) → EdgeOne ImgBed (EdgeOne KV) 数据迁移脚本
 *
 * 迁移内容：
 *   1. 全部文件记录（KV 中的逐文件 key + metadata，以及分块文件的 value）
 *   2. 全部系统设置（manage@ 前缀的设置项，含管理员账号密码、上传渠道配置等）
 *   3. 迁移完成后自动重建索引（幂等；重复执行会覆盖同 ID 记录）
 *
 * 两种数据来源（二选一）：
 *   A. 直接从仍在运行的 CF 版后台拉取（推荐，免手工导出）：
 *      node scripts/migrate-cf-kv.mjs \
 *        --source-url https://你的CF图床域名 \
 *        --source-username 原后台管理员账号 --source-password 原后台密码 \
 *        --target-url https://你的EO图床域名 \
 *        --target-username EO后台账号 --target-password EO后台密码
 *
 *   B. 使用 CF 版后台「系统状态 → 数据备份」导出的 JSON：
 *      node scripts/migrate-cf-kv.mjs --dump ./imgbed_backup_2026-12-16.json \
 *        --target-url https://你的EO图床域名 \
 *        --target-username EO后台账号 --target-password EO后台密码
 *
 * 常用参数：
 *   --chunk <n>          每批上传的文件条数（默认 50，与官方恢复逻辑一致）
 *   --max-bytes <n>      单次请求体字节上限（默认 700000，低于 Edge Functions 的 1MB 限制）
 *   --save-dump <path>   拉取源站数据后额外保存一份备份 JSON（强烈建议）
 *   --skip-settings      不导入系统设置（仅迁移文件记录）
 *   --force              目标站已有数据时仍然继续（会覆盖同 ID 记录，并清理旧索引中多余的记录）
 *   --dry-run            只读取/统计，不向目标站写入任何数据
 *
 * 说明：
 *   - 目标站（EO 版）刚部署、KV 为空时，后台管理员未配置，脚本用任意账号密码即可登录；
 *     如果你在 EO 项目里配置了 BASIC_USER / BASIC_PASS，请传入对应值。
 *   - 导入设置后，管理员账号密码会变成原 CF 后台的那一套，请用原账号密码重新登录。
 *   - 图片文件本体存放在上传渠道（Telegram / Discord / S3 等）中，不经过 KV；
 *     只要设置项里的渠道凭据有效，迁移后旧图片直链即可继续访问。
 *   - 仅支持 Node.js 18+（需要内置 fetch / crypto）。
 */

import fs from 'node:fs';
import crypto from 'node:crypto';

const DEFAULT_CHUNK = 50;
const DEFAULT_MAX_BYTES = 700 * 1024;
const REQUEST_TIMEOUT_MS = 60_000;

function parseArgs(argv) {
  const out = {
    chunk: DEFAULT_CHUNK,
    maxBytes: DEFAULT_MAX_BYTES,
    dryRun: false,
    force: false,
    skipSettings: false,
    saveDump: '',
    dump: '',
    sourceUrl: '',
    sourceUsername: '',
    sourcePassword: '',
    targetUrl: '',
    targetUsername: '',
    targetPassword: '',
  };
  const map = {
    '--dump': 'dump',
    '--save-dump': 'saveDump',
    '--source-url': 'sourceUrl',
    '--source-username': 'sourceUsername',
    '--source-password': 'sourcePassword',
    '--target-url': 'targetUrl',
    '--target-username': 'targetUsername',
    '--target-password': 'targetPassword',
    '--chunk': 'chunk',
    '--max-bytes': 'maxBytes',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--force') out.force = true;
    else if (a === '--skip-settings') out.skipSettings = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (map[a]) {
      const key = map[a];
      const value = argv[++i];
      if (value === undefined) throw new Error(`参数 ${a} 缺少取值`);
      out[key] = key === 'chunk' || key === 'maxBytes' ? Number(value) : value;
    } else {
      throw new Error(`未知参数: ${a}（使用 --help 查看用法）`);
    }
  }
  out.chunk = Math.max(1, Math.min(Number(out.chunk) || DEFAULT_CHUNK, 200));
  out.maxBytes = Math.max(50_000, Math.min(Number(out.maxBytes) || DEFAULT_MAX_BYTES, 900_000));
  out.sourceUrl = String(out.sourceUrl || '').replace(/\/+$/, '');
  out.targetUrl = String(out.targetUrl || '').replace(/\/+$/, '');
  return out;
}

function printHelp() {
  console.log(`CloudFlare-ImgBed (CF KV) → EdgeOne ImgBed (EdgeOne KV) 迁移工具

用法：
  node scripts/migrate-cf-kv.mjs --source-url <CF站点> --source-username <账号> --source-password <密码> \\
       --target-url <EO站点> --target-username <账号> --target-password <密码>
  node scripts/migrate-cf-kv.mjs --dump <备份.json> --target-url <EO站点> [--target-username <账号> --target-password <密码>]

可选：
  --save-dump <path>   从源站拉取后保存一份标准备份 JSON
  --skip-settings      不导入系统设置（仅迁移文件记录与索引）
  --chunk <n>          每批文件条数（默认 50）
  --max-bytes <n>      单批请求体字节上限（默认 700000）
  --force              目标站已有数据时强制继续
  --dry-run            只读取统计，不写入目标站`);
}

function isHttpUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function pickCookie(res) {
  const raw = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter(Boolean);
  return raw.map((c) => c.split(';')[0].trim()).filter(Boolean).join('; ');
}

async function requestJson(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // 非 JSON 响应（例如网关错误页）
    }
    return { res, text, json };
  } finally {
    clearTimeout(timer);
  }
}

async function login(baseUrl, username, password, label) {
  const { res, text, json } = await requestJson(`${baseUrl}/api/auth/adminLogin`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) {
    throw new Error(`${label} 登录失败（HTTP ${res.status}）：${json?.error || text.slice(0, 200)}`);
  }
  const cookie = pickCookie(res);
  if (!cookie) throw new Error(`${label} 登录成功但没有返回会话 Cookie`);
  return cookie;
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function normalizeDump(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('备份内容不是有效 JSON 对象');
  const data = raw.data || raw;
  const filesRaw = data.files;
  const settingsRaw = data.settings || {};
  if (!filesRaw || typeof filesRaw !== 'object') {
    throw new Error('备份里没有 data.files，请确认这是 ImgBed 后台导出的备份文件');
  }

  const files = {};
  if (Array.isArray(filesRaw)) {
    for (const item of filesRaw) {
      if (!item || typeof item !== 'object') continue;
      const id = item.id ?? item.name;
      if (typeof id !== 'string' || !id) continue;
      files[id] = { metadata: item.metadata ?? item.value?.metadata ?? {}, value: item.value ?? null };
    }
  } else {
    for (const [id, item] of Object.entries(filesRaw)) {
      if (!id) continue;
      if (item && typeof item === 'object' && ('metadata' in item || 'value' in item)) {
        files[id] = { metadata: item.metadata ?? {}, value: item.value ?? null };
      } else {
        // 容错：直接把 metadata 对象平铺在 value 上的情况
        files[id] = { metadata: item || {}, value: null };
      }
    }
  }

  // 只保留有 metadata 的条目（与官方恢复逻辑一致）
  const validFiles = {};
  let skipped = 0;
  for (const [id, item] of Object.entries(files)) {
    if (!item || typeof item.metadata !== 'object' || item.metadata === null || Array.isArray(item.metadata)) {
      skipped += 1;
      continue;
    }
    validFiles[id] = { metadata: item.metadata, ...(item.value ? { value: item.value } : {}) };
  }

  const settings = {};
  for (const [key, value] of Object.entries(settingsRaw)) {
    if (value === undefined) continue;
    settings[key] = value;
  }

  return {
    version: raw.version || '',
    timestamp: raw.timestamp || Date.now(),
    fileCount: Object.keys(validFiles).length,
    skipped,
    files: validFiles,
    settings,
  };
}

async function pullFromSource(opts) {
  const src = opts.sourceUrl;
  console.log(`[源站] 登录 ${src} ...`);
  const cookie = await login(src, opts.sourceUsername, opts.sourcePassword, 'CF 源站');

  console.log('[源站] 拉取系统设置 ...');
  const setRes = await requestJson(`${src}/api/manage/batch/settings`, { headers: { cookie } });
  if (!setRes.res.ok || !setRes.json?.success) {
    throw new Error(`读取源站设置失败（HTTP ${setRes.res.status}）：${setRes.json?.error || setRes.text.slice(0, 200)}`);
  }
  const settings = setRes.json.settings || {};

  console.log('[源站] 分页拉取文件记录（每页最多 1000 条）...');
  const files = {};
  let cursor = null;
  let pages = 0;
  do {
    const query = new URLSearchParams({ limit: '1000', includeValue: 'true' });
    if (cursor) query.set('cursor', cursor);
    const pageRes = await requestJson(`${src}/api/manage/batch/list?${query}`, { headers: { cookie } });
    if (!pageRes.res.ok || !pageRes.json?.success) {
      throw new Error(`读取源站文件列表失败（HTTP ${pageRes.res.status}）：${pageRes.json?.error || pageRes.text.slice(0, 200)}`);
    }
    const records = pageRes.json.records || [];
    for (const r of records) {
      if (!r || typeof r.id !== 'string' || !r.id) continue;
      files[r.id] = { metadata: r.metadata || {}, ...(r.value ? { value: r.value } : {}) };
    }
    pages += 1;
    cursor = pageRes.json.nextCursor || null;
    process.stdout.write(`\r[源站] 已拉取 ${Object.keys(files).length} 条记录（第 ${pages} 页）...`);
  } while (cursor);
  process.stdout.write('\n');

  return {
    version: '',
    timestamp: Date.now(),
    data: {
      fileCount: Object.keys(files).length,
      files,
      settings,
    },
  };
}

/** 按条数与请求体字节上限双重切批（JSON 序列化后的真实字节数） */
function buildBatches(entries, maxItems, maxBytes) {
  const batches = [];
  let current = [];
  let currentBytes = 2; // {}
  for (const entry of entries) {
    const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 2;
    if (current.length > 0 && (current.length >= maxItems || currentBytes + entryBytes > maxBytes)) {
      batches.push(current);
      current = [];
      currentBytes = 2;
    }
    current.push(entry);
    currentBytes += entryBytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

async function postWithRetry(url, cookie, payload, label, retries = 3) {
  const body = JSON.stringify(payload);
  let lastError = null;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      const { res, text, json } = await requestJson(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body,
      });
      if (res.ok && json?.success) {
        if (json.failedCount && json.failedCount > 0) {
          const detail = (json.errors || []).map((e) => `${e.key}: ${e.error}`).join('; ');
          throw new Error(`${label} 有 ${json.failedCount} 条写入失败：${detail || '未知原因'}`);
        }
        return json;
      }
      // 4xx 一般不是瞬时故障，直接失败
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        throw new Error(`${label} 失败（HTTP ${res.status}）：${json?.error || text.slice(0, 300)}`);
      }
      lastError = new Error(`${label} 失败（HTTP ${res.status}）：${json?.error || text.slice(0, 300)}`);
    } catch (error) {
      lastError = error;
      if (/HTTP 4(?!08|29)\d\d/.test(String(error?.message))) throw error;
    }
    if (attempt < retries) {
      const wait = 800 * attempt;
      console.warn(`\n[重试] ${label} 第 ${attempt} 次失败：${lastError.message}，${wait}ms 后重试...`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw lastError;
}

async function checkTargetState(targetUrl, cookie) {
  const settingsRes = await requestJson(`${targetUrl}/api/manage/batch/settings`, { headers: { cookie } });
  const settingsCount = settingsRes.json?.success ? Object.keys(settingsRes.json.settings || {}).length : 0;
  const listRes = await requestJson(`${targetUrl}/api/manage/batch/list?limit=1`, { headers: { cookie } });
  const fileCount = listRes.json?.success ? (listRes.json.records || []).length : 0;
  return { settingsCount, fileCount };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  if (!opts.targetUrl || !isHttpUrl(opts.targetUrl)) {
    throw new Error('缺少有效的 --target-url（EO 图床访问地址，例如 https://xxx.edgeone.app 或自定义域名）');
  }

  // ---------- 1. 取得备份数据 ----------
  let rawDump;
  if (opts.dump) {
    if (!fs.existsSync(opts.dump)) throw new Error(`备份文件不存在：${opts.dump}`);
    console.log(`[数据] 读取备份文件 ${opts.dump}`);
    rawDump = JSON.parse(fs.readFileSync(opts.dump, 'utf8'));
  } else if (opts.sourceUrl) {
    if (!isHttpUrl(opts.sourceUrl)) throw new Error('--source-url 不是有效的 http(s) 地址');
    if (!opts.sourceUsername && !opts.sourcePassword) {
      console.warn('[提示] 未提供 --source-username / --source-password，将尝试匿名登录源站（仅当源站未配置管理员账号时可行）');
    }
    rawDump = await pullFromSource(opts);
  } else {
    throw new Error('需要 --source-url 或 --dump 之一作为数据来源');
  }

  const dump = normalizeDump(rawDump);
  console.log(`[数据] 文件记录 ${dump.fileCount} 条${dump.skipped ? `（跳过无效 ${dump.skipped} 条）` : ''}，设置项 ${Object.keys(dump.settings).length} 个，来源版本 ${dump.version || '未知'}`);

  if (opts.saveDump) {
    const out = {
      timestamp: dump.timestamp,
      version: dump.version,
      data: { fileCount: dump.fileCount, files: dump.files, settings: dump.settings },
    };
    fs.writeFileSync(opts.saveDump, JSON.stringify(out, null, 2));
    console.log(`[数据] 已保存备份到 ${opts.saveDump}`);
  }

  if (opts.dryRun) {
    console.log('[dry-run] 未向目标站写入任何数据。');
    return;
  }

  // ---------- 2. 登录目标站 ----------
  console.log(`[目标] 登录 ${opts.targetUrl} ...`);
  const cookie = await login(
    opts.targetUrl,
    opts.targetUsername || 'admin',
    opts.targetPassword || 'admin',
    'EO 目标站',
  );

  const state = await checkTargetState(opts.targetUrl, cookie);
  if ((state.fileCount > 0 || state.settingsCount > 0) && !opts.force) {
    throw new Error(
      `目标站已有数据（文件记录约 ${state.fileCount} 条，设置项 ${state.settingsCount} 个）。` +
      '为避免覆盖，已停止。确认要覆盖导入请追加 --force',
    );
  }

  // ---------- 3. 恢复文件记录 ----------
  const fileEntries = Object.entries(dump.files);
  const fileBatches = buildBatches(fileEntries, opts.chunk, opts.maxBytes);
  console.log(`[导入] 开始写入文件记录：${fileEntries.length} 条 / ${fileBatches.length} 批`);
  let restoredFiles = 0;
  for (let i = 0; i < fileBatches.length; i += 1) {
    const data = Object.fromEntries(fileBatches[i]);
    const result = await postWithRetry(
      `${opts.targetUrl}/api/manage/batch/restore/chunk`,
      cookie,
      { type: 'files', data },
      `文件批次 ${i + 1}/${fileBatches.length}`,
    );
    restoredFiles += result.restoredCount ?? fileBatches[i].length;
    process.stdout.write(`\r[导入] 文件记录 ${i + 1}/${fileBatches.length} 批，累计 ${restoredFiles}/${fileEntries.length} 条`);
  }
  process.stdout.write('\n');

  // ---------- 4. 恢复系统设置（同时触发索引收尾） ----------
  const settingEntries = opts.skipSettings ? [] : Object.entries(dump.settings);
  const settingBatches = buildBatches(settingEntries, opts.chunk, opts.maxBytes);
  // 即使没有设置项，也要发送一次空的 settings 分块，触发 EdgeOne 版的索引收尾逻辑
  if (settingBatches.length === 0) settingBatches.push([]);
  console.log(`[导入] 开始写入系统设置：${settingEntries.length} 项`);
  let restoredSettings = 0;
  let lastResult = null;
  for (let i = 0; i < settingBatches.length; i += 1) {
    const data = Object.fromEntries(settingBatches[i]);
    const result = await postWithRetry(
      `${opts.targetUrl}/api/manage/batch/restore/chunk`,
      cookie,
      { type: 'settings', data },
      `设置批次 ${i + 1}/${settingBatches.length}`,
    );
    restoredSettings += result.restoredCount ?? settingBatches[i].length;
    lastResult = result;
  }
  console.log(`[导入] 设置写入完成：${restoredSettings} 项` + (lastResult?.importedCount !== undefined
    ? `；索引收尾：纳入 ${lastResult.importedCount} 条，清理旧残留 ${lastResult.deletedStaleCount ?? 0} 条`
    : ''));

  // ---------- 5. 校验 ----------
  try {
    const verify = await requestJson(`${opts.targetUrl}/api/manage/list?start=0&count=1`, { headers: { cookie } });
    if (verify.res.ok && verify.json && verify.json.totalCount !== undefined) {
      console.log(`[校验] 后台列表接口返回：共 ${verify.json.totalCount} 条记录`);
    } else {
      console.warn(`[校验] 列表接口返回异常（HTTP ${verify.res.status}）：${verify.text.slice(0, 200)}`);
    }
    const idx = await requestJson(`${opts.targetUrl}/api/manage/batch/list?limit=1`, { headers: { cookie } });
    if (idx.json?.success) {
      console.log(`[校验] 目标站可读取文件记录 ${(idx.json.records || []).length} 条（抽样 1 条）`);
    }
  } catch (error) {
    console.warn(`[校验] 校验请求失败：${error.message}`);
  }

  console.log('\n迁移完成。');
  if (!opts.skipSettings && settingEntries.length > 0) {
    console.log('注意：管理员账号密码与系统设置已替换为 CF 源站的配置，请使用原 CF 后台账号密码重新登录 EO 站点。');
  }
  console.log('建议下一步：打开 EO 后台文件列表确认记录数与旧站一致 → 打开一条旧图片直链确认能正常显示 → 上传一张新图片验证写入。');
}

main().catch((error) => {
  console.error(`\n迁移失败：${error.message}`);
  process.exitCode = 1;
});
