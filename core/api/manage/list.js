import {
    readIndex, mergeOperationsToIndex, deleteAllOperations, rebuildIndex,
    getIndexInfo, getIndexStorageStats, mergePendingOperationsBatch
} from '../../utils/indexManager.js';
import { getDatabase } from '../../utils/databaseAdapter.js';
import { createMetadataViewContext, serializeFileRecordForManagement } from '../../utils/metadata/metadataView.js';
import { maybeCleanupExpiredFiles } from '../../utils/fileExpiryService.js';

// CORS 跨域响应头
const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
};

export async function handle(context) {
    const { request, waitUntil } = context;
    const url = new URL(request.url);

    // 管理端打开文件列表时顺带清理一批到期文件（Pages 没有定时任务，依靠它和手动清理）
    maybeCleanupExpiredFiles(context);

    // 解析查询参数
    let start = parseInt(url.searchParams.get('start'), 10) || 0;
    let count = parseInt(url.searchParams.get('count'), 10) || 50;
    let sum = url.searchParams.get('sum') === 'true';
    let recursive = url.searchParams.get('recursive') === 'true';
    let dir = url.searchParams.get('dir') || '';
    let search = url.searchParams.get('search') || '';
    let channel = url.searchParams.get('channel') || '';
    let listType = url.searchParams.get('listType') || '';
    let accessStatus = url.searchParams.get('accessStatus') || '';
    let action = url.searchParams.get('action') || '';
    let includeTags = url.searchParams.get('includeTags') || '';
    let excludeTags = url.searchParams.get('excludeTags') || '';
    let label = url.searchParams.get('label') || '';
    let fileType = url.searchParams.get('fileType') || '';
    let channelName = url.searchParams.get('channelName') || '';

    // 处理搜索关键字
    if (search) {
        search = decodeURIComponent(search).trim();
    }

    // 处理标签参数
    const includeTagsArray = includeTags ? includeTags.split(',').map(t => t.trim()).filter(t => t) : [];
    const excludeTagsArray = excludeTags ? excludeTags.split(',').map(t => t.trim()).filter(t => t) : [];

    // 处理筛选参数（支持逗号分隔的多选）
    const listTypeArray = listType ? listType.split(',').map(t => t.trim()).filter(t => t) : [];
    const accessStatusArray = accessStatus ? accessStatus.split(',').map(t => t.trim()).filter(t => t) : [];
    const labelArray = label ? label.split(',').map(t => t.trim()).filter(t => t) : [];
    const fileTypeArray = fileType ? fileType.split(',').map(t => t.trim()).filter(t => t) : [];
    const channelArray = channel ? channel.split(',').map(t => t.trim()).filter(t => t) : [];
    const channelNameArray = channelName ? channelName.split(',').map(t => t.trim()).filter(t => t) : [];

    // 处理目录参数
    if (dir) {
        // 路径安全处理：防止路径穿越
        dir = dir.replace(/\.\./g, '_').replace(/\\/g, '/').replace(/\/{2,}/g, '/');
    }
    if (dir.startsWith('/')) {
        dir = dir.substring(1);
    }
    if (dir && !dir.endsWith('/')) {
        dir += '/';
    }

    try {
        // 特殊操作：重建索引
        if (action === 'rebuild') {
            waitUntil(rebuildIndex(context, (processed) => {
                console.log(`Rebuilt ${processed} files...`);
            }));

            return new Response('Index rebuilt asynchronously', {
                headers: { "Content-Type": "text/plain", ...corsHeaders }
            });
        }

        // 特殊操作：合并挂起的原子操作到索引
        if (action === 'merge-operations') {
            waitUntil(mergeOperationsToIndex(context));

            return new Response('Operations merged into index asynchronously', {
                headers: { "Content-Type": "text/plain", ...corsHeaders }
            });
        }

        // 特殊操作：清除所有原子操作
        if (action === 'delete-operations') {
            waitUntil(deleteAllOperations(context));

            return new Response('All operations deleted asynchronously', {
                headers: { "Content-Type": "text/plain", ...corsHeaders }
            });
        }

        // 特殊操作：获取索引存储信息
        if (action === 'index-storage-stats') {
            const stats = await getIndexStorageStats(context);
            return new Response(JSON.stringify(stats), {
                headers: { "Content-Type": "application/json", ...corsHeaders }
            });
        }

        // 维护：分批清空索引操作日志（索引已由外部按实时记录重建后使用）
        if (action === 'purge-ops') {
            const db = getDatabase(context.env);
            const prefix = 'manage@index@operation_';
            const names = [];
            let cursor = null;
            while (true) {
                const listed = await db.list({ prefix, limit: 1000, cursor, keysOnly: true });
                for (const item of listed.keys || []) {
                    if (item.name && item.name.startsWith(prefix)) names.push(item.name);
                }
                const next = listed.cursor;
                if (!next || next === cursor || listed.list_complete !== false) break;
                cursor = next;
            }
            const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit'), 10) || 80, 1), 90);
            const batch = names.slice(0, limit);
            const CONC = 20;
            for (let i = 0; i < batch.length; i += CONC) {
                await Promise.all(batch.slice(i, i + CONC).map(name => db.delete(name, { onlyData: true }).catch(() => {})));
            }
            return new Response(JSON.stringify({ success: true, total: names.length, deleted: batch.length, remaining: names.length - batch.length }), {
                headers: { "Content-Type": "application/json", ...corsHeaders }
            });
        }

        // EdgeOne 运行时：分批把挂起操作合并进索引快照（避免一次叠加过多导致 545）
        if (action === 'merge-batch') {
            const limit = parseInt(url.searchParams.get('limit'), 10) || 150;
            const res = await mergePendingOperationsBatch(context, { limit });
            return new Response(JSON.stringify(res), {
                headers: { "Content-Type": "application/json", ...corsHeaders }
            });
        }

        // 临时诊断：分段测量索引读取耗时（排查 545 后移除）
        if (action === 'dbg') {
            const db = getDatabase(context.env);
            const mode = url.searchParams.get('mode') || 'seq';
            if (mode === 'ops') {
                const kv = context.env.img_url;
                const raw = kv.raw || kv;
                const s = Date.now();
                const all = [];
                let cursor;
                let pages = 0;
                while (pages < 200) {
                    const r = await raw.list({ prefix: 'manage_0040xindex_0040xoperation_u', limit: 256, ...(cursor ? { cursor } : {}) });
                    for (const k of (r.keys || [])) all.push(k.key);
                    pages++;
                    if (r.complete !== false || !r.cursor) break;
                    cursor = r.cursor;
                }
                all.sort();
                const sampleKeys = [all[0], all[Math.floor(all.length / 2)], all[all.length - 1]].filter(Boolean);
                const samples = [];
                for (const k of sampleKeys) {
                    const op = await db.get(k.slice(0));
                    let parsed = null;
                    try { parsed = JSON.parse(op); } catch (e) {}
                    samples.push({ k, type: parsed?.type, ts: parsed?.timestamp, dataId: parsed?.data?.id || parsed?.data?.fileId || null });
                }
                return new Response(JSON.stringify({ t: Date.now() - s, count: all.length, pages, first: all[0], last: all[all.length - 1], samples }), {
                    headers: { "Content-Type": "application/json", ...corsHeaders }
                });
            }
            if (mode === 'eff') {
                const s = Date.now();
                const idx = await readIndex(context, { count: 1 });
                return new Response(JSON.stringify({ t: Date.now() - s, success: idx.success, totalCount: idx.totalCount, returned: idx.files?.length, sample: idx.files?.[0]?.id }), {
                    headers: { "Content-Type": "application/json", ...corsHeaders }
                });
            }
            const n = parseInt(url.searchParams.get('n'), 10) || 2;
            const t0 = Date.now();
            const metaStr = await db.get('manage@index@meta');
            const tMeta = Date.now() - t0;
            const meta = metaStr ? JSON.parse(metaStr) : null;
            const total = meta?.chunkCount || 0;
            const rows = [];
            if (mode === 'seq') {
                for (let i = 0; i < Math.min(n, total); i++) {
                    const s = Date.now();
                    const str = await db.get('manage@index_' + i);
                    const tGet = Date.now() - s;
                    const p = Date.now();
                    let len = 0;
                    try { len = JSON.parse(str).length; } catch (e) { len = -1; }
                    rows.push({ i, tGet, tParse: Date.now() - p, bytes: str ? str.length : 0, len });
                }
            } else {
                const s = Date.now();
                const list = [];
                for (let i = 0; i < total; i++) list.push(i);
                const results = await Promise.all(list.map(async (i) => {
                    const ss = Date.now();
                    const str = await db.get('manage@index_' + i);
                    return { i, tGet: Date.now() - ss, bytes: str ? str.length : 0, str };
                }));
                const tAllGet = Date.now() - s;
                const p = Date.now();
                let totalLen = 0;
                for (const r of results) {
                    try { totalLen += JSON.parse(r.str).length; } catch (e) {}
                    delete r.str;
                }
                rows.push({ tAllGet, tAllParse: Date.now() - p, totalLen, chunks: results.map(r => ({ i: r.i, tGet: r.tGet, bytes: r.bytes })) });
            }
            return new Response(JSON.stringify({ mode, tMeta, metaTotal: meta?.totalCount, chunkCount: total, totalMs: Date.now() - t0, rows }), {
                headers: { "Content-Type": "application/json", ...corsHeaders }
            });
        }

        // 特殊操作：获取索引信息
        if (action === 'info') {
            const info = await getIndexInfo(context, {
                timezoneOffset: url.searchParams.get('timezoneOffset'),
                maxPoints: url.searchParams.get('trendMaxPoints'),
                seriesLimit: url.searchParams.get('trendSeriesLimit'),
                startDate: url.searchParams.get('trendStartDate'),
                endDate: url.searchParams.get('trendEndDate')
            });
            return new Response(JSON.stringify(info), {
                headers: { "Content-Type": "application/json", ...corsHeaders }
            });
        }

        // 普通查询：只返回总数
        if (count === -1 && sum) {
            const result = await readIndex(context, {
                search,
                directory: dir,
                channel: channelArray,
                listType: listTypeArray,
                accessStatus: accessStatusArray,
                label: labelArray,
                fileType: fileTypeArray,
                channelName: channelNameArray,
                includeTags: includeTagsArray,
                excludeTags: excludeTagsArray,
                countOnly: true
            });

            return new Response(JSON.stringify({
                sum: result.totalCount,
                indexLastUpdated: result.indexLastUpdated
            }), {
                headers: { "Content-Type": "application/json", ...corsHeaders }
            });
        }

        // 普通查询：返回数据
        const result = await readIndex(context, {
            search,
            directory: dir,
            start,
            count,
            channel: channelArray,
            listType: listTypeArray,
            accessStatus: accessStatusArray,
            label: labelArray,
            fileType: fileTypeArray,
            channelName: channelNameArray,
            includeTags: includeTagsArray,
            excludeTags: excludeTagsArray,
            includeSubdirFiles: recursive,
        });

        // 索引读取失败，直接从 KV 中获取所有文件记录
        if (!result.success) {
            const dbRecords = await getAllFileRecords(context.env, dir);

            return new Response(JSON.stringify({
                files: dbRecords.files,
                directories: dbRecords.directories,
                totalCount: dbRecords.totalCount,
                directFileCount: dbRecords.directFileCount,
                directFolderCount: dbRecords.directFolderCount,
                returnedCount: dbRecords.returnedCount,
                indexLastUpdated: Date.now(),
                isIndexedResponse: false // 标记这是来自 KV 的响应
            }), {
                headers: { "Content-Type": "application/json", ...corsHeaders }
            });
        }

        const db = getDatabase(context.env);
        const metadataViewContext = await createMetadataViewContext(db, context.env);

        // 转换文件格式
        const compatibleFiles = await Promise.all(
            result.files.map(file => serializeFileRecordForManagement(db, context.env, file, metadataViewContext))
        );

        return new Response(JSON.stringify({
            files: compatibleFiles,
            directories: result.directories,
            totalCount: result.totalCount,
            directFileCount: result.directFileCount,
            directFolderCount: result.directFolderCount,
            returnedCount: result.returnedCount,
            indexLastUpdated: result.indexLastUpdated,
            isIndexedResponse: true // 标记这是来自索引的响应
        }), {
            headers: { "Content-Type": "application/json", ...corsHeaders }
        });

    } catch (error) {
        console.error('Error in list-indexed API:', error);
        return new Response(JSON.stringify({
            error: 'Internal server error',
            message: error.message
        }), {
            status: 500,
            headers: { "Content-Type": "application/json", ...corsHeaders }
        });
    }
}

async function getAllFileRecords(env, dir) {
    const allRecords = [];
    let cursor = null;

    try {
        const db = getDatabase(env);
        const metadataViewContext = await createMetadataViewContext(db, env);

        while (true) {
            const response = await db.list({
                prefix: dir,
                limit: 1000,
                cursor: cursor
            });

            // 检查响应格式
            if (!response || !response.keys || !Array.isArray(response.keys)) {
                console.error('Invalid response from database list:', response);
                break;
            }

            cursor = response.cursor;

            for (const item of response.keys) {
                // 跳过管理相关的键
                if (item.name.startsWith('manage@') || item.name.startsWith('chunk_')) {
                    continue;
                }

                // 跳过没有元数据的文件
                if (!item.metadata || !item.metadata.TimeStamp) {
                    continue;
                }

                allRecords.push(await serializeFileRecordForManagement(db, env, item, metadataViewContext));
            }

            if (!cursor) break;

            // 添加协作点
            await new Promise(resolve => setTimeout(resolve, 10));
        }

        // 提取目录信息
        const directories = new Set();
        const filteredRecords = [];
        allRecords.forEach(item => {
            const subDir = item.name.substring(dir.length);
            const firstSlashIndex = subDir.indexOf('/');
            if (firstSlashIndex !== -1) {
                directories.add(dir + subDir.substring(0, firstSlashIndex));
            } else {
                filteredRecords.push(item);
            }
        });

        return {
            files: filteredRecords,
            directories: Array.from(directories),
            totalCount: allRecords.length,
            directFileCount: filteredRecords.length,
            directFolderCount: directories.size,
            returnedCount: filteredRecords.length
        };

    } catch (error) {
        console.error('Error in getAllFileRecords:', error);
        return {
            files: [],
            directories: [],
            totalCount: 0,
            directFileCount: 0,
            directFolderCount: 0,
            returnedCount: 0,
            error: error.message
        };
    }
}
