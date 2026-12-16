/**
 * 短 TTL 配置内存缓存（EdgeOne 运行时 KV 单次读取延迟较高）
 *
 * 上传链路每个请求会多次读取同一批系统配置（security/upload/page/others/ai 等），
 * 原实现每次都直接打 KV，仅固定开销就有十几秒级 KV 往返。这里按「JSON 文本 + 3 秒 TTL」
 * 缓存在当前边缘函数实例内，并合并同一时刻的并发读取请求；后台保存设置后调用
 * invalidateConfigCache() 让当前实例立即失效，其余节点最多延迟 TTL。
 */

const DEFAULT_TTL_MS = 3000;

function store() {
  if (typeof globalThis === 'undefined') return new Map();
  if (!(globalThis.__imgbedConfigCache instanceof Map)) {
    globalThis.__imgbedConfigCache = new Map();
  }
  return globalThis.__imgbedConfigCache;
}

/**
 * 读取并缓存配置（缓存的是 JSON 字符串，每次返回新解析的对象，调用方可以安全修改）。
 */
export async function cachedConfigJson(name, loader, ttlMs = DEFAULT_TTL_MS) {
  const cache = store();
  const now = Date.now();
  let entry = cache.get(name);
  if (!entry || entry.expires <= now) {
    entry = { expires: now + ttlMs, promise: null, json: null };
    cache.set(name, entry);
  }
  if (entry.json !== null) return JSON.parse(entry.json);
  if (!entry.promise) {
    entry.promise = Promise.resolve()
      .then(loader)
      .then((value) => {
        entry.json = JSON.stringify(value === undefined ? null : value);
        entry.expires = Date.now() + ttlMs;
        entry.promise = null;
        return entry.json;
      })
      .catch((error) => {
        entry.promise = null;
        entry.expires = 0;
        throw error;
      });
  }
  const json = await entry.promise;
  return JSON.parse(json);
}

export function invalidateConfigCache(name = null) {
  const cache = store();
  if (name === null) {
    cache.clear();
    return;
  }
  cache.delete(name);
}
