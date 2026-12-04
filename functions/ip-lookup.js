const MAX_IPS_PER_REQUEST = 100;
const MAX_CONCURRENCY = 4;
const REQUEST_INTERVAL_MS = 250;
const PRIMARY_TIMEOUT_MS = 4000;
const FALLBACK_TIMEOUT_MS = 8000;
const MAX_PRIMARY_ATTEMPTS = 2;

export async function onRequestPost({ request }) {
    try {
        const raw = await request.text();
        const ipList = raw
            .split(/\r?\n/)
            .map(ip => ip.trim())
            .filter(Boolean);

        if (ipList.length === 0) {
            return textResponse("请提供至少一个 IP", 400);
        }

        if (ipList.length > MAX_IPS_PER_REQUEST) {
            return textResponse(`单次最多查询 ${MAX_IPS_PER_REQUEST} 个 IP`, 400);
        }

        // FreeIPAPI 会对瞬时大量并发返回 429。限制并发和启动间隔，
        // 并在限流时退避重试，避免整批结果都变成“未知”。
        const waitForRequestSlot = createRateLimiter(REQUEST_INTERVAL_MS);
        const providerState = { primaryUnavailable: false };
        const resultCache = new Map();
        const results = await mapWithConcurrency(
            ipList,
            MAX_CONCURRENCY,
            ip => {
                if (!resultCache.has(ip)) {
                    resultCache.set(ip, lookupIP(ip, waitForRequestSlot, providerState));
                }
                return resultCache.get(ip);
            }
        );

        return new Response(JSON.stringify(results, null, 2), {
            status: 200,
            headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Cache-Control": "no-store"
            }
        });

    } catch (err) {
        console.error("IP lookup request failed", err);
        return textResponse("请求处理失败", 500);
    }
}

async function lookupIP(ip, waitForRequestSlot, providerState) {
    if (!isValidIP(ip)) {
        return resultFor(ip, "无效 IP 地址", "未知", "invalid_ip");
    }

    let lastStatus = 0;

    for (let attempt = 1; !providerState.primaryUnavailable && attempt <= MAX_PRIMARY_ATTEMPTS; attempt++) {
        try {
            await waitForRequestSlot();
            const { response, data } = await fetchJSON(
                `https://free.freeipapi.com/api/v1/json/${encodeURIComponent(ip)}`,
                PRIMARY_TIMEOUT_MS
            );
            lastStatus = response.status;

            if (response.ok && data?.countryCode && data.countryCode !== "-") {
                return locationResult(ip, data);
            }

            if (response.ok) {
                // 主服务有时会返回 200，但用 "-" 表示没有定位数据。
                // 这种情况继续使用备用服务，而不是直接显示“未知”。
                break;
            }

            if (response.status !== 429 && response.status < 500) {
                break;
            }

            if (attempt < MAX_PRIMARY_ATTEMPTS) {
                const retryAfter = parseRetryAfter(response.headers.get("Retry-After"));
                await delay(retryAfter ?? 500 * (2 ** (attempt - 1)));
            }
        } catch (err) {
            console.warn(`FreeIPAPI lookup failed for ${ip} (attempt ${attempt})`, err);
            // Cloudflare Pages 无法连接主服务时，本批后续 IP 直接使用备用源。
            providerState.primaryUnavailable = true;
            break;
        }
    }

    console.warn(`FreeIPAPI lookup unavailable for ${ip}: HTTP ${lastStatus || "network error"}`);
    return lookupWithFallback(ip);
}

async function lookupWithFallback(ip) {
    try {
        const { response, data } = await fetchJSON(
            `https://api.country.is/${encodeURIComponent(ip)}?fields=city,subdivision`,
            FALLBACK_TIMEOUT_MS
        );

        if (response.ok && data?.country) {
            return locationResult(ip, {
                countryCode: data.country,
                regionName: data.subdivision,
                cityName: data.city,
            });
        }

        console.warn(`country.is lookup unavailable for ${ip}: HTTP ${response.status}`);
    } catch (err) {
        console.warn(`country.is lookup failed for ${ip}`, err);
    }

    return lookupWithSecondaryFallback(ip);
}

async function lookupWithSecondaryFallback(ip) {
    try {
        const { response, data } = await fetchJSON(
            `https://api.ipapi.is/?q=${encodeURIComponent(ip)}`,
            FALLBACK_TIMEOUT_MS
        );

        if (response.ok && data?.country && data?.is_bogon !== true) {
            return locationResult(ip, {
                countryCode: data.country,
                regionName: data.region,
                cityName: data.city,
            });
        }

        if (response.ok && data?.is_bogon === true) {
            return resultFor(ip, "暂无公网定位信息", "未知", "location_unavailable");
        }

        console.warn(`ipapi.is lookup unavailable for ${ip}: HTTP ${response.status}`);
    } catch (err) {
        console.warn(`ipapi.is lookup failed for ${ip}`, err);
    }

    return resultFor(ip, "定位服务暂时不可用", "未知", "provider_unavailable");
}

async function fetchJSON(url, timeoutMs) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const response = await fetch(url, {
            headers: { "Accept": "application/json" },
            signal: controller.signal
        });
        let data = null;

        try {
            data = await response.json();
        } catch {
            // HTTP 状态会由调用方记录；非 JSON 错误页不冒充定位结果。
        }

        return { response, data };
    } finally {
        clearTimeout(timeout);
    }
}

function locationResult(ip, data) {
    const location = [data.regionName, data.cityName].filter(Boolean).join(" ");
    const detail = location ? `${data.countryCode}： ${location}` : data.countryCode;
    return resultFor(ip, detail, data.countryCode);
}

function resultFor(ip, detail, country, error) {
    return {
        ip,
        info: `${padIP(ip)}  ${detail}`,
        country,
        ...(error ? { error } : {})
    };
}

function textResponse(message, status) {
    return new Response(message, {
        status,
        headers: { "Content-Type": "text/plain; charset=utf-8" }
    });
}

function createRateLimiter(intervalMs) {
    let nextStartAt = 0;
    let queue = Promise.resolve();

    return () => {
        const turn = queue.then(async () => {
            const now = Date.now();
            const waitMs = Math.max(0, nextStartAt - now);
            nextStartAt = Math.max(now, nextStartAt) + intervalMs;
            if (waitMs > 0) await delay(waitMs);
        });

        queue = turn.catch(() => {});
        return turn;
    };
}

async function mapWithConcurrency(items, concurrency, mapper) {
    const results = new Array(items.length);
    let nextIndex = 0;

    async function worker() {
        while (nextIndex < items.length) {
            const currentIndex = nextIndex++;
            results[currentIndex] = await mapper(items[currentIndex], currentIndex);
        }
    }

    await Promise.all(
        Array.from({ length: Math.min(concurrency, items.length) }, () => worker())
    );
    return results;
}

function parseRetryAfter(value) {
    if (!value) return null;

    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.min(5000, Math.max(0, seconds * 1000));

    const date = Date.parse(value);
    return Number.isNaN(date) ? null : Math.min(5000, Math.max(0, date - Date.now()));
}

function isValidIP(value) {
    return isValidIPv4(value) || isValidIPv6(value);
}

function isValidIPv4(value) {
    const parts = value.split(".");
    return parts.length === 4 && parts.every(part => {
        if (!/^\d{1,3}$/.test(part)) return false;
        if (part.length > 1 && part.startsWith("0")) return false;
        const number = Number(part);
        return number >= 0 && number <= 255;
    });
}

function isValidIPv6(value) {
    if (!value.includes(":") || !/^[0-9a-f:.]+$/i.test(value)) return false;

    const doubleColonCount = (value.match(/::/g) || []).length;
    const groups = value.split(":").filter(Boolean);
    return doubleColonCount <= 1
        && groups.length >= 2
        && groups.length <= 8
        && groups.every(group => group.length <= 4 || isValidIPv4(group));
}

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// 填充 IP 为固定长度（默认15字符）
function padIP(ip, width = 15) {
    return ip.padEnd(width, ' ');
}
