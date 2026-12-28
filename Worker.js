let statsTablesReady = false;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 0. CORS preflight for frontend API calls
    if (request.method === "OPTIONS" && url.pathname.startsWith("/api/")) {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type"
        }
      });
    }

    // 1. Image Proxy for WhatsApp Poster Share (CORS fix)
    if (url.pathname === "/img") {
      const imgUrl = url.searchParams.get("url");
      if (!imgUrl) return new Response("Missing url", { status: 400 });
      const imgRes = await fetch(imgUrl, { headers: { "User-Agent": "Mozilla/5.0" } });
      const headers = new Headers(imgRes.headers);
      headers.set("Access-Control-Allow-Origin", "*");
      return new Response(imgRes.body, { status: imgRes.status, headers });
    }

    // 1.5 IMDb Movie Name Suggestions (CORS enabled)
    if (url.pathname === "/api/suggest") {
      const q = (url.searchParams.get("q") || "").trim().toLowerCase();
      const corsHeaders = {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*"
      };
      if (q.length < 2) {
        return new Response("[]", { headers: corsHeaders });
      }
      try {
        const first = q[0];
        const imdbRes = await fetch(
          `https://v3.sg.media-imdb.com/suggestion/${encodeURIComponent(first)}/${encodeURIComponent(q)}.json`,
          { headers: { "User-Agent": "Mozilla/5.0" } }
        );
        if (!imdbRes.ok) {
          return new Response("[]", { headers: corsHeaders });
        }
        const d = await imdbRes.json();
        const list = (d.d || [])
          .filter(i => i.qid === "movie" || i.qid === "tvSeries" || i.qid === "tvMiniSeries")
          .slice(0, 6)
          .map(i => ({
            title: i.l || "",
            year: i.y || "",
            poster: i.i?.imageUrl || ""
          }));
        return new Response(JSON.stringify(list), { headers: corsHeaders });
      } catch {
        return new Response("[]", { headers: corsHeaders });
      }
    }

    // 1.7 Daily Visits & Verify Tracking (/api/track?type=visit|verify_start|verify_complete)
    if (url.pathname === "/api/track") {
      const corsHeaders = {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store"
      };
      let rawType = (url.searchParams.get("type") || "").trim().toLowerCase();
      if (!rawType && request.method === "POST") {
        try {
          const body = await request.json();
          rawType = String(body?.type || "").trim().toLowerCase();
        } catch {}
      }
      try {
        const result = await trackEvent(env, request, rawType);
        return new Response(JSON.stringify(result), {
          status: result.ok ? 200 : 400,
          headers: corsHeaders
        });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: err.message }), {
          status: 500,
          headers: corsHeaders
        });
      }
    }

    // 2. Dynamic Download Redirect (/dl/<msgId>?m=<movieId>&hash=<optional>)
    if (url.pathname.startsWith("/dl/")) {
      const msgId = url.pathname.slice(4).split("/")[0].trim();
      const movieId = (url.searchParams.get("m") || "").trim();
      const hash = (url.searchParams.get("hash") || "").trim();
      const cleanBot = (env.BOT_USERNAME || "").replace(/^@/, "");
      const botFallback = movieId
        ? `https://t.me/${cleanBot}?start=${encodeURIComponent(movieId)}`
        : `https://t.me/${cleanBot}`;

      if (!msgId) return Response.redirect(botFallback, 302);

      let directEnabled = true;
      let deadDomains = [];
      try {
        const { data } = await getFile(env, "settings.json");
        if (data && data.directEnabled === false) directEnabled = false;
        if (data && Array.isArray(data.deadDomains)) deadDomains = data.deadDomains;
      } catch {}

      const streamBase = (env.STREAM_URL || "").replace(/\/$/, "");
      if (!directEnabled || !streamBase || isDeadDomainUrl(streamBase, deadDomains)) {
        return Response.redirect(botFallback, 302);
      }

      const target = `${streamBase}/watch/${encodeURIComponent(msgId)}${hash ? `?hash=${encodeURIComponent(hash)}` : ""}`;
      return Response.redirect(target, 302);
    }

    if (request.method !== "POST") return new Response("OK");

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("OK");
    }

    // Handle inline button clicks (for /create & /delete pickers)
    if (update.callback_query) {
      ctx.waitUntil(handleCallbackQuery(update.callback_query, env));
      return new Response("OK");
    }

    const msg = update.message || update.channel_post;
    if (!msg) return new Response("OK");

    ctx.waitUntil(handleUpdate(url, msg, env));
    return new Response("OK");
  },

  async scheduled(event, env, ctx) {
    if (env.STREAM_URL) {
      await fetch(env.STREAM_URL).catch(() => {});
    }

    if (!env.DB) return;
    const now = Date.now();
    await env.DB.prepare("DELETE FROM seen_msgs WHERE expires_at <= ?").bind(now).run();
    await env.DB.prepare("DELETE FROM locks WHERE expires_at <= ?").bind(now).run();

    try {
      await ensureStatsTables(env);
      await env.DB.prepare("DELETE FROM daily_events WHERE day < ?").bind(getISTDate(-7)).run();
    } catch {}

    const { results } = await env.DB.prepare(
      "SELECT * FROM delete_queue WHERE delete_at <= ?"
    ).bind(now).all();

    if (!results || !results.length) return;

    for (const item of results) {
      const token = item.type === "bot" ? env.FILE_BOT_TOKEN : env.BOT_TOKEN;
      await fetch(`https://api.telegram.org/bot${token}/deleteMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: item.chat_id, message_id: item.msg_id })
      });

      if (item.send_again && item.movie_id) {
        const cleanBot = (env.BOT_USERNAME || "").replace(/^@/, "");
        await sendMsgWithToken(
          env.FILE_BOT_TOKEN,
          item.chat_id,
          "⚠️ <b>File removed after 10 mins (copyright safety).</b>\nNeed it again? Tap below:",
          "HTML",
          {
            inline_keyboard: [
              [{ text: "🔁 Get File Again", url: `https://t.me/${cleanBot}?start=${item.movie_id}` }]
            ]
          }
        );
      }

      await env.DB.prepare("DELETE FROM delete_queue WHERE id = ?").bind(item.id).run();
    }
  }
};

// === D1 DAILY ANALYTICS HELPERS ===
function getISTDate(offsetDays = 0) {
  const ms = Date.now() + 5.5 * 3600 * 1000 + offsetDays * 86400 * 1000;
  return new Date(ms).toISOString().slice(0, 10);
}

async function hashVisitor(request, day) {
  const ip = request.headers.get("CF-Connecting-IP") || "0.0.0.0";
  const ua = request.headers.get("User-Agent") || "";
  const raw = new TextEncoder().encode(`${day}|${ip}|${ua}`);
  const buf = await crypto.subtle.digest("SHA-256", raw);
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 24);
}

async function ensureStatsTables(env) {
  if (!env.DB || statsTablesReady) return;
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS daily_stats (
      day TEXT PRIMARY KEY,
      visits INTEGER DEFAULT 0,
      unique_visits INTEGER DEFAULT 0,
      verify_starts INTEGER DEFAULT 0,
      verify_completed INTEGER DEFAULT 0
    )
  `).run();
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS daily_events (
      day TEXT NOT NULL,
      visitor_hash TEXT NOT NULL,
      kind TEXT NOT NULL,
      PRIMARY KEY (day, visitor_hash, kind)
    )
  `).run();
  statsTablesReady = true;
}

async function trackEvent(env, request, rawType) {
  if (!env.DB) return { ok: false, error: "DB binding missing" };
  const typeMap = {
    visit: "visit",
    verify_start: "verify_starts",
    verify_complete: "verify_completed"
  };
  const col = typeMap[rawType];
  if (!col) return { ok: false, error: "Invalid type. Use visit, verify_start, or verify_complete" };

  await ensureStatsTables(env);
  const day = getISTDate(0);
  const vHash = await hashVisitor(request, day);

  await env.DB.prepare("INSERT OR IGNORE INTO daily_stats (day) VALUES (?)")
    .bind(day).run();

  const ins = await env.DB.prepare(
    "INSERT OR IGNORE INTO daily_events (day, visitor_hash, kind) VALUES (?, ?, ?)"
  ).bind(day, vHash, rawType).run();

  const isNew = ins.meta?.changes === 1 ? 1 : 0;

  if (rawType === "visit") {
    await env.DB.prepare(
      "UPDATE daily_stats SET visits = visits + 1, unique_visits = unique_visits + ? WHERE day = ?"
    ).bind(isNew, day).run();
  } else {
    await env.DB.prepare(
      `UPDATE daily_stats SET ${col} = ${col} + ? WHERE day = ?`
    ).bind(isNew, day).run();
  }

  return { ok: true, counted: rawType === "visit" ? true : Boolean(isNew) };
}

function formatStatsMessage(rows, totalUsers) {
  const today = getISTDate(0);
  const todayRow = rows.find(r => r.day === today) || {
    day: today,
    visits: 0,
    unique_visits: 0,
    verify_starts: 0,
    verify_completed: 0
  };
  const conv = todayRow.unique_visits > 0
    ? `${((todayRow.verify_completed / todayRow.unique_visits) * 100).toFixed(1)}%`
    : "0%";

  const lines = [
    `<b>📊 SKY HD Website Stats (IST)</b>`,
    `━━━━━━━━━━━━━━━━━━`,
    `<b>📅 Today (${todayRow.day})</b>`,
    `👁 Total Visits: <b>${todayRow.visits}</b>`,
    `👤 Unique Visitors: <b>${todayRow.unique_visits}</b>`,
    `🔐 Verify Started: <b>${todayRow.verify_starts}</b>`,
    `✅ Verify Completed: <b>${todayRow.verify_completed}</b> (<i>${conv}</i>)`,
    `🤖 File Bot Users: <b>${totalUsers}</b>`
  ];

  const prev = rows.filter(r => r.day !== today);
  if (prev.length) {
    lines.push(``, `<b>📆 Previous Days</b>`);
    for (const r of prev) {
      lines.push(`• <code>${r.day}</code> — 👥 ${r.unique_visits} (${r.visits}) | ✅ ${r.verify_completed}/${r.verify_starts}`);
    }
  }
  return lines.join("\n");
}

async function handleCallbackQuery(cb, env) {
  const fromId = String(cb.from?.id || "");
  if (fromId !== String(env.ADMIN_ID)) {
    await answerCallbackQuery(env, cb.id, "Unauthorized", true);
    return;
  }

  const parts = String(cb.data || "").split(":");

  // Interactive /delete menu callbacks
  if (parts[0] === "del") {
    await handleDeleteCallback(cb, env, parts);
    return;
  }

  if (parts[0] !== "pub" || parts.length < 3) {
    await answerCallbackQuery(env, cb.id, "Unknown action");
    return;
  }

  const targetKey = parts[1];
  const movieId = parts.slice(2).join(":");
  const adminChatId = String(cb.message?.chat?.id || env.ADMIN_ID);

  if (targetKey === "cancel") {
    if (cb.message?.message_id) {
      await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/deleteMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: adminChatId, message_id: cb.message.message_id })
      }).catch(() => {});
    }
    await answerCallbackQuery(env, cb.id, "Closed");
    return;
  }

  const { data, sha } = await getFile(env, "movies.json");
  const movie = data.find(m => String(m.id) === String(movieId));
  if (!movie) {
    await answerCallbackQuery(env, cb.id, `Movie ID ${movieId} not found`, true);
    return;
  }

  const targets = resolveCreateTargets(env, targetKey, movie.category, movie.audio);
  if (!targets || !targets.length) {
    await answerCallbackQuery(env, cb.id, "Target channel env variable set aagala", true);
    return;
  }

  const results = await postMovieToTargets(env, movie, targets, data, sha);
  const okList = results.filter(r => r.ok).map(r => r.label);
  const failList = results.filter(r => !r.ok).map(r => `${r.label} (${r.error})`);

  const toast = okList.length ? `Posted: ${okList.join(", ")} ✅` : `Failed ❌`;
  await answerCallbackQuery(env, cb.id, toast, !okList.length);

  const lines = [];
  if (okList.length) lines.push(`✅ Posted <b>${escapeHtml(movie.title)}</b> to: ${okList.map(escapeHtml).join(", ")}`);
  if (failList.length) lines.push(`❌ Failed: ${failList.map(escapeHtml).join("; ")}`);
  if (lines.length) await sendMessage(env, adminChatId, lines.join("\n"), null, "HTML");
}

async function handleUpdate(url, msg, env) {
  const chatId = String(msg.chat.id);
  const text = (msg.text || msg.caption || "").trim();

  if (env.DB && msg.message_id) {
    const seenKey = `seen_${chatId}_${msg.message_id}`;
    const already = await env.DB.prepare("SELECT 1 FROM seen_msgs WHERE k = ?").bind(seenKey).first();
    if (already) return;
    await env.DB.prepare("INSERT OR IGNORE INTO seen_msgs (k, expires_at) VALUES (?, ?)")
      .bind(seenKey, Date.now() + 300000).run();
  }

  // === 1. SEPARATE PUBLIC FILE BOT (/filebot) ===
  if (url.pathname === "/filebot" && env.FILE_BOT_TOKEN) {
    if (msg.chat.type !== "private") return;

    if (env.DB) {
      await env.DB.prepare("INSERT OR IGNORE INTO users (chat_id) VALUES (?)")
        .bind(chatId).run();
    }

    if (text.startsWith("/start ")) {
      const movieId = text.slice(7).trim();
      const chUser = (env.MAIN_CHANNEL_USER || "Sky_HD_MovieZ").replace(/^@/, "");
      const cleanBot = (env.BOT_USERNAME || "").replace(/^@/, "");

      if (env.MAIN_CHANNEL_ID) {
        const joined = await isUserJoined(env.FILE_BOT_TOKEN, env.MAIN_CHANNEL_ID, chatId);
        if (!joined) {
          const kb = {
            inline_keyboard: [
              [{ text: "📢 Join Main Channel", url: `https://t.me/${chUser}` }],
              [{ text: "🔄 Joined — Get Files", url: `https://t.me/${cleanBot}?start=${movieId}` }]
            ]
          };
          await sendMsgWithToken(
            env.FILE_BOT_TOKEN,
            chatId,
            "<b>⚠️ First Join our Main Channel to unlock files!</b>\n\nJoin pannitu keezha irukka <b>Joined — Get Files</b> button-a click pannunga.",
            "HTML",
            kb
          );
          return;
        }
      }

      const { data } = await getFile(env, "movies.json");
      const movie = data.find(m => String(m.id) === String(movieId));
      if (!movie) {
        await sendMsgWithToken(env.FILE_BOT_TOKEN, chatId, "Movie not found or removed. Check our website!");
        return;
      }

      const sentMsgIds = [];
      const postCaption = buildBoldCaption(env, movie);
      const photoToSend = movie.posterFileId || movie.poster;
      if (photoToSend) {
        const pRes = await sendPhotoWithToken(env.FILE_BOT_TOKEN, chatId, photoToSend, postCaption, "HTML");
        if (pRes?.ok && pRes.result?.message_id) sentMsgIds.push(pRes.result.message_id);
      }

      const fileMsgs = movie.fileMsgs || [];
      for (const f of fileMsgs) {
        const fileCaption =
          `<b>${escapeHtml(f.cleanName)}</b>\n\n` +
          `<b>${f.size} ➠ <a href="${f.shortUrl}">${f.shortUrl}</a></b>\n\n` +
          `<b>❤️‍🔥 Join : @${chUser}</b>`;
        const res = await copyMsgWithToken(env.FILE_BOT_TOKEN, chatId, env.SOURCE_CHANNEL_ID, f.msgId, fileCaption, "HTML");
        if (res?.ok && res.result?.message_id) sentMsgIds.push(res.result.message_id);
      }

      if (!fileMsgs.length) {
        await sendMsgWithToken(env.FILE_BOT_TOKEN, chatId, "File not attached yet. Please download directly from our website!");
        return;
      }

      const warnText =
        `<b>❗️❗️❗️IMPORTANT❗️❗️❗️</b>\n\n` +
        `This Movie File/Video will be deleted in <b>10 mins</b> 🫥 (Due to Copyright Issues).\n\n` +
        `Please forward this File/Video to your <b>Saved Messages</b> and Start Download there.`;
      const warnRes = await sendMsgWithToken(env.FILE_BOT_TOKEN, chatId, warnText, "HTML");
      if (warnRes?.ok && warnRes.result?.message_id) sentMsgIds.push(warnRes.result.message_id);

      if (env.DB) {
        const deleteAt = Date.now() + 10 * 60 * 1000;
        for (let i = 0; i < sentMsgIds.length; i++) {
          await env.DB.prepare(
            "INSERT INTO delete_queue (chat_id, msg_id, delete_at, type, send_again, movie_id) VALUES (?, ?, ?, ?, ?, ?)"
          ).bind(
            chatId,
            sentMsgIds[i],
            deleteAt,
            "bot",
            i === sentMsgIds.length - 1 ? 1 : 0,
            movieId
          ).run();
        }
      }
    } else {
      await sendMsgWithToken(env.FILE_BOT_TOKEN, chatId, "Welcome! Click 'Watch & Download' on our channel to get movies.");
    }
    return;
  }

  // === 2. SOURCE CHANNEL AUTO-HANDLER ===
  if (env.SOURCE_CHANNEL_ID && chatId === String(env.SOURCE_CHANNEL_ID)) {
    // A) Manual Poster Photo in Source Channel
    if (msg.photo && msg.photo.length) {
      const bestPhoto = msg.photo[msg.photo.length - 1];
      const cleanedText = stripLeadingUsername(text);
      const fieldTitle = cleanedText.match(/Title\s*:\s*(.+)/i);
      const fieldYear = cleanedText.match(/Year\s*:\s*(\d{4})/i);
      const fieldAudio = cleanedText.match(/Audio\s*:\s*(.+)/i);
      const fieldQuality = cleanedText.match(/Quality\s*:\s*(.+)/i);
      const fieldCat = cleanedText.match(/Category\s*:\s*(.+)/i);
      const titleMatch = cleanedText.match(/([A-Za-z0-9 .:'&-]+?)\s*\((\d{4})\)/);

      const rawTitle = stripLeadingUsername(
        fieldTitle ? fieldTitle[1].trim() : (titleMatch ? titleMatch[1].trim() : cleanedText.split("\n")[0].trim())
      );
      const rawYear = fieldYear ? fieldYear[1] : (titleMatch ? titleMatch[2] : "2026");
      if (!rawTitle) return;

      const slug = `${toSlug(rawTitle)}-${rawYear}`;
      const posterPath = `posters/${slug}.jpg`;
      const tgFileUrl = await getTgFileUrl(env, bestPhoto.file_id);
      const imgRes = await fetch(tgFileUrl);
      const base64Img = arrayBufferToBase64(await imgRes.arrayBuffer());

      await putRawFile(env, posterPath, base64Img, `Upload poster ${rawTitle} (${rawYear})`);
      const baseUrl = (env.SITE_URL || `https://${env.GH_OWNER}.github.io/${env.GH_REPO}`).replace(/\/$/, "");
      const posterUrl = `${baseUrl}/${posterPath}`;

      const meta = await fetchTmdbDetails(env, rawTitle, rawYear, false);
      const category = fieldCat
        ? normalizeCategory(fieldCat[1].trim())
        : (meta?.category || detectCategory(cleanedText, fieldAudio ? fieldAudio[1] : ""));

      const { data, sha } = await getFile(env, "movies.json");
      let movie = findMovieMatch(data, rawTitle, rawYear);
      if (movie) {
        movie.poster = posterUrl;
        movie.posterPath = posterPath;
        movie.posterFileId = bestPhoto.file_id;
        movie.updatedAt = Date.now();
        if (fieldYear) movie.year = rawYear;
        if (fieldAudio) movie.audio = fieldAudio[1].trim();
        if (fieldQuality) movie.quality = cleanQualityText(fieldQuality[1].trim());
        if (fieldCat || meta?.category) movie.category = category;
        if (meta?.rating) movie.rating = meta.rating;
        if (meta?.overview) movie.overview = meta.overview;
        if (meta?.cast?.length) movie.cast = meta.cast;
        data.splice(data.indexOf(movie), 1);
        data.unshift(movie);
      } else {
        movie = {
          id: String(Date.now()).slice(-6),
          title: meta?.officialTitle || rawTitle,
          year: rawYear,
          audio: fieldAudio ? fieldAudio[1].trim() : "Tamil",
          quality: fieldQuality ? cleanQualityText(fieldQuality[1].trim()) : "HQ HD",
          category,
          rating: meta?.rating || "",
          overview: meta?.overview || "",
          cast: meta?.cast || [],
          poster: posterUrl,
          posterPath,
          posterFileId: bestPhoto.file_id,
          links: {},
          shortLinks: {},
          seasons: {},
          fileMsgs: [],
          channelPostId: null,
          mainPostId: null,
          catChannel: null,
          updatedAt: Date.now()
        };
        data.unshift(movie);
      }
      await putFile(env, "movies.json", data, sha, `Set poster ${rawTitle} (${rawYear})`);
      return;
    }

    // B) Movie / Series File + Link posted (or direct file if STREAM_URL is set)
    const hasLinkPost = /(?:➠|➡|→|⇒)/.test(text) && /https?:\/\/\S+/.test(text);
    const hasDirectFileWithStream = Boolean(env.STREAM_URL && (msg.document || msg.video) && text);

    if (hasLinkPost || hasDirectFileWithStream) {
      const parsed = parseMkvPost(text);
      const isSeries = Boolean(parsed.season && parsed.episode);
      const meta = await fetchTmdbDetails(env, parsed.title, parsed.year, isSeries);

      const finalTitle = meta?.officialTitle || parsed.title;
      const finalCategory = isSeries
        ? "Web Series"
        : (parsed.quality === "Theatre Print"
            ? "Theatre"
            : (parsed.audio && !/\btamil\b/i.test(parsed.audio) && (meta?.category !== "Hollywood")
                ? "Other Language"
                : (meta?.category || parsed.category)));

      const { data, sha } = await getFile(env, "movies.json");
      let movie = findMovieMatch(data, finalTitle, parsed.year) || findMovieMatch(data, parsed.title, parsed.year);

      if (!movie) {
        const posterUrl = meta?.poster || `https://via.placeholder.com/400x600/0b121b/00e08a?text=${encodeURIComponent(finalTitle)}`;
        movie = {
          id: String(Date.now()).slice(-6),
          title: finalTitle,
          year: parsed.year,
          audio: parsed.audio,
          quality: parsed.quality,
          category: finalCategory,
          rating: meta?.rating || "",
          overview: meta?.overview || "",
          cast: meta?.cast || [],
          poster: posterUrl,
          posterPath: null,
          posterFileId: null,
          links: {},
          shortLinks: {},
          seasons: {},
          fileMsgs: [],
          channelPostId: null,
          mainPostId: null,
          catChannel: null,
          updatedAt: Date.now()
        };
        data.unshift(movie);
      } else {
        if ((!movie.poster || movie.poster.includes("via.placeholder.com")) && meta?.poster) {
          movie.poster = meta.poster;
        }
        if (meta?.rating && !movie.rating) movie.rating = meta.rating;
        if (meta?.overview && !movie.overview) movie.overview = meta.overview;
        if (meta?.cast?.length && (!movie.cast || !movie.cast.length)) movie.cast = meta.cast;
        movie.year = parsed.year || movie.year;
        if (parsed.audio && (parsed.audio.includes("+") || !movie.audio)) movie.audio = parsed.audio;
        if (parsed.quality) movie.quality = parsed.quality;
        movie.category = finalCategory;
        movie.updatedAt = Date.now();
        data.splice(data.indexOf(movie), 1);
        data.unshift(movie);
      }

      const workerBase = (env.WORKER_URL || url.origin).replace(/\/$/, "");
      const activeDirectUrl = (env.STREAM_URL && (msg.document || msg.video))
        ? `${workerBase}/dl/${msg.message_id}?m=${movie.id}`
        : parsed.directUrl;
      const shortUrl = await shortenVpLink(env, activeDirectUrl);

      if (isSeries) {
        movie.category = "Web Series";
        movie.seasons = movie.seasons || {};
        movie.seasons[parsed.season] = movie.seasons[parsed.season] || {};
        movie.seasons[parsed.season][parsed.episode] = movie.seasons[parsed.season][parsed.episode] || {};
        movie.seasons[parsed.season][parsed.episode][parsed.size] = activeDirectUrl;
        movie.seasons[parsed.season][parsed.episode] = sortLinksBySize(movie.seasons[parsed.season][parsed.episode]);
      } else {
        movie.links = movie.links || {};
        movie.shortLinks = movie.shortLinks || {};
        movie.links[parsed.size] = activeDirectUrl;
        movie.shortLinks[parsed.size] = shortUrl;
        movie.links = sortLinksBySize(movie.links);
        movie.shortLinks = sortLinksBySize(movie.shortLinks);
      }

      movie.fileMsgs = movie.fileMsgs || [];
      if (msg.document || msg.video) {
        const tag = isSeries ? `${parsed.season}${parsed.episode} ${parsed.size}` : parsed.size;
        movie.fileMsgs = movie.fileMsgs.filter(f => f.size !== tag);
        movie.fileMsgs.push({
          msgId: msg.message_id,
          size: tag,
          cleanName: parsed.cleanName,
          shortUrl
        });
        movie.fileMsgs.sort((a, b) => {
          const [ea] = String(a.size).split(" ");
          const [eb] = String(b.size).split(" ");
          if (/^S\d+/i.test(ea) && /^S\d+/i.test(eb) && ea !== eb) return ea.localeCompare(eb);
          return compareSizeKeys(a.size, b.size);
        });
      }

      const lockKey = `lock_${toSlug(movie.title)}_${movie.year}`;
      if (env.DB && !movie.channelPostId) {
        const row = await env.DB.prepare("SELECT val FROM locks WHERE k = ?").bind(lockKey).first();
        if (row?.val) movie.channelPostId = Number(row.val);
      }

      const caption = buildBoldCaption(env, movie);
      const photoToSend = movie.posterFileId || movie.poster;
      const replyMarkup = buildChannelButtons(env, movie.id);

      const targetCh = pickChannel(env, movie.category, movie.audio);
      if (targetCh) {
        if (!movie.channelPostId) {
          let sent = await sendPhoto(env, targetCh, photoToSend, caption, "HTML", replyMarkup);
          if (!sent?.ok) sent = await sendMessage(env, targetCh, caption, null, "HTML", replyMarkup);
          if (sent?.ok && sent.result?.message_id) {
            movie.channelPostId = sent.result.message_id;
            movie.catChannel = targetCh;
            if (env.DB) {
              await env.DB.prepare("INSERT OR REPLACE INTO locks (k, val, expires_at) VALUES (?, ?, ?)")
                .bind(lockKey, String(sent.result.message_id), Date.now() + 60 * 60 * 1000).run();
            }
          }
        } else {
          await editPhotoCaption(env, targetCh, movie.channelPostId, caption, "HTML", replyMarkup);
        }
      }

      if (env.MAIN_CHANNEL_ID && !movie.mainPostId) {
        const mainSent = await sendPhoto(env, env.MAIN_CHANNEL_ID, photoToSend, caption, "HTML", replyMarkup);
        if (mainSent?.ok && mainSent.result?.message_id) {
          movie.mainPostId = mainSent.result.message_id;
          if (env.DB) {
            await env.DB.prepare(
              "INSERT INTO delete_queue (chat_id, msg_id, delete_at, type, send_again, movie_id) VALUES (?, ?, ?, ?, ?, ?)"
            ).bind(
              String(env.MAIN_CHANNEL_ID),
              mainSent.result.message_id,
              Date.now() + 12 * 60 * 60 * 1000,
              "channel",
              0,
              null
            ).run();
          }
        }
      }

      await putFile(env, "movies.json", data, sha, `Add ${movie.title} (${movie.year}) ${parsed.size}`);
      return;
    }
    return;
  }

  // === 3. ADMIN PRIVATE COMMANDS ===
  const fromId = msg.from ? String(msg.from.id) : "";
  if (fromId !== String(env.ADMIN_ID)) return;

  if (text === "/start") {
    await sendMessage(env, chatId,
      "SKY HD Admin Bot Active! (Use , or | between values)\n\n" +
      "/stats - Daily visits & verify stats (optional: /stats 14)\n" +
      "/list - Neat movies list (tap ID to copy)\n" +
      "/delete - Interactive Category → Multi-Select Delete Menu\n" +
      "/delete ID,ID,ID - Bulk delete (Main + Category + GitHub poster)\n" +
      "/create ID - Poster preview + channel picker buttons\n" +
      "/create ID, main|tamil|hollywood|webseries|theatre|other|both|@ch\n" +
      "/users - Check File Bot users count\n" +
      "/broadcast ID - Broadcast selected movie\n" +
      "/merge KEEP_ID, REMOVE_ID - Merge duplicate movies\n" +
      "/verify on | off - Website daily verify\n" +
      "/direct on | off - Direct download links\n" +
      "/killdomain DOMAIN - Route dead domain to Telegram Bot\n" +
      "/revivedomain DOMAIN - Restore domain from dead list\n" +
      "/deaddomains - View blocked domains list\n" +
      "/setposter ID, IMAGE_URL - Update poster via link\n" +
      "Reply to a Photo with /setposter ID - Update poster via image\n" +
      "/setcat ID, Tamil/Hollywood/Web Series/Theatre/Other Language\n" +
      "/editlink ID, Size, NewDirectURL\n" +
      "/sethowto URL\n" +
      "/imdb ID, tt1234567"
    );
    return;
  }

  if (text === "/stats" || text.startsWith("/stats ")) {
    if (!env.DB) {
      await sendMessage(env, chatId, "D1 DB binding not found.");
      return;
    }
    await ensureStatsTables(env);
    const daysArg = parseInt(text.slice(6).trim(), 10);
    const limit = Number.isFinite(daysArg) && daysArg > 0 ? Math.min(daysArg, 30) : 7;
    const { results } = await env.DB.prepare(
      "SELECT * FROM daily_stats ORDER BY day DESC LIMIT ?"
    ).bind(limit).all();
    const userRow = await env.DB.prepare("SELECT COUNT(*) AS total FROM users").first();
    await sendMessage(env, chatId, formatStatsMessage(results || [], userRow?.total || 0), null, "HTML");
    return;
  }

  if (text === "/users") {
    if (!env.DB) {
      await sendMessage(env, chatId, "D1 DB binding not found.");
      return;
    }
    const row = await env.DB.prepare("SELECT COUNT(*) AS total FROM users").first();
    await sendMessage(env, chatId, `👥 Total File Bot Users: <b>${row?.total || 0}</b>`, null, "HTML");
    return;
  }

  if (text.startsWith("/broadcast ")) {
    const movieId = text.slice(11).trim();
    const { data } = await getFile(env, "movies.json");
    const movie = data.find(m => String(m.id) === String(movieId));
    if (!movie) {
      await sendMessage(env, chatId, `Movie ID ${movieId} not found.`);
      return;
    }
    if (!env.DB) return;
    const { results } = await env.DB.prepare("SELECT chat_id FROM users").all();
    const caption = buildBoldCaption(env, movie);
    const photo = movie.posterFileId || movie.poster;
    const base = (env.SITE_URL || `https://${env.GH_OWNER}.github.io/${env.GH_REPO}`).replace(/\/$/, "");
    const kb = {
      inline_keyboard: [
        [{ text: "🌐 Watch & Download", url: `${base}/?movie=${movie.id}` }]
      ]
    };

    let sentCount = 0;
    for (const row of (results || [])) {
      const uid = row.chat_id;
      const res = await sendPhotoWithToken(env.FILE_BOT_TOKEN, uid, photo, caption, "HTML", kb);
      if (res?.ok) sentCount++;
    }
    await sendMessage(env, chatId, `📢 Broadcasted <b>${escapeHtml(movie.title)}</b> to <b>${sentCount}/${(results || []).length}</b> users!`, null, "HTML");
    return;
  }

  if (text === "/create" || text.startsWith("/create ")) {
    const [movieId, rawTarget] = splitArgs(text.slice(7), 2);
    if (!movieId) {
      await sendMessage(
        env,
        chatId,
        "Usage:\n• /create ID (preview + channel buttons)\n• /create ID, main\n• /create ID, tamil / hollywood / webseries / theatre / other / both\n• /create ID, @channelusername (or -100xxxxxxxxxx)"
      );
      return;
    }

    const { data, sha } = await getFile(env, "movies.json");
    const movie = data.find(m => String(m.id) === String(movieId));
    if (!movie) {
      await sendMessage(env, chatId, `Movie ID ${movieId} not found.`);
      return;
    }

    if (!rawTarget) {
      const caption = buildBoldCaption(env, movie);
      const photoToSend = movie.posterFileId || movie.poster;
      const kb = buildCreateTargetKeyboard(movie.id);
      let preview = photoToSend
        ? await sendPhoto(env, chatId, photoToSend, caption, "HTML", kb)
        : await sendMessage(env, chatId, caption, null, "HTML", kb);
      if (!preview?.ok && photoToSend) {
        await sendMessage(env, chatId, caption, null, "HTML", kb);
      }
      return;
    }

    const targets = resolveCreateTargets(env, rawTarget, movie.category, movie.audio);
    if (targets === null) {
      await sendMessage(
        env,
        chatId,
        `Invalid target: <code>${escapeHtml(rawTarget)}</code>\nUse: main, tamil, hollywood, webseries, theatre, other, both, @channel, or -100xxxxxxxxxx`,
        null,
        "HTML"
      );
      return;
    }
    if (!targets.length) {
      await sendMessage(env, chatId, "Andha target channel ID Cloudflare Variables-la set aagala.");
      return;
    }

    const results = await postMovieToTargets(env, movie, targets, data, sha);
    const lines = results.map(r =>
      r.ok
        ? `✅ Posted <b>${escapeHtml(movie.title)}</b> to <b>${escapeHtml(r.label)}</b>`
        : `❌ Failed (${escapeHtml(r.label)}): ${escapeHtml(r.error)}`
    );
    await sendMessage(env, chatId, lines.join("\n"), null, "HTML");
    return;
  }

  if (text.startsWith("/merge ")) {
    const [keepId, removeId] = splitArgs(text.slice(7), 2);
    if (!keepId || !removeId || keepId === removeId) {
      await sendMessage(env, chatId, "Usage: /merge KEEP_ID, REMOVE_ID");
      return;
    }

    const { data, sha } = await getFile(env, "movies.json");
    const keep = data.find(m => String(m.id) === String(keepId));
    const remove = data.find(m => String(m.id) === String(removeId));

    if (!keep || !remove) {
      await sendMessage(env, chatId, "ID find aagala. /list pottu correct ID check pannunga.");
      return;
    }

    keep.fileMsgs = keep.fileMsgs || [];
    for (const f of (remove.fileMsgs || [])) {
      const exists = keep.fileMsgs.some(x => x.msgId === f.msgId || x.size === f.size);
      if (!exists) keep.fileMsgs.push(f);
    }
    keep.fileMsgs.sort((a, b) => {
      const [ea] = String(a.size).split(" ");
      const [eb] = String(b.size).split(" ");
      if (/^S\d+/i.test(ea) && /^S\d+/i.test(eb) && ea !== eb) return ea.localeCompare(eb);
      return compareSizeKeys(a.size, b.size);
    });

    keep.links = sortLinksBySize({ ...(remove.links || {}), ...(keep.links || {}) });
    keep.shortLinks = sortLinksBySize({ ...(remove.shortLinks || {}), ...(keep.shortLinks || {}) });

    if (remove.seasons && typeof remove.seasons === "object") {
      keep.seasons = keep.seasons || {};
      for (const [sKey, eps] of Object.entries(remove.seasons)) {
        keep.seasons[sKey] = keep.seasons[sKey] || {};
        for (const [eKey, sizes] of Object.entries(eps || {})) {
          keep.seasons[sKey][eKey] = sortLinksBySize({
            ...(sizes || {}),
            ...(keep.seasons[sKey][eKey] || {})
          });
        }
      }
    }

    if ((!keep.poster || keep.poster.includes("via.placeholder.com")) && remove.poster && !remove.poster.includes("via.placeholder.com")) {
      keep.poster = remove.poster;
      keep.posterPath = remove.posterPath || null;
      keep.posterFileId = remove.posterFileId || null;
    }
    if (!keep.rating && remove.rating) keep.rating = remove.rating;
    if (!keep.overview && remove.overview) keep.overview = remove.overview;
    if ((!keep.cast || !keep.cast.length) && remove.cast?.length) keep.cast = remove.cast;
    keep.updatedAt = Date.now();

    const newData = data.filter(m => String(m.id) !== String(removeId));
    await putFile(env, "movies.json", newData, sha, `Merge ${removeId} into ${keepId}`);

    await deleteMovieFromChannels(env, remove);
    await updateChannelPosters(env, keep);

    await sendMessage(
      env,
      chatId,
      `✅ Merged <b>${escapeHtml(remove.title)}</b> (${removeId}) into <b>${escapeHtml(keep.title)}</b> (${keepId}).\nTotal files: ${keep.fileMsgs.length}`,
      null,
      "HTML"
    );
    return;
  }

  if (text.startsWith("/setposter ")) {
    const rest = text.slice(11).trim();
    const hasReplyPhoto = msg.reply_to_message && msg.reply_to_message.photo && msg.reply_to_message.photo.length;

    if (hasReplyPhoto) {
      const id = splitArgs(rest, 2)[0] || "";
      const { data, sha } = await getFile(env, "movies.json");
      const m = data.find(x => String(x.id) === String(id));
      if (!m) { await sendMessage(env, chatId, `Movie ID ${id} not found.`); return; }

      const photos = msg.reply_to_message.photo;
      const bestPhoto = photos[photos.length - 1];
      const slug = `${toSlug(m.title)}-${m.year || "2026"}`;
      const posterPath = `posters/${slug}.jpg`;

      const tgFileUrl = await getTgFileUrl(env, bestPhoto.file_id);
      const imgRes = await fetch(tgFileUrl);
      const base64Img = arrayBufferToBase64(await imgRes.arrayBuffer());
      await putRawFile(env, posterPath, base64Img, `Update poster ${m.title}`);

      const baseUrl = (env.SITE_URL || `https://${env.GH_OWNER}.github.io/${env.GH_REPO}`).replace(/\/$/, "");
      m.poster = `${baseUrl}/${posterPath}?v=${Date.now()}`;
      m.posterPath = posterPath;
      m.posterFileId = bestPhoto.file_id;
      await putFile(env, "movies.json", data, sha, `Update poster via reply ${id}`);
      await updateChannelPosters(env, m);
      await sendMessage(env, chatId, `Updated poster from replied image for <b>${escapeHtml(m.title)}</b>! ✅`, null, "HTML");
      return;
    }

    const [id, imgUrl] = splitArgs(rest, 2);
    if (!id || !imgUrl) {
      await sendMessage(env, chatId, "Usage:\n1) /setposter ID, https://image-url.jpg\n2) Or reply to a photo with: /setposter ID");
      return;
    }
    const { data, sha } = await getFile(env, "movies.json");
    const m = data.find(x => String(x.id) === String(id));
    if (!m) { await sendMessage(env, chatId, `Movie ID ${id} not found.`); return; }
    m.poster = imgUrl;
    m.posterFileId = null;
    await putFile(env, "movies.json", data, sha, `Update poster ${id}`);
    await updateChannelPosters(env, m);
    await sendMessage(env, chatId, `Updated poster for ${m.title}! ✅`);
    return;
  }

  if (text === "/verify on" || text === "/verify off") {
    const enabled = text === "/verify on";
    const { data, sha } = await getFile(env, "settings.json");
    data.verifyEnabled = enabled;
    await putFile(env, "settings.json", data, sha, `Set verify ${enabled ? "ON" : "OFF"}`);
    await sendMessage(env, chatId, `Website Daily Verify is now: ${enabled ? "ON ✅" : "OFF (Direct Download) 🔓"}`);
    return;
  }

  if (text === "/direct on" || text === "/direct off") {
    const enabled = text === "/direct on";
    const { data, sha } = await getFile(env, "settings.json");
    data.directEnabled = enabled;
    await putFile(env, "settings.json", data, sha, `Set direct ${enabled ? "ON" : "OFF"}`);
    await sendMessage(env, chatId, `Direct Download Links are now: ${enabled ? "ON ✅" : "OFF (Redirecting to Telegram Bot) 🤖"}`);
    return;
  }

  if (text === "/killdomain" || text.startsWith("/killdomain ")) {
    const domain = extractHostname(text.slice(11).trim());
    if (!domain) {
      await sendMessage(env, chatId, "Usage: /killdomain omgxserver2.workers.dev\n(Alladhu broken link-a apdiye paste pannalam)");
      return;
    }
    const { data, sha } = await getFile(env, "settings.json");
    data.deadDomains = Array.isArray(data.deadDomains) ? data.deadDomains : [];
    const exists = data.deadDomains.some(d => extractHostname(d) === domain);
    if (!exists) {
      data.deadDomains.push(domain);
      await putFile(env, "settings.json", data, sha, `Kill domain ${domain}`);
    }
    const listStr = data.deadDomains.map(d => `• <code>${escapeHtml(d)}</code>`).join("\n");
    await sendMessage(
      env,
      chatId,
      `🚫 Killed domain: <code>${escapeHtml(domain)}</code>\nAndha domain links ellam ippo Telegram Bot-ku redirect aagum.\n\n<b>Dead Domains (${data.deadDomains.length}):</b>\n${listStr}`,
      null,
      "HTML"
    );
    return;
  }

  if (text === "/revivedomain" || text.startsWith("/revivedomain ")) {
    const domain = extractHostname(text.slice(13).trim());
    if (!domain) {
      await sendMessage(env, chatId, "Usage: /revivedomain omgxserver2.workers.dev");
      return;
    }
    const { data, sha } = await getFile(env, "settings.json");
    data.deadDomains = Array.isArray(data.deadDomains) ? data.deadDomains : [];
    const before = data.deadDomains.length;
    data.deadDomains = data.deadDomains.filter(d => extractHostname(d) !== domain);
    if (data.deadDomains.length === before) {
      const current = data.deadDomains.length
        ? data.deadDomains.map(d => `• <code>${escapeHtml(d)}</code>`).join("\n")
        : "None";
      await sendMessage(env, chatId, `<code>${escapeHtml(domain)}</code> list-la illa.\n\n<b>Current Dead Domains:</b>\n${current}`, null, "HTML");
      return;
    }
    await putFile(env, "settings.json", data, sha, `Revive domain ${domain}`);
    const listStr = data.deadDomains.length
      ? data.deadDomains.map(d => `• <code>${escapeHtml(d)}</code>`).join("\n")
      : "None (All domains active ✅)";
    await sendMessage(
      env,
      chatId,
      `✅ Revived domain: <code>${escapeHtml(domain)}</code>\n\n<b>Dead Domains (${data.deadDomains.length}):</b>\n${listStr}`,
      null,
      "HTML"
    );
    return;
  }

  if (text === "/deaddomains") {
    const { data } = await getFile(env, "settings.json");
    const list = Array.isArray(data.deadDomains) ? data.deadDomains : [];
    const msgText = list.length
      ? `🚫 <b>Dead Domains (${list.length}):</b>\n` + list.map(d => `• <code>${escapeHtml(d)}</code>`).join("\n")
      : "✅ No dead domains. Ellaa direct links-um active-ah irukku.";
    await sendMessage(env, chatId, msgText, null, "HTML");
    return;
  }

  if (text === "/list" || text.startsWith("/list ")) {
    const countArg = parseInt(text.slice(5).trim(), 10);
    const limit = Number.isFinite(countArg) && countArg > 0 ? Math.min(countArg, 50) : 30;
    const { data } = await getFile(env, "movies.json");
    const slice = data.slice(0, limit).reverse();
    const header = `<b>🎬 Movies List (${slice.length})</b>\n━━━━━━━━━━━━━━━━━━\n\n`;
    const rows = slice.map(m =>
      `${getCatEmoji(m.category)} <b>${escapeHtml(m.title)}</b> (${escapeHtml(m.year || "")})\n` +
      `🆔 <code>${escapeHtml(m.id)}</code>  •  📂 ${escapeHtml(m.category || "Tamil")}`
    );
    const output = [];
    let totalLen = header.length;
    for (let i = rows.length - 1; i >= 0; i--) {
      if (totalLen + rows[i].length + 2 > 3950) break;
      output.unshift(rows[i]);
      totalLen += rows[i].length + 2;
    }
    await sendMessage(env, chatId, header + (output.join("\n\n") || "Empty."), null, "HTML");
    return;
  }

  // === /setcat (Update category + quality + safe move between channels) ===
  if (text.startsWith("/setcat ")) {
    const [id, newCat] = splitArgs(text.slice(8), 2);
    if (!id || !newCat) {
      await sendMessage(env, chatId, "Usage: /setcat ID, Tamil/Hollywood/Web Series/Theatre/Other Language");
      return;
    }
    const { data, sha } = await getFile(env, "movies.json");
    const m = data.find(x => String(x.id) === String(id));
    if (!m) { await sendMessage(env, chatId, "Movie ID not found."); return; }

    const oldCategory = m.category || "Tamil";
    const oldAudio = m.audio || "";
    const oldCh = m.catChannel || pickChannel(env, oldCategory, oldAudio);
    const oldMsgId = m.channelPostId;

    const targetCategory = normalizeCategory(newCat);
    m.category = targetCategory;
    if (targetCategory === "Theatre") {
      m.quality = "Theatre Print";
    } else if (oldCategory === "Theatre" && m.quality === "Theatre Print") {
      m.quality = "HQ HD";
    }
    m.updatedAt = Date.now();

    // Pass empty audio so explicit /setcat strictly uses targetCategory channel
    const newCh = pickChannel(env, targetCategory, "");
    const lines = [`✅ <b>${escapeHtml(m.title)}</b>: ${escapeHtml(oldCategory)} → <b>${escapeHtml(targetCategory)}</b>`];
    let movedChannel = false;

    if (oldMsgId && oldCh && newCh && String(oldCh) !== String(newCh)) {
      const caption = buildBoldCaption(env, m);
      const photoToSend = m.posterFileId || m.poster;
      const replyMarkup = buildChannelButtons(env, m.id);

      // 1. Post to new channel FIRST (keeps old post safe if send fails)
      let sent = photoToSend
        ? await sendPhoto(env, newCh, photoToSend, caption, "HTML", replyMarkup)
        : await sendMessage(env, newCh, caption, null, "HTML", replyMarkup);
      if (!sent?.ok && photoToSend) {
        sent = await sendMessage(env, newCh, caption, null, "HTML", replyMarkup);
      }

      if (sent?.ok && sent.result?.message_id) {
        m.channelPostId = sent.result.message_id;
        m.catChannel = newCh;
        movedChannel = true;

        if (env.DB) {
          const lockKey = `lock_${toSlug(m.title)}_${m.year}`;
          await env.DB.prepare("INSERT OR REPLACE INTO locks (k, val, expires_at) VALUES (?, ?, ?)")
            .bind(lockKey, String(sent.result.message_id), Date.now() + 60 * 60 * 1000).run();
        }

        // 2. Delete from old channel ONLY after new post succeeds
        const delRes = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/deleteMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: oldCh, message_id: Number(oldMsgId) })
        }).then(r => r.json()).catch(err => ({ ok: false, description: err.message }));

        if (delRes?.ok) {
          lines.push(`🔁 Old channel deleted &amp; moved to <code>${escapeHtml(String(newCh))}</code>`);
        } else {
          lines.push(`✅ Posted to <code>${escapeHtml(String(newCh))}</code>`);
          lines.push(`⚠️ Old channel delete failed: ${escapeHtml(delRes?.description || "unknown error")} (manual-ah delete pannunga)`);
        }
      } else {
        lines.push(`⚠️ New channel post failed (${escapeHtml(sent?.description || "error")}) — old channel post kept safe.`);
      }
    } else if (!oldMsgId) {
      lines.push(`ℹ️ Old category post illa (website updated). Post panna <code>/create ${escapeHtml(m.id)}</code> podunga.`);
    }

    await putFile(env, "movies.json", data, sha, `Change category ${id} to ${targetCategory}`);
    await updateChannelPosters(env, m, movedChannel);
    await sendMessage(env, chatId, lines.join("\n"), null, "HTML");
    return;
  }

  // === /delete (Interactive Menu OR Bulk /delete id1,id2,id3) ===
  if (text === "/delete" || text.startsWith("/delete ")) {
    const arg = text.replace(/^\/delete\s*/i, "").trim();
    const { data, sha } = await getFile(env, "movies.json");

    if (!arg) {
      await sendDeleteCategoryMenu(env, chatId, data);
      return;
    }

    const ids = [...new Set(arg.split(/[\s,]+/).map(s => s.trim()).filter(Boolean))];
    if (!ids.length) {
      await sendDeleteCategoryMenu(env, chatId, data);
      return;
    }

    const res = await bulkDeleteMovies(env, data, sha, ids);
    await sendMessage(env, chatId, formatDeleteResult(res), null, "HTML");
    return;
  }

  if (text.startsWith("/editlink ")) {
    const [id, size, newUrl] = splitArgs(text.slice(10), 3);
    if (!id || !size || !newUrl) {
      await sendMessage(env, chatId, "Usage: /editlink ID, Size, NewDirectURL");
      return;
    }
    const { data, sha } = await getFile(env, "movies.json");
    const m = data.find(x => String(x.id) === String(id));
    if (!m) { await sendMessage(env, chatId, "Movie ID not found."); return; }
    m.links = m.links || {};
    m.links[size] = newUrl;
    m.shortLinks = m.shortLinks || {};
    m.shortLinks[size] = await shortenVpLink(env, newUrl);
    m.links = sortLinksBySize(m.links);
    m.shortLinks = sortLinksBySize(m.shortLinks);
    await putFile(env, "movies.json", data, sha, `Update ${id} ${size}`);
    await sendMessage(env, chatId, `Updated ${m.title} (${size}) + new shortlink!`);
    return;
  }

  if (text.startsWith("/sethowto ")) {
    const urlStr = text.slice(10).trim();
    const { data, sha } = await getFile(env, "settings.json");
    data.howto = urlStr;
    await putFile(env, "settings.json", data, sha, "Update howto");
    await sendMessage(env, chatId, "Updated How To Verify link!");
    return;
  }

  if (text.startsWith("/imdb ")) {
    const [id, rawImdb] = splitArgs(text.slice(6), 2);
    const imdbMatch = String(rawImdb || "").match(/tt\d+/i);
    if (!id || !imdbMatch) {
      await sendMessage(env, chatId, "Usage: /imdb MOVIE_ID, tt1234567");
      return;
    }
    const imdbId = imdbMatch[0].toLowerCase();
    const { data, sha } = await getFile(env, "movies.json");
    const m = data.find(x => String(x.id) === String(id));
    if (!m) {
      await sendMessage(env, chatId, `Movie ID ${id} not found.`);
      return;
    }

    const meta = await fetchByImdbId(env, imdbId);
    if (!meta) {
      await sendMessage(env, chatId, `Could not find details for ${imdbId} on TMDB.`);
      return;
    }

    const oldCategory = m.category;
    const oldAudio = m.audio;
    m.imdbId = imdbId;
    if (meta.officialTitle) m.title = meta.officialTitle;
    if (meta.year) m.year = meta.year;
    if (meta.poster) {
      m.poster = meta.poster;
      m.posterFileId = null;
      m.posterPath = null;
    }
    if (meta.rating) m.rating = meta.rating;
    if (meta.overview) m.overview = meta.overview;
    if (meta.cast?.length) m.cast = meta.cast;
    if (meta.category) m.category = meta.category;
    m.updatedAt = Date.now();

    const oldCh = m.catChannel || pickChannel(env, oldCategory, oldAudio);
    const newCh = pickChannel(env, m.category, m.audio);
    let movedCategory = false;

    if (oldCh && newCh && oldCh !== newCh && m.channelPostId) {
      try {
        await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/deleteMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: oldCh, message_id: m.channelPostId })
        });
      } catch {}

      const caption = buildBoldCaption(env, m);
      const photoToSend = m.posterFileId || m.poster;
      const replyMarkup = buildChannelButtons(env, m.id);
      const sent = await sendPhoto(env, newCh, photoToSend, caption, "HTML", replyMarkup);
      if (sent?.ok && sent.result?.message_id) {
        m.channelPostId = sent.result.message_id;
        m.catChannel = newCh;
      }
      movedCategory = true;
    }

    await putFile(env, "movies.json", data, sha, `IMDb sync ${m.title} (${imdbId})`);
    await updateChannelPosters(env, m, movedCategory);
    await sendMessage(
      env,
      chatId,
      `✅ Updated from <b>${imdbId}</b>!\n🎬 <b>${escapeHtml(m.title)}</b> (${m.year})\n⭐ Rating: ${m.rating || "N/A"} | 📂 ${m.category}\n👥 Cast: ${m.cast?.length || 0} actors loaded`,
      null,
      "HTML"
    );
    return;
  }
}

function getCatEmoji(cat) {
  const c = String(cat || "").toLowerCase();
  if (c.includes("series")) return "📺";
  if (c.includes("hollywood")) return "🎞️";
  if (c.includes("theatre")) return "🔥";
  if (c.includes("other")) return "🌍";
  return "🎬";
}

function splitArgs(raw, maxParts = 0) {
  const s = String(raw || "").trim();
  if (!s) return [];
  const sep = s.includes("|") ? "|" : ",";
  const parts = s.split(sep);
  if (maxParts > 0 && parts.length > maxParts) {
    return [
      ...parts.slice(0, maxParts - 1).map(p => p.trim()),
      parts.slice(maxParts - 1).join(sep).trim()
    ];
  }
  return parts.map(p => p.trim());
}

function buildCreateTargetKeyboard(movieId) {
  return {
    inline_keyboard: [
      [
        { text: "📢 Main", callback_data: `pub:main:${movieId}` },
        { text: "🇮🇳 Tamil", callback_data: `pub:tamil:${movieId}` }
      ],
      [
        { text: "🌎 Hollywood", callback_data: `pub:hollywood:${movieId}` },
        { text: "📺 Web Series", callback_data: `pub:webseries:${movieId}` }
      ],
      [
        { text: "🎭 Theatre", callback_data: `pub:theatre:${movieId}` },
        { text: "🌍 Other Lang", callback_data: `pub:other:${movieId}` }
      ],
      [
        { text: "📣 Main + Cat", callback_data: `pub:both:${movieId}` },
        { text: "❌ Close", callback_data: `pub:cancel:${movieId}` }
      ]
    ]
  };
}

function resolveCreateTargets(env, rawTarget, movieCategory, movieAudio = "") {
  const t = String(rawTarget || "").trim();
  const key = t.toLowerCase().replace(/\s+/g, "");
  const catCh = pickChannel(env, movieCategory, movieAudio);
  const otherCh = env.CH_OTHER || env.OTHER_LANG_CHANNEL_ID || "@other_lang";

  if (key === "main") {
    return env.MAIN_CHANNEL_ID ? [{ label: "Main Channel", chatId: env.MAIN_CHANNEL_ID, field: "mainPostId" }] : [];
  }
  if (key === "tamil") {
    return env.CH_TAMIL ? [{ label: "Tamil Channel", chatId: env.CH_TAMIL, field: String(env.CH_TAMIL) === String(catCh) ? "channelPostId" : null }] : [];
  }
  if (key === "hollywood" || key === "holly") {
    return env.CH_HOLLYWOOD ? [{ label: "Hollywood Channel", chatId: env.CH_HOLLYWOOD, field: String(env.CH_HOLLYWOOD) === String(catCh) ? "channelPostId" : null }] : [];
  }
  if (key === "webseries" || key === "web" || key === "series") {
    return env.CH_WEBSERIES ? [{ label: "Web Series Channel", chatId: env.CH_WEBSERIES, field: String(env.CH_WEBSERIES) === String(catCh) ? "channelPostId" : null }] : [];
  }
  if (key === "theatre" || key === "theater") {
    return env.CH_THEATRE ? [{ label: "Theatre Channel", chatId: env.CH_THEATRE, field: String(env.CH_THEATRE) === String(catCh) ? "channelPostId" : null }] : [];
  }
  if (key === "other" || key === "otherlang" || key === "otherlanguage") {
    return otherCh ? [{ label: "Other Language Channel", chatId: otherCh, field: "channelPostId" }] : [];
  }
  if (key === "both" || key === "all") {
    const arr = [];
    if (env.MAIN_CHANNEL_ID) arr.push({ label: "Main Channel", chatId: env.MAIN_CHANNEL_ID, field: "mainPostId" });
    if (catCh && String(catCh) !== String(env.MAIN_CHANNEL_ID)) {
      arr.push({ label: `${movieCategory || "Category"} Channel`, chatId: catCh, field: "channelPostId" });
    }
    return arr;
  }
  if (/^(@[A-Za-z0-9_]{4,}|-100\d+)$/.test(t)) {
    const field = t === String(env.MAIN_CHANNEL_ID) ? "mainPostId" : (t === String(catCh) ? "channelPostId" : null);
    return [{ label: t, chatId: t, field }];
  }
  return null;
}

async function postMovieToTargets(env, movie, targets, data, sha) {
  const caption = buildBoldCaption(env, movie);
  const photoToSend = movie.posterFileId || movie.poster;
  const replyMarkup = buildChannelButtons(env, movie.id);
  const results = [];
  let jsonChanged = false;

  for (const t of targets) {
    let sent = photoToSend
      ? await sendPhoto(env, t.chatId, photoToSend, caption, "HTML", replyMarkup)
      : await sendMessage(env, t.chatId, caption, null, "HTML", replyMarkup);

    if (!sent?.ok && photoToSend) {
      sent = await sendMessage(env, t.chatId, caption, null, "HTML", replyMarkup);
    }

    if (sent?.ok && sent.result?.message_id) {
      results.push({ ok: true, label: t.label });
      if (t.field) {
        movie[t.field] = sent.result.message_id;
        if (t.field === "channelPostId") movie.catChannel = t.chatId;
        jsonChanged = true;
      }
    } else {
      results.push({ ok: false, label: t.label, error: sent?.description || "Failed" });
    }
  }

  if (jsonChanged) {
    await putFile(env, "movies.json", data, sha, `Create post ${movie.title} (${movie.id})`);
  }
  return results;
}

// === DELETE HELPERS (MAIN + CATEGORY + GITHUB POSTER) ===
async function deleteMovieFromChannels(env, movie) {
  const delMsg = async (ch, mid) => {
    if (!ch || !mid) return;
    await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/deleteMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: ch, message_id: Number(mid) })
    }).catch(() => {});
  };

  if (movie.mainPostId && env.MAIN_CHANNEL_ID) {
    await delMsg(env.MAIN_CHANNEL_ID, movie.mainPostId);
  }
  const catCh = movie.catChannel || pickChannel(env, movie.category, movie.audio);
  if (catCh && movie.channelPostId) {
    await delMsg(catCh, movie.channelPostId);
  }
}

async function bulkDeleteMovies(env, data, sha, ids) {
  const idSet = new Set(ids.map(String));
  const toDelete = data.filter(m => idSet.has(String(m.id)));
  const foundIds = new Set(toDelete.map(m => String(m.id)));
  const notFound = ids.filter(id => !foundIds.has(String(id)));

  for (const m of toDelete) {
    await deleteMovieFromChannels(env, m);
    let posterPath = m.posterPath || null;
    if (!posterPath && m.poster && m.poster.includes("/posters/")) {
      posterPath = "posters/" + m.poster.split("/posters/")[1].split("?")[0];
    }
    if (posterPath) {
      await deleteGitHubFile(env, posterPath, `Delete poster for ${m.title}`).catch(() => {});
    }
  }

  if (toDelete.length) {
    const remaining = data.filter(m => !idSet.has(String(m.id)));
    await putFile(
      env,
      "movies.json",
      remaining,
      sha,
      `Delete ${toDelete.length} movie(s): ${toDelete.map(m => m.id).join(", ")}`
    );
  }
  return { deleted: toDelete, notFound };
}

function formatDeleteResult({ deleted, notFound }) {
  const lines = [];
  if (deleted.length) {
    lines.push(`✅ <b>Deleted (${deleted.length})</b>\n━━━━━━━━━━━━━━━━━━`);
    for (const m of deleted) {
      lines.push(`${getCatEmoji(m.category)} <b>${escapeHtml(m.title)}</b> (${escapeHtml(m.year || "")}) — <code>${m.id}</code>`);
    }
    lines.push(`\n🗑️ Removed from Main + Category Channel &amp; GitHub.`);
  }
  if (notFound.length) {
    lines.push(`\n⚠️ <b>Not Found:</b> ${notFound.map(id => `<code>${escapeHtml(id)}</code>`).join(", ")}`);
  }
  return lines.join("\n") || "Nothing deleted.";
}

// === INTERACTIVE /delete MENU (Category -> Multi-Select -> Delete) ===
const DEL_CATS = ["Tamil", "Hollywood", "Web Series", "Theatre", "Other Language"];

function buildDeleteCategoryRows(data) {
  const rows = [];
  for (let i = 0; i < DEL_CATS.length; i += 2) {
    rows.push(DEL_CATS.slice(i, i + 2).map(cat => {
      const count = cat === "Other Language"
        ? data.filter(m => (m.category === "Other Language") || (m.audio && !/\btamil\b/i.test(String(m.audio)))).length
        : data.filter(m => (m.category || "Tamil") === cat).length;
      return { text: `${getCatEmoji(cat)} ${cat} (${count})`, callback_data: `del:cat:${cat}:0:` };
    }));
  }
  rows.push([{ text: "❌ Close", callback_data: "del:close" }]);
  return rows;
}

async function sendDeleteCategoryMenu(env, chatId, data) {
  await sendMessage(
    env,
    chatId,
    `🗑️ <b>Delete Manager</b>\n\nCategory select pannunga (Multi-select supported):`,
    null,
    "HTML",
    { inline_keyboard: buildDeleteCategoryRows(data) }
  );
}

function buildDeleteMoviesKeyboard(moviesInCat, cat, page, selectedIds) {
  const PAGE = 6;
  const start = page * PAGE;
  const slice = moviesInCat.slice(start, start + PAGE);
  const selSet = new Set(selectedIds);
  const selStr = selectedIds.join(",");

  const rows = slice.map(m => {
    const id = String(m.id);
    const checked = selSet.has(id);
    const nextSel = checked
      ? selectedIds.filter(x => x !== id)
      : [...selectedIds, id];
    const label = `${checked ? "☑️" : "⬜"} ${m.title} (${m.year || ""})`.slice(0, 42);
    return [{ text: label, callback_data: `del:tog:${cat}:${page}:${nextSel.join(",")}`.slice(0, 64) }];
  });

  const nav = [];
  if (page > 0) nav.push({ text: "⬅️ Prev", callback_data: `del:cat:${cat}:${page - 1}:${selStr}`.slice(0, 64) });
  if (start + PAGE < moviesInCat.length) nav.push({ text: "Next ➡️", callback_data: `del:cat:${cat}:${page + 1}:${selStr}`.slice(0, 64) });
  if (nav.length) rows.push(nav);

  if (selectedIds.length) {
    rows.push([{ text: `🗑️ Delete Selected (${selectedIds.length})`, callback_data: `del:go:${cat}:${selStr}`.slice(0, 64) }]);
  }
  rows.push([
    { text: "↩️ Categories", callback_data: "del:home" },
    { text: "❌ Close", callback_data: "del:close" }
  ]);

  return { inline_keyboard: rows };
}

async function editMsgMarkup(env, chatId, msgId, text, kb) {
  await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/editMessageText`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      message_id: msgId,
      text,
      parse_mode: "HTML",
      reply_markup: kb
    })
  }).catch(() => {});
}

async function handleDeleteCallback(cb, env, parts) {
  const action = parts[1];
  const chatId = String(cb.message?.chat?.id || env.ADMIN_ID);
  const msgId = cb.message?.message_id;

  if (action === "close") {
    await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/deleteMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, message_id: msgId })
    }).catch(() => {});
    await answerCallbackQuery(env, cb.id, "Closed");
    return;
  }

  const { data, sha } = await getFile(env, "movies.json");

  if (action === "home") {
    await editMsgMarkup(
      env,
      chatId,
      msgId,
      `🗑️ <b>Delete Manager</b>\n\nCategory select pannunga:`,
      { inline_keyboard: buildDeleteCategoryRows(data) }
    );
    await answerCallbackQuery(env, cb.id, "");
    return;
  }

  if (action === "cat" || action === "tog") {
    const cat = parts[2];
    const page = Number(parts[3] || 0);
    const selRaw = parts[4] || "";
    const selectedIds = selRaw ? selRaw.split(",").filter(Boolean) : [];
    const list = cat === "Other Language"
      ? data.filter(m => (m.category === "Other Language") || (m.audio && !/\btamil\b/i.test(String(m.audio))))
      : data.filter(m => (m.category || "Tamil") === cat);

    const header = `${getCatEmoji(cat)} <b>${escapeHtml(cat)}</b> — Page ${page + 1}\nSelected: <b>${selectedIds.length}</b> movie(s)\n\nTap movies to select, then hit Delete:`;
    await editMsgMarkup(env, chatId, msgId, header, buildDeleteMoviesKeyboard(list, cat, page, selectedIds));
    await answerCallbackQuery(env, cb.id, action === "tog" ? `${selectedIds.length} selected` : "");
    return;
  }

  if (action === "go") {
    const selRaw = parts[3] || "";
    const ids = selRaw.split(",").filter(Boolean);
    if (!ids.length) {
      await answerCallbackQuery(env, cb.id, "Nothing selected", true);
      return;
    }
    const res = await bulkDeleteMovies(env, data, sha, ids);
    await editMsgMarkup(
      env,
      chatId,
      msgId,
      formatDeleteResult(res),
      { inline_keyboard: [[{ text: "🗑️ Back to Delete Menu", callback_data: "del:home" }]] }
    );
    await answerCallbackQuery(env, cb.id, `Deleted ${res.deleted.length} ✅`);
  }
}

async function answerCallbackQuery(env, callbackQueryId, text, showAlert = false) {
  await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/answerCallbackQuery`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      callback_query_id: callbackQueryId,
      text: String(text || "").slice(0, 200),
      show_alert: showAlert
    })
  });
}

function extractHostname(raw) {
  const s = String(raw || "").trim().replace(/\/+$/, "");
  if (!s) return "";
  try {
    const withProto = /^https?:\/\//i.test(s) ? s : `https://${s}`;
    const host = new URL(withProto).hostname.toLowerCase().replace(/^www\./, "");
    return host.includes(".") ? host : "";
  } catch {
    return "";
  }
}

function isDeadDomainUrl(rawUrl, deadDomains) {
  if (!rawUrl || !Array.isArray(deadDomains) || !deadDomains.length) return false;
  const host = extractHostname(rawUrl);
  if (!host) return false;
  return deadDomains.some(d => {
    const clean = extractHostname(d);
    return clean && (host === clean || host.endsWith("." + clean));
  });
}

function stripLeadingUsername(str) {
  return String(str || "")
    .replace(/^_?@[A-Za-z0-9_]+\s*[-:_]?\s*/i, "")
    .replace(/^[-:_]+\s*/, "")
    .trim();
}

function buildChannelButtons(env, movieId) {
  const base = (env.SITE_URL || `https://${env.GH_OWNER}.github.io/${env.GH_REPO}`).replace(/\/$/, "");
  return {
    inline_keyboard: [
      [{ text: "🌐 Watch & Download", url: `${base}/?movie=${movieId}` }]
    ]
  };
}

async function fetchTmdbCast(env, mediaType, tmdbId) {
  try {
    const cRes = await fetch(`https://api.themoviedb.org/3/${mediaType}/${tmdbId}/credits?api_key=${env.TMDB_API_KEY}`);
    const cJson = await cRes.json();
    let list = cJson.cast || [];

    if (!list.length && mediaType === "tv") {
      const aRes = await fetch(`https://api.themoviedb.org/3/tv/${tmdbId}/aggregate_credits?api_key=${env.TMDB_API_KEY}`);
      const aJson = await aRes.json();
      list = (aJson.cast || []).map(c => ({
        name: c.name,
        character: c.roles?.[0]?.character || "",
        profile_path: c.profile_path
      }));
    }

    return list.slice(0, 6).map(c => ({
      name: c.name,
      character: c.character || "",
      photo: c.profile_path ? `https://image.tmdb.org/t/p/w185${c.profile_path}` : ""
    }));
  } catch {
    return [];
  }
}

async function fetchTmdbDetails(env, title, year, forceTv = false) {
  if (!env.TMDB_API_KEY) return null;
  try {
    const q = encodeURIComponent(title);
    const endpoint = forceTv ? "tv" : "multi";
    const yearParam = forceTv ? `&first_air_date_year=${year}` : `&year=${year}`;
    let res = await fetch(`https://api.themoviedb.org/3/search/${endpoint}?api_key=${env.TMDB_API_KEY}&query=${q}${yearParam}`);
    let json = await res.json();
    let hit = (json.results || []).find(r => r.poster_path || r.overview);
    if (!hit) {
      res = await fetch(`https://api.themoviedb.org/3/search/${endpoint}?api_key=${env.TMDB_API_KEY}&query=${q}`);
      json = await res.json();
      hit = (json.results || []).find(r => r.poster_path || r.overview);
    }
    if (!hit) return null;

    const mediaType = forceTv ? "tv" : (hit.media_type === "tv" ? "tv" : "movie");
    const cast = await fetchTmdbCast(env, mediaType, hit.id);

    let category = "Tamil";
    if (mediaType === "tv") {
      category = "Web Series";
    } else if (hit.original_language === "en") {
      category = "Hollywood";
    } else if (hit.original_language && hit.original_language !== "ta") {
      category = "Other Language";
    }

    return {
      officialTitle: hit.title || hit.name || title,
      poster: hit.poster_path ? `https://image.tmdb.org/t/p/w500${hit.poster_path}` : null,
      rating: hit.vote_average ? Number(hit.vote_average).toFixed(1) : "",
      overview: hit.overview || "",
      cast,
      category
    };
  } catch {
    return null;
  }
}

async function fetchByImdbId(env, imdbId) {
  if (!env.TMDB_API_KEY) return null;
  try {
    const res = await fetch(`https://api.themoviedb.org/3/find/${imdbId}?api_key=${env.TMDB_API_KEY}&external_source=imdb_id`);
    const json = await res.json();
    const movieHit = (json.movie_results || [])[0];
    const tvHit = (json.tv_results || [])[0];
    const hit = movieHit || tvHit;
    if (!hit) return null;

    const mediaType = tvHit ? "tv" : "movie";
    const cast = await fetchTmdbCast(env, mediaType, hit.id);

    const releaseDate = hit.release_date || hit.first_air_date || "";
    const year = releaseDate ? releaseDate.slice(0, 4) : "";
    let category = "Tamil";
    if (mediaType === "tv") category = "Web Series";
    else if (hit.original_language === "en") category = "Hollywood";
    else if (hit.original_language && hit.original_language !== "ta") category = "Other Language";

    return {
      officialTitle: hit.title || hit.name || "",
      year,
      poster: hit.poster_path ? `https://image.tmdb.org/t/p/w500${hit.poster_path}` : null,
      rating: hit.vote_average ? Number(hit.vote_average).toFixed(1) : "",
      overview: hit.overview || "",
      cast,
      category
    };
  } catch {
    return null;
  }
}

function findMovieMatch(data, title, year) {
  const slug = toSlug(title);
  const y = String(year || "").trim();
  return data.find(m =>
    toSlug(m.title) === slug &&
    (!y || !m.year || String(m.year).trim() === y)
  ) || null;
}

function sizeToMB(sizeStr) {
  const m = String(sizeStr).match(/([0-9.]+)\s*(MB|GB)/i);
  if (!m) return 999999;
  const val = parseFloat(m[1]);
  return m[2].toUpperCase() === "GB" ? val * 1024 : val;
}

function extractPartNumFromKey(key) {
  const m = String(key || "").match(/\bpart\s*0*(\d+)\b/i);
  return m ? parseInt(m[1], 10) : 0;
}

function compareSizeKeys(a, b) {
  const diff = sizeToMB(a) - sizeToMB(b);
  if (diff !== 0) return diff;
  return extractPartNumFromKey(a) - extractPartNumFromKey(b) || String(a).localeCompare(String(b));
}

function sortLinksBySize(obj) {
  const entries = Object.entries(obj || {});
  entries.sort((a, b) => compareSizeKeys(a[0], b[0]));
  return Object.fromEntries(entries);
}

function normalizeCategory(cat) {
  const l = String(cat || "").toLowerCase();
  if (l.includes("holly")) return "Hollywood";
  if (l.includes("web") || l.includes("series")) return "Web Series";
  if (l.includes("theatre") || l.includes("theater") || l.includes("print")) return "Theatre";
  if (l.includes("other")) return "Other Language";
  return "Tamil";
}

function isTheatrePrintText(raw) {
  const cleanText = String(raw || "").toLowerCase().replace(/[._-]+/g, " ");
  return /\b(theatre\s*print|theater\s*print|theatre|theater|pre\s*dvd|predvd|hd\s*cam|cam\s*rip|hd\s*ts|hd\s*tc|telesync|telecine|dvd\s*scr|hq\s*rip|cam|ts|tc)\b/.test(cleanText);
}

function detectCategory(text, audio) {
  const lower = `${text} ${audio}`.toLowerCase();
  if (SE_REGEX.test(lower) || /season\s*\d+|web\s*series/i.test(lower)) return "Web Series";
  if (isTheatrePrintText(lower)) return "Theatre";
  if (/\b(english|eng|hollywood|dual\s*audio)\b/i.test(lower)) return "Hollywood";
  if (audio && !/\btamil\b/i.test(String(audio))) return "Other Language";
  return "Tamil";
}

function cleanQualityText(raw) {
  const s = String(raw || "").toLowerCase();
  if (isTheatrePrintText(s)) return "Theatre Print";
  if (/\b(4k|2160p|uhd)\b/.test(s)) return "Ultra HD 4K";
  if (/\b(1080p|bluray|br-?rip|proper)\b/.test(s)) return "Proper HD";
  return "HQ HD";
}

function extractCleanAudio(text) {
  const langs = [];
  const list = [
    ["Tamil", /\btamil\b|\btam\b/i],
    ["Telugu", /\btelugu\b|\btel\b/i],
    ["Hindi", /\bhindi\b|\bhin\b/i],
    ["English", /\benglish\b|\beng\b/i],
    ["Malayalam", /\bmalayalam\b|\bmal\b/i],
    ["Kannada", /\bkannada\b|\bkan\b/i]
  ];
  for (const [name, re] of list) if (re instanceof RegExp && re.test(text)) langs.push(name);
  return langs.length ? langs.join(" + ") : "Tamil";
}

const SE_REGEX = /(?:S(\d{1,2})\s*(?:EP?|Episodes?)\s*[\(\[]?\s*(\d{1,3})(?:\s*(?:[-–—]|to)\s*(?:EP?)?\s*(\d{1,3}))?\s*[\)\]]?|Season\s*(\d{1,2})\s*(?:EP?|Episodes?)\s*[\(\[]?\s*(\d{1,3})(?:\s*(?:[-–—]|to)\s*(?:EP?)?\s*(\d{1,3}))?\s*[\)\]]?)/i;

function extractPartNumber(line) {
  const s = String(line || "").trim();
  const m =
    s.match(/\.part\s*0*(\d+)(?=\.(?:mkv|mp4|avi|mov|zip|rar|7z)\b|$)/i) ||
    s.match(/(?:^|[\s._-])part\s*0*(\d+)\.(?:mkv|mp4|avi|mov|zip|rar|7z)$/i);
  return m ? parseInt(m[1], 10) : null;
}

function parseMkvPost(text) {
  const firstLine = String(text || "").split("\n")[0].trim();
  const partNum = extractPartNumber(firstLine);

  const cleanName = firstLine
    .replace(/\.(?:mkv|mp4|avi|mov)$/i, "")
    .replace(/@\w+/g, "")
    .replace(/(?<!\d)\.(?!\d)/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const seMatch = cleanName.match(SE_REGEX);
  const seasonNum = seMatch ? (seMatch[1] || seMatch[4]) : null;
  const epStartNum = seMatch ? (seMatch[2] || seMatch[5]) : null;
  const epEndNum = seMatch ? (seMatch[3] || seMatch[6]) : null;

  const season = seasonNum ? `S${String(parseInt(seasonNum, 10)).padStart(2, "0")}` : null;
  let episode = null;
  if (epStartNum) {
    const start = parseInt(epStartNum, 10);
    const end = epEndNum ? parseInt(epEndNum, 10) : null;
    episode = end && end > start
      ? `EP${String(start).padStart(2, "0")}-${String(end).padStart(2, "0")}`
      : `E${String(start).padStart(2, "0")}`;
  }

  const titleYear = cleanName.match(/(.+?)\s*[\(\[]?((?:19|20)\d{2})[\)\]]?/);
  let title = titleYear
    ? titleYear[1].trim()
    : cleanName.split(SE_REGEX)[0].replace(/[-_\s]+$/, "").trim();
  title = stripLeadingUsername(
    title
      .replace(SE_REGEX, "")
      .replace(/(\b(480p|720p|1080p|2160p|4k|hdrip|hq|predvd|pre[- ]?dvd|web[- ]?dl|webrip|bluray|br[- ]?rip|x264|x265|hevc|aac|dd5\.?1|ddp5\.?1|esub|msub|tam|tel|hin|mal|kan|eng|hindi|tamil|telugu|malayalam|kannada|english)\b.*)/i, "")
      .replace(/[-–—+]+$/g, "")
  ).trim();

  const year = titleYear ? titleYear[2] : "2026";
  const audio = extractCleanAudio(firstLine);
  const quality = cleanQualityText(firstLine);
  const sizeLink = text.match(/([0-9.]+\s*(?:MB|GB))[^\n]*?(https?:\/\/\S+)/i);
  const sizeMatchOnly = text.match(/([0-9.]+\s*(?:MB|GB))/i);
  const baseSize = sizeLink
    ? sizeLink[1].replace(/\s+/g, "").toUpperCase()
    : (sizeMatchOnly ? sizeMatchOnly[1].replace(/\s+/g, "").toUpperCase() : "HD");
  const size = partNum ? `${baseSize} Part ${partNum}` : baseSize;
  const directUrl = sizeLink ? sizeLink[2].trim() : "";
  const category = (season && episode) ? "Web Series" : detectCategory(cleanName, audio);

  return { cleanName, title, year, audio, quality, category, size, directUrl, season, episode, partNum };
}

function pickChannel(env, category, audio = "") {
  const cat = String(category || "").toLowerCase();
  const aud = String(audio || "");

  if (cat.includes("hollywood")) return env.CH_HOLLYWOOD;
  if (cat.includes("series")) return env.CH_WEBSERIES;
  if (cat.includes("theatre")) return env.CH_THEATRE;
  if (cat.includes("other")) return env.CH_OTHER || env.OTHER_LANG_CHANNEL_ID || "@other_lang";

  // Fallback: if audio is explicitly set and does NOT contain Tamil -> Other Language channel
  if (aud && !/\btamil\b/i.test(aud)) {
    return env.CH_OTHER || env.OTHER_LANG_CHANNEL_ID || "@other_lang";
  }

  return env.CH_TAMIL;
}

function escapeHtml(s) {
  return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function buildBoldCaption(env, m) {
  const chUser = (env.MAIN_CHANNEL_USER || "Sky_HD_MovieZ").replace(/^@/, "");
  const sKeys = m.seasons ? Object.keys(m.seasons).sort() : [];
  const seasonLine = sKeys.length ? `\n<b>📺 Season : ${escapeHtml(sKeys.join(", "))}</b>` : "";
  return (
    `<b>🎬 Title : ${escapeHtml(m.title)}</b>\n` +
    `<b>🗓 Year : ${escapeHtml(m.year)}</b>${seasonLine}\n` +
    `<b>🔊 Audio : ${escapeHtml(m.audio)}</b>\n` +
    `<b>💿 Quality : ${escapeHtml(m.quality)}</b>\n` +
    `<b>❤️‍🔥 Join : @${chUser}</b>`
  );
}

async function shortenVpLink(env, destUrl) {
  if (!env.VPLINK_API_KEY || !destUrl) return destUrl;
  try {
    const api = `https://vplink.in/api?api=${encodeURIComponent(env.VPLINK_API_KEY)}&url=${encodeURIComponent(destUrl)}`;
    const res = await fetch(api);
    const json = await res.json();
    return json.shortenedUrl || destUrl;
  } catch {
    return destUrl;
  }
}

function toSlug(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

async function getTgFileUrl(env, fileId) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/getFile?file_id=${fileId}`);
  const json = await res.json();
  return `https://api.telegram.org/file/bot${env.BOT_TOKEN}/${json.result.file_path}`;
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

async function isUserJoined(token, channelId, userId) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getChatMember?chat_id=${channelId}&user_id=${userId}`);
    const json = await res.json();
    const status = json?.result?.status;
    return ["creator", "administrator", "member"].includes(status);
  } catch {
    return true;
  }
}

async function sendPhoto(env, chatId, photo, caption, parseMode, replyMarkup) {
  const body = { chat_id: chatId, photo, caption, parse_mode: parseMode };
  if (replyMarkup) body.reply_markup = replyMarkup;
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendPhoto`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  return await res.json();
}

async function sendPhotoWithToken(token, chatId, photo, caption, parseMode, replyMarkup) {
  const body = { chat_id: chatId, photo, caption, parse_mode: parseMode };
  if (replyMarkup) body.reply_markup = replyMarkup;
  const res = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  return await res.json();
}

async function editPhotoCaption(env, chatId, messageId, caption, parseMode, replyMarkup) {
  const body = { chat_id: chatId, message_id: messageId, caption, parse_mode: parseMode };
  if (replyMarkup) body.reply_markup = replyMarkup;
  await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/editMessageCaption`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
}

async function updateChannelPosters(env, movie, skipCategory = false) {
  const photo = movie.posterFileId || movie.poster;
  if (!photo) return;
  const caption = buildBoldCaption(env, movie);
  const replyMarkup = buildChannelButtons(env, movie.id);
  const media = {
    type: "photo",
    media: photo,
    caption,
    parse_mode: "HTML"
  };

  const targets = [];
  const targetCh = movie.catChannel || pickChannel(env, movie.category, movie.audio);
  if (!skipCategory && targetCh && movie.channelPostId) {
    targets.push({ chat_id: targetCh, message_id: movie.channelPostId });
  }
  if (env.MAIN_CHANNEL_ID && movie.mainPostId) {
    targets.push({ chat_id: env.MAIN_CHANNEL_ID, message_id: movie.mainPostId });
  }

  for (const t of targets) {
    try {
      await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/editMessageMedia`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: t.chat_id,
          message_id: t.message_id,
          media,
          reply_markup: replyMarkup
        })
      });
    } catch {}
  }
}

async function copyMsgWithToken(token, chatId, fromChatId, messageId, caption, parseMode) {
  const res = await fetch(`https://api.telegram.org/bot${token}/copyMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, from_chat_id: fromChatId, message_id: messageId, caption, parse_mode: parseMode })
  });
  return await res.json();
}

async function sendMessage(env, chatId, text, replyToId, parseMode, replyMarkup) {
  const body = { chat_id: chatId, text };
  if (replyToId) body.reply_to_message_id = replyToId;
  if (parseMode) body.parse_mode = parseMode;
  if (replyMarkup) body.reply_markup = replyMarkup;
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  return await res.json();
}

async function sendMsgWithToken(token, chatId, text, parseMode, replyMarkup) {
  const body = { chat_id: chatId, text };
  if (parseMode) body.parse_mode = parseMode;
  if (replyMarkup) body.reply_markup = replyMarkup;
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  return await res.json();
}

async function getFile(env, path) {
  const res = await fetch(`https://api.github.com/repos/${env.GH_OWNER}/${env.GH_REPO}/contents/${path}`, {
    headers: { Authorization: `token ${env.GH_TOKEN}`, "User-Agent": "sky-hd-bot" }
  });
  const json = await res.json();
  const binary = atob(json.content.replace(/\n/g, ""));
  const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
  const text = new TextDecoder().decode(bytes);
  return { data: JSON.parse(text), sha: json.sha };
}

async function putFile(env, path, data, sha, message) {
  const jsonStr = JSON.stringify(data, null, 2);
  const bytes = new TextEncoder().encode(jsonStr);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
  const content = btoa(binary);

  await fetch(`https://api.github.com/repos/${env.GH_OWNER}/${env.GH_REPO}/contents/${path}`, {
    method: "PUT",
    headers: { Authorization: `token ${env.GH_TOKEN}`, "User-Agent": "sky-hd-bot", "Content-Type": "application/json" },
    body: JSON.stringify({ message, content, sha })
  });
}

async function putRawFile(env, path, base64Content, message) {
  const url = `https://api.github.com/repos/${env.GH_OWNER}/${env.GH_REPO}/contents/${path}`;
  let sha;
  const check = await fetch(url, {
    headers: { Authorization: `token ${env.GH_TOKEN}`, "User-Agent": "sky-hd-bot" }
  });
  if (check.ok) sha = (await check.json()).sha;
  const payload = { message, content: base64Content };
  if (sha) payload.sha = sha;
  await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `token ${env.GH_TOKEN}`,
      "User-Agent": "sky-hd-bot",
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });
}

async function deleteGitHubFile(env, path, message) {
  const url = `https://api.github.com/repos/${env.GH_OWNER}/${env.GH_REPO}/contents/${path}`;
  const check = await fetch(url, {
    headers: { Authorization: `token ${env.GH_TOKEN}`, "User-Agent": "sky-hd-bot" }
  });
  if (!check.ok) return false;
  const json = await check.json();
  const del = await fetch(url, {
    method: "DELETE",
    headers: { Authorization: `token ${env.GH_TOKEN}`, "User-Agent": "sky-hd-bot", "Content-Type": "application/json" },
    body: JSON.stringify({ message, sha: json.sha })
  });
  return del.ok;
}
