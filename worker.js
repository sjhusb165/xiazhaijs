// ============================================================
//  R2 通用取文件服务（Cloudflare Worker）
//  一个 Worker 服务整桶文件，任何新工程直接拿链接就能用
//
//  仓库配置（wrangler.toml）：
//    name = "downloadazk"
//    main = "worker.js"
//    [[r2_buckets]]
//    binding = "BUCKET"        ← 必须叫 BUCKET
//    bucket_name = "asg"
//
//  用法：
//    播放/预览/图片  https://downloadazk.<子域>.workers.dev/testmp4/htmlmp3a.mp3
//    下载            https://downloadazk.<子域>.workers.dev/testmp4/xxx.flac?dl=1
//    改保存名        ...?dl=1&name=无参数.flac
//    列文件          https://downloadazk.<子域>.workers.dev/?list=1&prefix=testmp4/
//    指定 key        ...?key=testmp4/xxx.flac
//    可选口令        ...?t=口令（设了环境变量 TOKEN 才需要）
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

const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });

// 解析 Range 头 → 给 R2 用的 range 对象；解析不了返回 null
function parseRange(header) {
  const m = /^bytes=(\d*)-(\d*)$/i.exec((header || "").trim());
  if (!m) return null;
  const [, s, e] = m;
  if (s === "" && e === "") return null;
  if (s === "") return { suffix: Number(e) };              // bytes=-500
  const offset = Number(s);
  const length = e === "" ? undefined : Number(e) - offset + 1;
  return { offset, length };
}

const ext = (n) => (n.lastIndexOf(".") > -1 ? n.slice(n.lastIndexOf(".")) : "");
const pathOf = (key) => key.split("/").map(encodeURIComponent).join("/");

async function handle(request, env) {
  const url = new URL(request.url);

  // ---------- 0. 跨域预检 ----------
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (request.method !== "GET" && request.method !== "HEAD") return text("只支持 GET / HEAD", 405);

  // ---------- 1. 绑定检查（配错了直接说清楚）----------
  if (!env.BUCKET) {
    return text(
      "500：Worker 没有拿到 R2 绑定。\n" +
        "请检查 wrangler.toml 里这一段：\n" +
        '  [[r2_buckets]]\n  binding = "BUCKET"\n  bucket_name = "asg"\n' +
        "然后重新部署。",
      500
    );
  }

  // ---------- 2. 可选口令 ----------
  if (env.TOKEN && url.searchParams.get("t") !== env.TOKEN) {
    return text("403：需要带 ?t=口令", 403);
  }

  // ---------- 3. 列文件：?list=1&prefix=testmp4/ ----------
  if (url.searchParams.has("list")) {
    const prefix = url.searchParams.get("prefix") || "";
    const list = await env.BUCKET.list({
      prefix,
      limit: 1000,
      cursor: url.searchParams.get("cursor") || undefined,
    });
    return json({
      bucket: "asg",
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

  // ---------- 4. 解析 key（?key= 优先，否则用路径）----------
  const key = (
    url.searchParams.get("key") || decodeURIComponent(url.pathname.slice(1))
  ).trim();

  if (!key) {
    return text(
      "用法：\n" +
        "  https://本域名/桶里的路径\n" +
        "  https://本域名/桶里的路径?dl=1\n" +
        "  https://本域名/?list=1&prefix=testmp4/",
      400
    );
  }

  // ---------- 5. 有没有这个文件 ----------
  const meta = await env.BUCKET.head(key);
  if (!meta) return text("404 桶里没有：" + key + "\n（可以用 /?list=1 看看真实路径）", 404);

  // ---------- 6. 保存名 + Content-Disposition ----------
  const wantDownload = url.searchParams.has("dl") && url.searchParams.get("dl") !== "0";
  const name = url.searchParams.get("name") || key.split("/").pop();

  const disposition = wantDownload
    ? `attachment; filename="download${ext(name)}"; filename*=UTF-8''${encodeURIComponent(name)}`
    : `inline; filename*=UTF-8''${encodeURIComponent(name)}`;

  // ---------- 7. 取内容（支持 Range，<audio> 播放靠它）----------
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

  return new Response(request.method === "HEAD" ? null : obj.body, { status, headers: h });
}

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (e) {
      return text("500 出错了：" + (e && e.message ? e.message : String(e)), 500);
    }
  },
};
