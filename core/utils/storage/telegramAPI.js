/**
 * Telegram API 封装类
 * (EdgeOne 兼容：手工 multipart、解析响应体判断 ok)
 */
export class TelegramAPI {
    constructor(botToken, proxyUrl = '') {
        this.botToken = botToken;
        this.proxyUrl = proxyUrl;
        // 如果设置了代理域名，使用代理域名，否则使用官方 API
        const apiDomain = proxyUrl ? `https://${proxyUrl}` : 'https://api.telegram.org';
        this.baseURL = `${apiDomain}/bot${this.botToken}`;
        this.fileDomain = proxyUrl ? `https://${proxyUrl}` : 'https://api.telegram.org';
        this.lastFilePathError = '';
        this.defaultHeaders = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36 Edg/121.0.0.0"
        };
    }

    /**
     * 发送文件到Telegram
     * @param {File} file - 要发送的文件
     * @param {string} chatId - 聊天ID
     * @param {string} functionName - API方法名（如：sendPhoto, sendDocument等）
     * @param {string} functionType - 文件类型参数名（如：photo, document等）
     * @returns {Promise<Object>} API响应结果
     */
    async sendFile(file, chatId, functionName, functionType, caption = '', fileName = '') {
        // 手工拼接 multipart/form-data：EdgeOne 等边缘运行时在 fetch(FormData) 时不会自动补 Content-Type，
        // 会导致 Telegram 返回 "there is no photo in the request"。
        const boundary = '----ImgBedBoundary' + Math.random().toString(16).slice(2) + Date.now().toString(16);
        const encoder = new TextEncoder();
        const chunks = [];
        const pushField = (name, value) => {
            chunks.push(encoder.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
        };
        const pushFile = async (name, blob, filename) => {
            const type = (blob && blob.type) || 'application/octet-stream';
            const safeName = String(filename || 'file').replace(/["\r\n]/g, '_');
            chunks.push(encoder.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${safeName}"\r\nContent-Type: ${type}\r\n\r\n`));
            chunks.push(new Uint8Array(await blob.arrayBuffer()));
            chunks.push(encoder.encode('\r\n'));
        };
        pushField('chat_id', chatId);
        await pushFile(functionType, file, fileName || (file && file.name) || 'file');
        if (caption) pushField('caption', caption);
        chunks.push(encoder.encode(`--${boundary}--\r\n`));
        const body = new Blob(chunks, { type: `multipart/form-data; boundary=${boundary}` });

        const response = await fetch(`${this.baseURL}/${functionName}`, {
            method: 'POST',
            headers: { ...this.defaultHeaders, 'Content-Type': `multipart/form-data; boundary=${boundary}` },
            body,
        });
        console.log('Telegram API response:', response.status, response.statusText);
        if (typeof this.onResponseHeaders === 'function') {
            try { this.onResponseHeaders(response.headers); } catch { /* diagnostics only */ }
        }
        // 直接解析响应体判断 ok：部分边缘运行时（如 EdgeOne）在代理响应上的 response.ok 不可靠
        const responseText = await response.text();
        let responseData;
        try {
            responseData = JSON.parse(responseText);
        } catch {
            throw new Error(`Telegram API non-JSON response (HTTP ${response.status}): ${responseText.slice(0, 200)}`);
        }
        if (!responseData || responseData.ok !== true) {
            throw new Error(`Telegram API error: ${response.status} ${responseData?.description || response.statusText || 'unknown'}`);
        }

        return responseData;
    }

    /**
     * 获取文件信息
     * @param {Object} responseData - Telegram API响应数据
     * @returns {Object|null} 文件信息对象或null
     */
    getFileInfo(responseData) {
        const getFileDetails = (file) => ({
            file_id: file.file_id,
            file_name: file.file_name || file.file_unique_id,
            file_size: file.file_size,
        });

        try {
            if (!responseData.ok) {
                console.error('Telegram API error:', responseData.description);
                return null;
            }

            if (responseData.result.photo) {
                const largestPhoto = responseData.result.photo.reduce((prev, current) =>
                    (prev.file_size > current.file_size) ? prev : current
                );
                return getFileDetails(largestPhoto);
            }

            if (responseData.result.video) {
                return getFileDetails(responseData.result.video);
            }

            if (responseData.result.audio) {
                return getFileDetails(responseData.result.audio);
            }

            if (responseData.result.document) {
                return getFileDetails(responseData.result.document);
            }

            return null;
        } catch (error) {
            console.error('Error parsing Telegram response:', error.message);
            return null;
        }
    }

    /**
     * 获取文件路径
     * Telegram 的 getFile 偶发超时/5xx（尤其是经中转时），图片访问对延迟敏感，
     * 这里对瞬时错误做最多 2 次重试；400（file_id 与当前 bot 不匹配/文件已删除）属于永久错误不重试。
     * 失败原因记录在 this.lastFilePathError，供调用方诊断。
     * @param {string} fileId - 文件ID
     * @returns {Promise<string|null>} 文件路径或null
     */
    async getFilePath(fileId, { signal, retries = 2 } = {}) {
        this.lastFilePathError = '';
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        for (let attempt = 0; attempt <= retries; attempt += 1) {
            if (attempt > 0) await sleep(150 * attempt);
            try {
                const url = `${this.baseURL}/getFile?file_id=${encodeURIComponent(fileId)}`;
                const response = await fetch(url, {
                    method: 'GET',
                    headers: this.defaultHeaders,
                    signal,
                });

                const text = await response.text();
                let responseData = null;
                try {
                    responseData = JSON.parse(text);
                } catch {
                    responseData = null;
                }
                if (responseData && responseData.ok) {
                    this.lastFilePathError = '';
                    return responseData.result?.file_path || null;
                }
                if (responseData) {
                    const code = Number(responseData.error_code) || response.status;
                    this.lastFilePathError = `${code} ${responseData.description || ''}`.trim();
                    // 400：wrong file_id（bot 不匹配）等永久性错误，重试没有意义
                    if (code === 400) break;
                    // 429：Telegram 限流，等 retry_after 后再试
                    if (code === 429) {
                        const waitSec = Math.min(Number(responseData.parameters?.retry_after) || 1, 2);
                        await sleep(waitSec * 1000);
                    }
                } else {
                    this.lastFilePathError = `HTTP ${response.status} non-JSON: ${text.slice(0, 100)}`;
                }
            } catch (error) {
                if (signal) throw error;
                this.lastFilePathError = String(error?.message || error);
            }
        }
        console.error('Error getting file path:', this.lastFilePathError);
        return null;
    }

    /**
     * 获取文件内容
     * @param {string} fileId - 文件ID
     * @returns {Promise<Response>} 文件响应
     */
    async getFileContent(fileId, { signal } = {}) {
        const filePath = await this.getFilePath(fileId, { signal });
        signal?.throwIfAborted();
        if (!filePath) {
            throw new Error(`File path not found for fileId: ${fileId}`);
        }

        const fullURL = `${this.fileDomain}/file/bot${this.botToken}/${filePath}`;
        const response = await fetch(fullURL, {
            headers: this.defaultHeaders,
            signal
        });

        return response;
    }

}
