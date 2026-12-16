// ============================================================
//  R2 通用取文件服务（Cloudflare Worker）
//  一个 Worker 服务所有桶内文件，任何新工程都能直接用
//
//  绑定：R2 bucket → 变量名必须叫 BUCKET
//  可选：环境变量 TOKEN（设了之后所有请求要带 ?t=令牌）
//
//  用法：
//    播放/预览/图片  https://域名/桶里的路径
//    下载             https://域名/桶里的路径?dl=1
//    改保存名         ...?dl=1&name=新名字.flac
//    列文件           https://域名/?list=1&prefix=testmp4/
//    指定 key         ...?key=testmp4/xxx.flac
// ============================================================

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Expose-Headers":
    "Content-Disposition, Content-Length, Content-Range, Accept-Ranges, ETag",
  "Access-Control-Max-Age": "86400",
};

const text = (msg, status) =>
  new Response(msg, {
    status,
    headers: { ...CORS, "Content-Type": "text/plain; charset=utf-8" },
  });

const json = (data) =>
  new Response(JSON.stringify(data, null, 2), {
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });

// 解析 Range 头，返回给 R2 用的 range 对象（解析失败返回 null）
function parseRange(header) {
  const m = /^bytes=(\d*)-(\d*)$/i.exec((header || "").trim());
  if (!m) return null;
  const [, s, e] = m;
  if (s === "" && e === "") return null;
  if (s === "") return { suffix: Number(e) };              // bytes=-500（最后 500 字节）
  const offset = Number(s);
  const length = e === "" ? undefined : Number(e) - offset + 1;
  return { offset, length };
}

// 取扩展名（.flac），没有就空串
const ext = (n) => (n.lastIndexOf(".") > -1 ? n.slice(n.lastIndexOf(".")) : "");

// 把 key 编码成 URL 路径
const pathOf = (key) => key.split("/").map(encodeURIComponent).join("/");

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // ---------- 0. 跨域预检 ----------
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (request.method !== "GET" && request.method !== "HEAD") return text("只支持 GET / HEAD", 405);

    // ---------- 1. 可选：令牌 ----------
    if (env.TOKEN && url.searchParams.get("t") !== env.TOKEN) {
      return text("403：需要带 ?t=令牌", 403);
    }

    // ---------- 2. 列文件：?list=1&prefix=testmp4/ ----------
    if (url.searchParams.has("list")) {
      const prefix = url.searchParams.get("prefix") || "";
      const list = await env.BUCKET.list({
        prefix,
        limit: 1000,
        cursor: url.searchParams.get("cursor") || undefined,
      });
      return json({
        prefix,
        count: list.objects.length,
        truncated: list.truncated,
        cursor: list.truncated ? list.cursor : null,
        files: list.objects.map((o) => ({
          key: o.key,
          size: o.size,
          uploaded: o.uploaded,
          play: url.origin + "/" + pathOf(o.key),
          download: url.origin + "/" + pathOf(o.key) + "?dl=1",
        })),
      });
    }

    // ---------- 3. 解析 key（?key= 优先，否则用路径）----------
    const key = (
      url.searchParams.get("key") || decodeURIComponent(url.pathname.slice(1))
    ).trim();
    if (!key) {
      return text(
        "用法：\n  https://本域名/桶里的路径\n  https://本域名/桶里的路径?dl=1\n  https://本域名/?list=1&prefix=testmp4/",
        400
      );
    }

    // ---------- 4. 先看有没有这个文件 ----------
    const meta = await env.BUCKET.head(key);
    if (!meta) return text("404 桶里没有：" + key, 404);

    // ---------- 5. 保存名 + Content-Disposition ----------
    const wantDownload =
      url.searchParams.has("dl") && url.searchParams.get("dl") !== "0";
    const name = url.searchParams.get("name") || key.split("/").pop();

    const disposition = wantDownload
      ? `attachment; filename="download${ext(name)}"; filename*=UTF-8''${encodeURIComponent(name)}`
      : `inline; filename*=UTF-8''${encodeURIComponent(name)}`;

    // ---------- 6. 取内容（支持 Range，<audio> 播放靠它）----------
    const rangeHeader = request.headers.get("Range");
    const range = rangeHeader ? parseRange(rangeHeader) : null;

    const obj = range ? await env.BUCKET.get(key, { range }) : await env.BUCKET.get(key);
    if (!obj) return text("404", 404);

    const h = new Headers(CORS);
    obj.writeHttpMetadata(h);                 // 桶里存的 Content-Type
    h.set("Content-Disposition", disposition);
    h.set("Accept-Ranges", "bytes");
    h.set("Cache-Control", "public, max-age=3600");
    h.set("ETag", obj.httpEtag);
    h.set("Content-Length", String(obj.size));

    let status = 200;
    if (range && obj.range) {
      status = 206;
      h.set(
        "Content-Range",
        `bytes ${obj.range.offset}-${obj.range.offset + obj.range.length - 1}/${meta.size}`
      );
    }

    return new Response(request.method === "HEAD" ? null : obj.body, {
      status,
      headers: h,
    });
  },
};
