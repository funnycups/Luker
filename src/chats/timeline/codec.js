import crypto from 'node:crypto';
import zlib from 'node:zlib';

/** 编解码格式常量（存入 blobs.codec） */
export const CODEC_RAW = 0;
export const CODEC_GZIP = 1;
export const CODEC_ZSTD = 2;
export const CODEC_ZSTD_DICT = 3;

/** Blob 业务类型常量（存入 blobs.kind） */
export const BLOB_KIND_META_MANIFEST = 1;
export const BLOB_KIND_META_VALUE = 2;
export const BLOB_KIND_MSG_CORE = 3;
export const BLOB_KIND_SWIPE = 4;
export const BLOB_KIND_LARGE_STATE = 5;
export const BLOB_KIND_FLOOR_LIST = 6;
export const BLOB_KIND_SIDECAR_MANIFEST = 7;
export const BLOB_KIND_SIDECAR_VALUE = 8;

/** 拆分与差分压缩阈值常量 */
export const MIN_COMPRESS_BYTES = 64;
export const LARGE_META_OBJECT_BYTES = 256 * 1024;
export const LARGE_FLOOR_FIELD_BYTES = 16 * 1024;
export const DELTA_MIN_BYTES = 16 * 1024;
export const MAX_DELTA_DEPTH = 8;
export const DELTA_MIN_SAVING_RATIO = 0.9; // 字典压缩需比普通压缩小至少 10%

/**
 * 启动时探测当前 Node 运行时的 Zstd 与 Zstd 字典压缩能力，保证跨 Node 24/25 兼容与往返无损。
 * @returns {{ hasZstd: boolean, hasZstdDict: boolean }}
 */
function detectCompressionCapabilities() {
    let hasZstd = false;
    let hasZstdDict = false;
    if (typeof zlib.zstdCompressSync === 'function' && typeof zlib.zstdDecompressSync === 'function') {
        try {
            const sample = Buffer.from('luker-timeline-zstd-probe-'.repeat(16), 'utf8');
            const comp = zlib.zstdCompressSync(sample);
            const decomp = zlib.zstdDecompressSync(comp);
            if (Buffer.isBuffer(decomp) && decomp.equals(sample)) {
                hasZstd = true;
            }
        } catch {
            hasZstd = false;
        }
    }
    if (hasZstd) {
        try {
            const dict = Buffer.from('luker-timeline-dict-base-'.repeat(32), 'utf8');
            const sample = Buffer.from('luker-timeline-dict-base-'.repeat(32) + 'delta-payload', 'utf8');
            const comp = zlib.zstdCompressSync(sample, { dictionary: dict });
            const decomp = zlib.zstdDecompressSync(comp, { dictionary: dict });
            if (Buffer.isBuffer(decomp) && decomp.equals(sample)) {
                hasZstdDict = true;
            }
        } catch {
            hasZstdDict = false;
        }
    }
    return { hasZstd, hasZstdDict };
}

const detectedCapabilities = detectCompressionCapabilities();
let capabilityOverride = null;

/**
 * 返回当前生效的压缩能力（支持测试中注入降级覆盖）。
 * @returns {{ hasZstd: boolean, hasZstdDict: boolean }}
 */
export function getCodecCapabilities() {
    return capabilityOverride || detectedCapabilities;
}

/**
 * 仅供单元测试覆盖压缩能力以验证降级路径。
 * @param {{ hasZstd: boolean, hasZstdDict: boolean } | null} override
 */
export function setCodecCapabilitiesForTests(override) {
    capabilityOverride = override;
}

/**
 * 计算 Buffer 或 UTF-8 字符串的 SHA-256 十六进制摘要。
 * @param {Buffer | Uint8Array | string} input
 * @returns {string}
 */
export function sha256Hex(input) {
    const hash = crypto.createHash('sha256');
    if (typeof input === 'string') {
        hash.update(input, 'utf8');
    } else {
        hash.update(input);
    }
    return hash.digest('hex');
}

/**
 * 将原始 Buffer 压缩为存储负载；满足条件时优先尝试 Zstd 字典差分，否则降级普通 Zstd 或 Gzip。
 * @param {Buffer} rawBuf
 * @param {{ dictionaryBuf?: Buffer | null, preferDelta?: boolean }} [options]
 * @returns {{ data: Buffer, codec: number, usedDict: boolean }}
 */
export function compressBuffer(rawBuf, options = {}) {
    const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
    if (buf.length < MIN_COMPRESS_BYTES) {
        return { data: buf, codec: CODEC_RAW, usedDict: false };
    }

    const caps = getCodecCapabilities();
    const dictionaryBuf = options.dictionaryBuf && options.dictionaryBuf.length > 0
        ? (Buffer.isBuffer(options.dictionaryBuf) ? options.dictionaryBuf : Buffer.from(options.dictionaryBuf))
        : null;
    const preferDelta = Boolean(options.preferDelta && dictionaryBuf && caps.hasZstdDict);

    if (caps.hasZstd) {
        const plainComp = zlib.zstdCompressSync(buf);
        if (preferDelta) {
            try {
                const dictComp = zlib.zstdCompressSync(buf, { dictionary: dictionaryBuf });
                // 仅当字典压缩比普通 Zstd 至少节省 10% 时才采用差分
                if (dictComp.length <= Math.floor(plainComp.length * DELTA_MIN_SAVING_RATIO)) {
                    return { data: dictComp, codec: CODEC_ZSTD_DICT, usedDict: true };
                }
            } catch {
                // 字典压缩异常时安全退回普通 Zstd
            }
        }
        if (plainComp.length >= buf.length) {
            return { data: buf, codec: CODEC_RAW, usedDict: false };
        }
        return { data: plainComp, codec: CODEC_ZSTD, usedDict: false };
    }

    // 不支持 Zstd 时降级到 Gzip
    const gzipComp = zlib.gzipSync(buf, { level: 6 });
    if (gzipComp.length >= buf.length) {
        return { data: buf, codec: CODEC_RAW, usedDict: false };
    }
    return { data: gzipComp, codec: CODEC_GZIP, usedDict: false };
}

/**
 * 根据 codec 标识无损解压 blob 字节流。
 * @param {Buffer | Uint8Array} compBuf
 * @param {number} codec
 * @param {Buffer | null} [dictionaryBuf]
 * @returns {Buffer}
 */
export function decompressBuffer(compBuf, codec, dictionaryBuf = null) {
    const buf = Buffer.isBuffer(compBuf) ? compBuf : Buffer.from(compBuf);
    switch (codec) {
        case CODEC_RAW:
            return buf;
        case CODEC_GZIP:
            return zlib.gunzipSync(buf);
        case CODEC_ZSTD:
            return zlib.zstdDecompressSync(buf);
        case CODEC_ZSTD_DICT: {
            if (!dictionaryBuf) {
                throw new Error('timeline: 缺少 Zstd 字典基线，无法解压差分 blob');
            }
            const dict = Buffer.isBuffer(dictionaryBuf) ? dictionaryBuf : Buffer.from(dictionaryBuf);
            return zlib.zstdDecompressSync(buf, { dictionary: dict });
        }
        default:
            throw new Error(`timeline: 未知的 blob codec (${codec})`);
    }
}
