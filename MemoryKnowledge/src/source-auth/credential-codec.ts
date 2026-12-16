/**
 * 凭据 base64 编解码（存储用；非加密）。
 *
 * 令牌以 base64 存入 `cred_secret`，使用时在内存解码。
 * base64 不提供机密性：Node 的 base64 解码不抛异常，非法输入会产出乱码 ——
 * 故必须**先**做字符集 + 长度校验，否则损坏内容会被当有效令牌拿去 clone。
 *
 * 保密性由访问控制承担（SQLite 文件权限 + 接口不回吐 + 明文不进日志），
 * 不由本模块承担。详见设计文档 §4.1.3。
 */

const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

// strict UTF-8 解码器：遇到非法字节序列直接抛错，由 decodeSecret 转成 null。
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** UTF-8 → base64。空串返回空串（由调用方保证 secret 非空）。 */
export function encodeSecret(plain: string): string {
  return Buffer.from(plain, "utf8").toString("base64");
}

/** base64 → UTF-8。非法输入返回 null（不抛异常）。 */
export function decodeSecret(b64: string | null | undefined): string | null {
  if (!b64 || b64.length % 4 !== 0 || !B64_RE.test(b64)) return null;
  const bytes = Buffer.from(b64, "base64");
  // 合法字符集与长度不保证解码出的字节是合法 UTF-8：Buffer#toString 会把非法
  // 序列静默替换成 U+FFFD，损坏的凭据因此变成非空乱码并被当作有效令牌。
  // 用 fatal 解码校验字节，非法时按契约返回 null。
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    return null;
  }
}
