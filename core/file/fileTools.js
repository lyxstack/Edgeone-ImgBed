/* ======== 文件读取工具函数 ======== */

// 判断请求域名是否在允许的域名列表中
// 说明：上游用 `(^|\.)xxx$` 正则做匹配，但只转义了第一个点，且不支持 `*.` 通配，
// 只要列表里出现 `*.hxy.cc` 这种写法，正则就会抛错（catch 后直接判定为不允许），
// 表现为"填了放行域名反而全部被拦"。这里改成显式的主机名比较：
//   - `hxy.cc` 同时匹配 hxy.cc 与其所有子域
//   - `*.hxy.cc` 只匹配子域（等价写法，两种都支持）
//
// 另外：只要配置了「放行域名」，就要求请求必须带 Referer（即禁止浏览器直接粘贴
// 图片地址 / 空 Referer 的第三方抓取），未配置时保持上游的宽松行为。
export function isDomainAllowed(context) {
    const { Referer, securityConfig, url } = context;

    const allowedDomains = securityConfig?.access?.allowedDomains;
    const domains = (allowedDomains || '')
        .split(',')
        .map((d) => d.trim().toLowerCase().replace(/^\./, ''))
        .filter(Boolean);

    // 没配置放行域名 → 不做限制（与上游一致）
    if (domains.length === 0) return true;

    // 配置了放行域名但请求没有 Referer → 拒绝（防盗链 / 禁止直链访问）
    if (!Referer) return false;

    try {
        const refererHost = new URL(Referer).hostname.toLowerCase();
        // 自身域名始终允许
        domains.push(String(url.hostname).toLowerCase());

        return domains.some((domain) => {
            const wildcard = domain.startsWith('*.');
            const base = wildcard ? domain.slice(2) : domain;
            if (!base) return false;
            if (refererHost === base) return true;
            return refererHost.endsWith('.' + base);
        });
    } catch (e) {
        return false;
    }
}

// 判断请求是否来自公开图库页面 (/browse 或 /browse/*)
export function isFromPublicBrowse(Referer, origin) {
    if (!Referer) return false;
    try {
        const refererUrl = new URL(Referer);
        // 检查是否来自同源的 /browse 或 /browse/* 路径
        if (refererUrl.origin === origin) {
            const pathname = refererUrl.pathname;
            if (pathname === '/browse' || pathname.startsWith('/browse/')) {
                return true;
            }
        }
    } catch (e) {
        return false;
    }
    return false;
}

export const FILE_CACHE_CONTROL = {
    PUBLIC: 'public, max-age=2592000',
    PRIVATE: 'private, max-age=86400',
    NO_STORE: 'private, no-store, max-age=0',
};

// 公共响应头设置函数
export function setCommonHeaders(headers, encodedFileName, fileType, cacheControl = FILE_CACHE_CONTROL.PUBLIC) {
    headers.set('Content-Disposition', `inline; filename="${encodedFileName}"; filename*=UTF-8''${encodedFileName}`);
    headers.set('Access-Control-Allow-Origin', '*');
    headers.set('Accept-Ranges', 'bytes');
    // EdgeOne 边缘节点只在 Vary 为 Accept-Encoding 之类可识别值时才缓存响应，
    // 上游这里的 `Vary: Range` 会让 /file/* 永远无法命中缓存（每个请求都回源），
    // 因此这里不下发 Vary；Range 语义仍由 Accept-Ranges/Content-Range 表达。

    if (fileType) {
        headers.set('Content-Type', fileType);
    }

    headers.set('Cache-Control', cacheControl || FILE_CACHE_CONTROL.PUBLIC);
}

// 设置Range请求相关头部
export function setRangeHeaders(headers, rangeStart, rangeEnd, totalSize) {
    const contentLength = rangeEnd - rangeStart + 1;
    headers.set('Content-Length', contentLength.toString());
    headers.set('Content-Range', `bytes ${rangeStart}-${rangeEnd}/${totalSize}`);
}

// 处理HEAD请求的公共函数
export function handleHeadRequest(headers, etag = null) {
    const responseHeaders = new Headers();

    // 复制关键头部
    responseHeaders.set('Content-Length', headers.get('Content-Length') || '0');
    responseHeaders.set('Content-Type', headers.get('Content-Type') || 'application/octet-stream');
    responseHeaders.set('Content-Disposition', headers.get('Content-Disposition') || 'inline');
    responseHeaders.set('Access-Control-Allow-Origin', headers.get('Access-Control-Allow-Origin') || '*');
    responseHeaders.set('Accept-Ranges', headers.get('Accept-Ranges') || 'bytes');
    responseHeaders.set('Cache-Control', headers.get('Cache-Control') || 'public, max-age=2592000');

    if (etag) {
        responseHeaders.set('ETag', etag);
    }

    return new Response(null, {
        status: 200,
        headers: responseHeaders,
    });
}

const UPSTREAM_FILE_REQUEST_HEADERS = [
    'Range',
    'If-Range',
    'If-Match',
    'If-None-Match',
    'If-Modified-Since',
    'If-Unmodified-Since',
];

function buildUpstreamFileRequestHeaders(requestHeaders) {
    const headers = new Headers();

    for (const headerName of UPSTREAM_FILE_REQUEST_HEADERS) {
        const value = requestHeaders.get(headerName);
        if (value !== null) {
            headers.set(headerName, value);
        }
    }

    return headers;
}

export async function getFileContent(request, targetUrl, max_retries = 2) {
    const method = request.method === 'HEAD' ? 'HEAD' : 'GET';
    const headers = buildUpstreamFileRequestHeaders(request.headers);
    let retries = 0;
    while (retries <= max_retries) {
        try {
            const response = await fetch(targetUrl, {
                method,
                headers,
            });
            if (response.ok || response.status === 304) {
                return response;
            } else if (response.status === 404) {
                return new Response('Error: Image Not Found', { status: 404 });
            } else {
                retries++;
            }
        } catch (error) {
            retries++;
        }
    }
    return null;
}

export function isTgChannel(imgRecord) {
    return imgRecord.metadata?.Channel === 'Telegram' || imgRecord.metadata?.Channel === 'TelegramNew';
}

// 图片可访问性检查
export async function returnWithCheck(context, imgRecord) {
    const { url, securityConfig } = context;
    const whiteListMode = securityConfig.access.whiteListMode;
    const isAdminPreview = context.fileAccess?.isAdminPreview === true;
    const adminAuthorized = context.fileAccess?.adminAuthResult?.authorized === true;
    const response = new Response('success', { status: 200 });

    if (isAdminPreview && !adminAuthorized) {
        return unauthorizedAdminPreviewResponse();
    }

    const record = imgRecord;
    if (record.metadata === null) {
        context.fileAccess.cacheControl = isAdminPreview ? FILE_CACHE_CONTROL.PRIVATE : FILE_CACHE_CONTROL.PUBLIC;
        return response;
    }

    if (isAdminPreview) {
        context.fileAccess.cacheControl = FILE_CACHE_CONTROL.PRIVATE;
        return response;
    }

    context.fileAccess.cacheControl = FILE_CACHE_CONTROL.PUBLIC;

    if (record.metadata.ListType == "White") {
        return response;
    } else if (record.metadata.ListType == "Block") {
        return await returnBlockImg(url);
    } else if (record.metadata.Label == "adult") {
        return await returnBlockImg(url);
    }

    if (whiteListMode) {
        return await returnWhiteListImg(url);
    }

    return response;
}

function unauthorizedAdminPreviewResponse() {
    return new Response('Admin authentication required', {
        status: 401,
        statusText: 'Unauthorized',
        headers: {
            'Content-Type': 'text/plain;charset=UTF-8',
            'Cache-Control': FILE_CACHE_CONTROL.NO_STORE,
        },
    });
}

export async function return404(url) {
    const Img404 = await fetch(url.origin + "/static/media/404.jpg");
    if (!Img404.ok) {
        return new Response('Error: Image Not Found',
            {
                status: 404,
                headers: {
                    "Cache-Control": "public, max-age=86400"
                }
            }
        );
    } else {
        return new Response(Img404.body, {
            status: 404,
            headers: {
                "Content-Type": "image/jpeg",
                "Content-Disposition": "inline",
                "Cache-Control": "public, max-age=86400",
            },
        });
    }
}

export async function returnBlockImg(url) {
    const blockImg = await fetch(url.origin + "/static/media/BlockImg.jpg");
    if (!blockImg.ok) {
        return new Response(null, {
            status: 302,
            headers: {
                "Location": url.origin + "/blockimg",
                "Cache-Control": "public, max-age=86400"
            }
        })
    } else {
        return new Response(blockImg.body, {
            status: 403,
            headers: {
                "Content-Type": "image/jpeg",
                "Content-Disposition": "inline",
                "Cache-Control": "public, max-age=86400",
            },
        });
    }
}

export async function returnWhiteListImg(url) {
    const WhiteListImg = await fetch(url.origin + "/static/media/WhiteListOn.jpg");
    if (!WhiteListImg.ok) {
        return new Response(null, {
            status: 302,
            headers: {
                "Location": url.origin + "/whiteliston",
                "Cache-Control": "public, max-age=86400"
            }
        })
    } else {
        return new Response(WhiteListImg.body, {
            status: 403,
            headers: {
                "Content-Type": "image/jpeg",
                "Content-Disposition": "inline",
                "Cache-Control": "public, max-age=86400",
            },
        });
    }
}
