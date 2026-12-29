// /api/meta - 配布版 server.ps1 のメタ取得を Cloudflare Pages Functions に移植したもの。
// 開始日時の自動取得と Import の配信中確認に使う。ブラウザから直接取れない
// YouTube/Twitch の情報をサーバー側で取得して JSON で返す。
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const YT_HEADERS = { "User-Agent": UA, "Accept-Language": "ja,en;q=0.8" };

async function fetchText(url) {
  const resp = await fetch(url, { headers: YT_HEADERS, redirect: "follow" });
  return { html: await resp.text(), finalUrl: resp.url };
}

async function twitchGql(query) {
  const resp = await fetch("https://gql.twitch.tv/gql", {
    method: "POST",
    headers: { "Client-Id": "kimne78kx3ncx6brgo4mv6wki5h1ko", "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
  });
  return resp.json();
}

function parseYouTubeLive(html, finalUrl, channelId) {
  let isLive = false, videoId = null, start = null;
  if (html.includes('"isLiveNow":true')) isLive = true;
  if (html.includes('"isLive":true')) isLive = true;
  const sm = html.match(/"startTimestamp":"([^"]+)"/);
  if (sm) start = sm[1];
  const vm = (finalUrl || "").match(/[?&]v=([\w-]{11})/);
  if (vm) { videoId = vm[1]; isLive = true; }
  if (!videoId) {
    const cm = html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})"/);
    if (cm) videoId = cm[1];
  }
  if (!videoId) {
    const im = html.match(/"videoId":"([\w-]{11})"/);
    if (im) videoId = im[1];
  }
  if (!isLive) videoId = null;
  return { ok: true, id: channelId, isLiveNow: isLive, videoId, startTimestamp: start };
}

async function youtubeMeta(id) {
  // YouTube sometimes returns a page without broadcast details to
  // datacenter IPs. Retry with varied conditions, then fall back to
  // the InnerTube player API as the MWEB client.
  const attempts = [
    { url: "https://www.youtube.com/watch?v=" + id + "&hl=ja&gl=JP",
      headers: { ...YT_HEADERS, Cookie: "CONSENT=YES+cb; SOCS=CAI" } },
    { url: "https://www.youtube.com/watch?v=" + id, headers: YT_HEADERS },
    { url: "https://www.youtube.com/watch?v=" + id + "&hl=en&gl=US&bpctr=9999999999",
      headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9", Cookie: "CONSENT=YES+cb; SOCS=CAI" } },
  ];
  let start = null, end = null, isLive = false, channelId = null, author = null;
  for (const a of attempts) {
    try {
      const resp = await fetch(a.url, { headers: a.headers, redirect: "follow" });
      const html = await resp.text();
      const m = html.match(/"liveBroadcastDetails":\{"isLiveNow":(true|false)(?:,"startTimestamp":"([^"]+)")?(?:,"endTimestamp":"([^"]+)")?/);
      if (m) {
        isLive = m[1] === "true";
        if (m[2]) start = m[2];
        if (m[3]) end = m[3];
      }
      if (!start) {
        const sm = html.match(/"startTimestamp":"([^"]+)"/);
        if (sm) start = sm[1];
      }
      const cm = html.match(/"externalChannelId":"(UC[\w-]+)"/);
      const am = html.match(/"author":"([^"]+)"/);
      if (cm) channelId = cm[1];
      if (am) author = am[1];
      if (start) break;
    } catch (e) { /* try next */ }
  }
  if (!start) {
    try {
      const resp = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
        method: "POST",
        headers: { "Content-Type": "application/json",
                   "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15" },
        body: JSON.stringify({ context: { client: { clientName: "MWEB", clientVersion: "2.20241201.00.00", hl: "ja", gl: "JP" } }, videoId: id }),
      });
      const data = await resp.json();
      const mf = data && data.microformat && data.microformat.playerMicroformatRenderer;
      const lb = mf && mf.liveBroadcastDetails;
      if (lb && lb.startTimestamp) {
        start = lb.startTimestamp;
        end = lb.endTimestamp || null;
        isLive = !!lb.isLiveNow;
      }
      if (data && data.videoDetails) {
        if (data.videoDetails.channelId) channelId = data.videoDetails.channelId;
        if (data.videoDetails.author) author = data.videoDetails.author;
      }
    } catch (e) { /* give up */ }
  }
  return {
    ok: !!start, platform: "youtube", id, startTimestamp: start, endTimestamp: end,
    isLiveNow: isLive, channelId, author,
  };
}

async function twitchVideoMeta(id) {
  const data = await twitchGql(
    'query { video(id: "' + id + '") { createdAt publishedAt title broadcastType owner { login displayName } } }'
  );
  const v = data && data.data && data.data.video;
  if (!v) return { ok: false, platform: "twitch-video", id, error: "video not found" };
  return {
    ok: !!v.createdAt, platform: "twitch-video", id, startTimestamp: v.createdAt,
    title: v.title, broadcastType: v.broadcastType,
    channelLogin: v.owner ? v.owner.login : null,
    author: v.owner ? v.owner.displayName : null,
  };
}

async function twitchChannelMeta(login) {
  const data = await twitchGql('query { user(login: "' + login + '") { stream { createdAt title } } }');
  const s = data && data.data && data.data.user && data.data.user.stream;
  if (!s) return { ok: true, platform: "twitch-channel", id: login, isLiveNow: false };
  return {
    ok: !!s.createdAt, platform: "twitch-channel", id: login,
    startTimestamp: s.createdAt, title: s.title, isLiveNow: true,
  };
}

async function youtubeChannelsLive(idsCsv) {
  const ids = idsCsv.split(",").filter((x) => /^UC[\w-]{20,24}$/.test(x)).slice(0, 50);
  if (!ids.length) return { ok: false, error: "bad parameters" };
  const results = await Promise.all(ids.map(async (id) => {
    try {
      const { html, finalUrl } = await fetchText("https://www.youtube.com/channel/" + id + "/live");
      return parseYouTubeLive(html, finalUrl, id);
    } catch (e) {
      return { ok: false, id, isLiveNow: false };
    }
  }));
  return { ok: true, platform: "youtube-channels", results };
}

async function twitchChannelsMeta(loginsCsv) {
  const logins = loginsCsv.split(",").filter((x) => /^[A-Za-z0-9_]{3,30}$/.test(x)).slice(0, 50);
  if (!logins.length) return { ok: false, error: "bad parameters" };
  const parts = logins.map(
    (login, i) => 'u' + i + ': user(login: "' + login + '") { login stream { createdAt title } }'
  );
  const data = await twitchGql("query { " + parts.join(" ") + " }");
  const results = logins.map((login, i) => {
    const u = data && data.data && data.data["u" + i];
    if (u && u.stream && u.stream.createdAt) {
      return { ok: true, id: login, isLiveNow: true, startTimestamp: u.stream.createdAt, title: u.stream.title };
    }
    return { ok: true, id: login, isLiveNow: false };
  });
  return { ok: true, platform: "twitch-channels", results };
}

async function handleMeta(request) {
  const url = new URL(request.url);
  const platform = url.searchParams.get("platform") || "";
  const id = url.searchParams.get("id") || "";
  let meta;
  try {
    if (platform === "youtube" && /^[\w-]{6,20}$/.test(id)) meta = await youtubeMeta(id);
    else if (platform === "twitch-video" && /^\d+$/.test(id)) meta = await twitchVideoMeta(id);
    else if (platform === "twitch-channel" && /^[A-Za-z0-9_]{3,30}$/.test(id)) meta = await twitchChannelMeta(id);
    else if (platform === "youtube-channel" && /^UC[\w-]{20,24}$/.test(id)) {
      const { html, finalUrl } = await fetchText("https://www.youtube.com/channel/" + id + "/live");
      meta = Object.assign({ platform: "youtube-channel" }, parseYouTubeLive(html, finalUrl, id));
    }
    else if (platform === "youtube-channels") meta = await youtubeChannelsLive(id);
    else if (platform === "twitch-channels") meta = await twitchChannelsMeta(id);
    else meta = { ok: false, error: "bad parameters" };
  } catch (e) {
    meta = { ok: false, platform, id, error: String(e && e.message || e) };
  }
  return new Response(JSON.stringify(meta), {
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

// Pages Functions: /api/meta のときだけ実行される。
// ページ表示などの静的ファイル配信では実行されないため、
// Workers無料枠を消費するのは開始時刻取得とImport確認だけになる。
export async function onRequest(context) {
  return handleMeta(context.request);
}
