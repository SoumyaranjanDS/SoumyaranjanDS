// Generates assets/banner.svg (pixel desk scene) and assets/profile.svg (about + stats + activity)
// from live GitHub data for GH_USER. Zero dependencies, needs Node 18+.
//
// Env:
//   GH_USER            GitHub username (the workflow sets this to the repo owner)
//   GH_TOKEN           token for the GitHub API
//   WEATHER_LOCATION   optional, overrides the location from your GitHub profile
//   SHOW_REPO_NAMES    "false" hides repo names in the monitor's commit log
//   MOCK=1             render with sample data (no network), for local testing

import { writeFileSync, mkdirSync } from "node:fs";

const USER = process.env.GH_USER;
const TOKEN = process.env.GH_TOKEN;
const MOCK = process.env.MOCK === "1";
const SHOW_REPO = process.env.SHOW_REPO_NAMES !== "false";
const OUT = process.env.OUT_DIR || "assets";

const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Courier New', monospace";
const esc = (s) =>
  String(s ?? "")
    .replace(/[\u0000-\u001f]/g, " ")
    .replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]));
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const fmt = (n) => (n >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, "") + "K" : String(n));

/* ───────────────────────── data fetching ───────────────────────── */

const H = {
  Authorization: `Bearer ${TOKEN}`,
  "User-Agent": "profile-readme-generator",
  Accept: "application/vnd.github+json",
};

async function rest(path) {
  const r = await fetch(`https://api.github.com${path}`, { headers: H });
  if (!r.ok) throw new Error(`REST ${path} -> ${r.status}`);
  return r.json();
}

async function gql(query, variables) {
  const r = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: H,
    body: JSON.stringify({ query, variables }),
  });
  const j = await r.json();
  if (!r.ok || j.errors) throw new Error("GraphQL: " + JSON.stringify(j.errors || r.status));
  return j.data;
}

const LEVELS = { NONE: 0, FIRST_QUARTILE: 1, SECOND_QUARTILE: 2, THIRD_QUARTILE: 3, FOURTH_QUARTILE: 4 };

async function getWeather(location) {
  const empty = { isDay: new Date().getUTCHours() >= 6 && new Date().getUTCHours() < 18, kind: "clear", temp: null, h: new Date().getUTCHours(), m: new Date().getUTCMinutes(), place: "" };
  if (!location) return empty;
  try {
    const g = await (await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(location.split(",")[0].trim())}&count=1`)).json();
    const p = g.results?.[0];
    if (!p) return empty;
    const w = await (await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${p.latitude}&longitude=${p.longitude}&current=temperature_2m,weather_code,is_day&timezone=auto`)).json();
    const c = w.current;
    const code = c.weather_code;
    const kind =
      code <= 1 ? "clear" : code <= 3 || code === 45 || code === 48 ? "cloudy" : (code >= 71 && code <= 77) || code === 85 || code === 86 ? "snow" : "rain";
    const [, time] = c.time.split("T");
    const [h, m] = time.split(":").map(Number);
    return { isDay: c.is_day === 1, kind, temp: c.temperature_2m, h, m, place: p.name };
  } catch {
    return empty;
  }
}

async function getAvatar(url) {
  try {
    const r = await fetch(url + (url.includes("?") ? "&" : "?") + "s=40");
    const buf = Buffer.from(await r.arrayBuffer());
    return `data:${r.headers.get("content-type") || "image/png"};base64,${buf.toString("base64")}`;
  } catch {
    return null;
  }
}

function streaks(days) {
  let best = 0, run = 0;
  for (const d of days) {
    if (d.count > 0) { run++; best = Math.max(best, run); } else run = 0;
  }
  let i = days.length - 1;
  if (i >= 0 && days[i].count === 0) i--; // today may not have activity yet
  let cur = 0;
  while (i >= 0 && days[i].count > 0) { cur++; i--; }
  return { best, cur };
}

async function loadData() {
  if (MOCK) return mockData();

  const u = (await gql(
    `query($login:String!){ user(login:$login){
      name login bio location avatarUrl
      followers{ totalCount }
      contributionsCollection{ contributionYears }
      repositories(first:100, ownerAffiliations:OWNER, isFork:false, privacy:PUBLIC, orderBy:{field:PUSHED_AT,direction:DESC}){
        totalCount
        nodes{ name stargazerCount primaryLanguage{ name color } }
      }
    } }`,
    { login: USER }
  )).user;

  const now = new Date();
  const thisYear = now.getUTCFullYear();
  const dayMap = new Map();
  let commits = 0, prs = 0;

  for (const y of u.contributionsCollection.contributionYears) {
    const cc = (await gql(
      `query($login:String!,$from:DateTime!,$to:DateTime!){ user(login:$login){
        contributionsCollection(from:$from,to:$to){
          totalCommitContributions totalPullRequestContributions
          contributionCalendar{ weeks{ contributionDays{ date contributionCount contributionLevel } } }
        } } }`,
      { login: USER, from: `${y}-01-01T00:00:00Z`, to: y === thisYear ? now.toISOString() : `${y}-12-31T23:59:59Z` }
    )).user.contributionsCollection;
    commits += cc.totalCommitContributions;
    prs += cc.totalPullRequestContributions;
    for (const w of cc.contributionCalendar.weeks)
      for (const d of w.contributionDays)
        dayMap.set(d.date, { date: d.date, count: d.contributionCount, level: LEVELS[d.contributionLevel] ?? 0 });
  }

  const today = now.toISOString().slice(0, 10);
  const days = [...dayMap.values()].filter((d) => d.date <= today).sort((a, b) => (a.date < b.date ? -1 : 1));

  // languages: one "book" per primary language, most used first
  const langCount = new Map();
  for (const r of u.repositories.nodes) {
    const l = r.primaryLanguage;
    if (!l) continue;
    const e = langCount.get(l.name) || { name: l.name, color: l.color, n: 0 };
    e.n++;
    langCount.set(l.name, e);
  }
  const langs = [...langCount.values()].sort((a, b) => b.n - a.n).slice(0, 9);

  // latest commits across the 5 most recently pushed repos
  const recent = [];
  for (const r of u.repositories.nodes.slice(0, 5)) {
    try {
      const list = await rest(`/repos/${USER}/${r.name}/commits?author=${USER}&per_page=4`);
      for (const c of list)
        recent.push({ repo: r.name, msg: c.commit.message.split("\n")[0], date: c.commit.author.date });
    } catch { /* ignore repos we cannot read */ }
  }
  recent.sort((a, b) => (a.date < b.date ? 1 : -1));

  const weather = await getWeather(process.env.WEATHER_LOCATION || u.location);
  const { best, cur } = streaks(days);

  return {
    name: u.name || u.login,
    login: u.login,
    bio: u.bio || "",
    location: u.location || "",
    followers: u.followers.totalCount,
    repos: u.repositories.totalCount,
    stars: u.repositories.nodes.reduce((s, r) => s + r.stargazerCount, 0),
    commits, prs, best, cur,
    year: days.filter((d) => d.date.startsWith(String(thisYear))).reduce((s, d) => s + d.count, 0),
    days, langs,
    commitLog: recent.slice(0, 6),
    weather,
    avatar: await getAvatar(u.avatarUrl),
  };
}

function mockData() {
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const days = [];
  for (let i = 300; i >= 0; i--) {
    const d = new Date(Date.UTC(2026, 11, 10) - i * 86400000);
    const c = rnd() < 0.3 ? 0 : Math.floor(rnd() * 12);
    days.push({ date: d.toISOString().slice(0, 10), count: c, level: c === 0 ? 0 : Math.min(4, 1 + Math.floor(c / 3)) });
  }
  return {
    name: "Soumyaranjan Sahoo", login: "SoumyaranjanDS",
    bio: "MCA student with a passion for coding and problem solving.",
    location: "Bhubaneswar", followers: 23, repos: 43, stars: 18, commits: 1300, prs: 33, best: 37, cur: 1, year: 1747,
    days,
    langs: [
      { name: "JavaScript", color: "#f1e05a" }, { name: "Python", color: "#3572A5" }, { name: "TypeScript", color: "#3178c6" },
      { name: "HTML", color: "#e34c26" }, { name: "CSS", color: "#563d7c" }, { name: "Java", color: "#b07219" },
      { name: "C", color: "#555555" }, { name: "Shell", color: "#89e051" },
    ],
    commitLog: [
      { repo: "inked-news", msg: "update README.md" }, { repo: "inked-news", msg: "fix: feed pagination" },
      { repo: "twitter-clone", msg: "feat: rate limiter middleware" }, { repo: "excode", msg: "docker sandbox timeout" },
      { repo: "SoumyaranjanDS", msg: "chore: refresh profile visuals" }, { repo: "surge", msg: "add p95 latency chart" },
    ],
    weather: { isDay: process.env.MOCK_DAY === "1", kind: process.env.MOCK_KIND || "clear", temp: 24.3, h: 22, m: 15, place: "Bhubaneswar" },
    avatar: null,
  };
}

/* ───────────────────────── banner scene ───────────────────────── */

const hashColor = (s) => {
  let h = 0;
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${h} 60% 50%)`;
};
const isLight = (c) => {
  const m = /^#([0-9a-f]{6})$/i.exec(c || "");
  if (!m) return false;
  const n = parseInt(m[1], 16);
  return ((n >> 16) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000 > 150;
};

function cloud(x, y, color, dur) {
  return `<g fill="${color}"><rect x="${x + 8}" y="${y}" width="26" height="8"/><rect x="${x}" y="${y + 8}" width="44" height="10"/>
    <animateTransform attributeName="transform" type="translate" values="0 0;14 0;0 0" dur="${dur}s" repeatCount="indefinite"/></g>`;
}

function skySvg(w) {
  const day = w.isDay;
  let s = `<clipPath id="glass"><rect x="48" y="58" width="134" height="114"/></clipPath>
  <g clip-path="url(#glass)"><rect x="48" y="58" width="134" height="114" fill="${day ? "#6bb6ff" : "#0b1536"}"/>`;
  const stars = [[60, 72, 3], [92, 90, 3], [150, 76, 4], [165, 140, 3], [70, 145, 3], [132, 132, 3], [100, 66, 2], [170, 100, 3]];
  if (!day && (w.kind === "clear" || w.kind === "cloudy"))
    stars.forEach(([x, y, z], i) => {
      s += `<rect x="${x}" y="${y}" width="${z}" height="${z}" fill="#fff"><animate attributeName="opacity" values="1;0.2;1" dur="${2 + (i % 4) * 0.7}s" repeatCount="indefinite"/></rect>`;
    });
  if (w.kind === "clear")
    s += day
      ? `<rect x="140" y="66" width="16" height="16" fill="#fde047"/><rect x="136" y="70" width="4" height="8" fill="#fde047" opacity=".5"/><rect x="156" y="70" width="4" height="8" fill="#fde047" opacity=".5"/>`
      : `<rect x="140" y="66" width="14" height="14" fill="#fde68a"/><rect x="146" y="66" width="8" height="10" fill="#0b1536"/>`;
  if (w.kind !== "clear") {
    const c = day ? (w.kind === "cloudy" ? "#f3f4f6" : "#cbd5e1") : "#3a4560";
    s += cloud(56, 66, c, 14) + cloud(112, 90, c, 18);
  }
  if (w.kind === "rain")
    for (let i = 0; i < 8; i++)
      s += `<rect x="${58 + i * 17}" y="${70 + (i % 3) * 10}" width="2" height="8" fill="${day ? "#1d4ed8" : "#7dd3fc"}"><animateTransform attributeName="transform" type="translate" values="0 -20;-6 110" dur="${0.7 + (i % 3) * 0.15}s" repeatCount="indefinite"/></rect>`;
  if (w.kind === "snow")
    for (let i = 0; i < 9; i++)
      s += `<rect x="${58 + i * 14}" y="${64 + (i % 4) * 12}" width="3" height="3" fill="#fff"><animateTransform attributeName="transform" type="translate" values="0 -20;4 110" dur="${3 + (i % 3)}s" repeatCount="indefinite"/></rect>`;
  s += `</g><rect x="112" y="58" width="6" height="114" fill="#6b4a2b"/><rect x="48" y="112" width="134" height="6" fill="#6b4a2b"/>`;
  return s;
}

function booksSvg(langs) {
  const heights = [40, 48, 44, 50, 38, 46];
  const book = (x, base, h, l, i) => {
    const col = l.color || hashColor(l.name);
    const ink = isLight(l.color) ? "#111" : "#fff";
    return `<rect x="${x}" y="${base - h}" width="13" height="${h}" fill="${col}"/><rect x="${x}" y="${base - h}" width="13" height="3" fill="#fff" opacity=".25"/>` +
      `<text x="${x + 6.5}" y="${base - h + 15}" text-anchor="middle" font-family="${MONO}" font-size="9" font-weight="bold" fill="${ink}">${esc(l.name[0].toUpperCase())}</text>`;
  };
  const top = langs.slice(0, 6), bottom = langs.slice(6, 9);
  let s = `<rect x="560" y="150" width="200" height="8" fill="#5b3d22"/><rect x="560" y="222" width="200" height="8" fill="#5b3d22"/>`;
  top.forEach((l, i) => (s += book(570 + i * 14, 150, heights[i % 6], l, i)));
  bottom.forEach((l, i) => (s += book(574 + i * 14, 222, heights[(i + 2) % 6] - 8, l, i)));
  s += `<rect x="700" y="124" width="36" height="26" fill="#334155"/><rect x="706" y="130" width="24" height="4" fill="#94a3b8"/>
  <rect x="700" y="198" width="22" height="24" fill="#c2703d"/><rect x="705" y="184" width="4" height="14" fill="#22c55e"/><rect x="710" y="180" width="4" height="18" fill="#16a34a"/><rect x="715" y="186" width="4" height="12" fill="#22c55e"/>`;
  return s;
}

function monitorSvg(log) {
  const lines = [{ t: "$ git log --oneline", c: "#4ade80" }];
  if (log.length === 0) lines.push({ t: "(no recent public commits)", c: "#a7f3d0" });
  for (const c of log.slice(0, 6)) {
    const t = SHOW_REPO ? `${c.repo}: ${c.msg}` : c.msg;
    lines.push({ t: clip(t, 38), c: "#a7f3d0" });
  }
  const n = lines.length;
  let s = `<g font-family="${MONO}" font-size="9">`;
  lines.forEach((l, i) => {
    const t0 = (0.04 + (i * 0.8) / n).toFixed(3);
    const t1 = (parseFloat(t0) + 0.01).toFixed(3);
    s += `<text x="306" y="${162 + i * 14}" fill="${l.c}" xml:space="preserve">${esc(l.t)}<animate attributeName="opacity" values="0;0;1;1;0" keyTimes="0;${t0};${t1};0.95;1" dur="14s" repeatCount="indefinite"/></text>`;
  });
  const last = lines[n - 1];
  s += `</g><rect x="${Math.min(306 + last.t.length * 5.4 + 3, 508)}" y="${153 + (n - 1) * 14}" width="5" height="10" fill="#4ade80"><animate attributeName="opacity" values="1;0;1" dur="1s" repeatCount="indefinite"/></rect>`;
  return s;
}

function buildBanner(d) {
  const w = d.weather;
  const name = d.name.toUpperCase();
  const fs = Math.min(19, (190 / name.length - 2) / 0.66);
  const fit = name.length * (0.62 * fs + 2) > 196 ? ` textLength="196" lengthAdjust="spacingAndGlyphs"` : "";
  const minute = w.m * 6, hour = (w.h % 12) * 30 + w.m * 0.5;
  const label = [w.place || d.location, w.temp != null ? `${Math.round(w.temp)}°C` : ""].filter(Boolean).join("  ");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 400" width="800" height="400" shape-rendering="crispEdges">
  <defs>
    <clipPath id="frame"><rect width="800" height="400" rx="14"/></clipPath>
    <pattern id="stripes" width="40" height="10" patternUnits="userSpaceOnUse"><rect width="20" height="10" fill="#2c2c4a"/></pattern>
  </defs>
  <g clip-path="url(#frame)">
    <rect width="800" height="330" fill="#25253f"/><rect width="800" height="330" fill="url(#stripes)"/>
    <rect y="326" width="800" height="6" fill="#3a2616"/><rect y="332" width="800" height="68" fill="#6b4428"/>
    <rect y="350" width="800" height="3" fill="#4e3019"/><rect y="374" width="800" height="3" fill="#4e3019"/>
    <rect x="140" y="332" width="3" height="18" fill="#4e3019"/><rect x="460" y="353" width="3" height="21" fill="#4e3019"/>
    <rect x="680" y="332" width="3" height="18" fill="#4e3019"/><rect x="260" y="377" width="3" height="23" fill="#4e3019"/>

    <rect x="322" y="0" width="3" height="30" fill="#8a8a9a"/><rect x="476" y="0" width="3" height="30" fill="#8a8a9a"/>
    <rect x="290" y="30" width="220" height="36" fill="#f1e7c8" stroke="#3a3a3a" stroke-width="3"/>
    <text x="400" y="54" text-anchor="middle" font-family="${MONO}" font-weight="bold" font-size="${fs.toFixed(1)}" letter-spacing="2"${fit} fill="#1a1a1a">${esc(name)}</text>

    <rect x="30" y="180" width="170" height="8" fill="#7a5533"/><rect x="40" y="50" width="150" height="130" fill="#6b4a2b"/>
    ${skySvg(w)}
    <text x="115" y="204" text-anchor="middle" font-family="${MONO}" font-size="9" fill="#9ca3af">${esc(clip(label.toUpperCase(), 24))}</text>

    <circle cx="700" cy="68" r="26" fill="#f1e7c8" stroke="#6b4a2b" stroke-width="5"/>
    <rect x="699" y="48" width="3" height="4" fill="#333"/><rect x="699" y="84" width="3" height="4" fill="#333"/>
    <rect x="680" y="67" width="4" height="3" fill="#333"/><rect x="716" y="67" width="4" height="3" fill="#333"/>
    <line x1="700" y1="68" x2="700" y2="56" stroke="#222" stroke-width="4" transform="rotate(${hour} 700 68)"/>
    <line x1="700" y1="68" x2="700" y2="50" stroke="#222" stroke-width="3" transform="rotate(${minute} 700 68)"/>

    ${booksSvg(d.langs.length ? d.langs : [{ name: "Code" }])}

    <rect x="106" y="232" width="4" height="54" fill="#15803d"/><rect x="90" y="244" width="16" height="8" fill="#22c55e"/>
    <rect x="110" y="232" width="18" height="8" fill="#22c55e"/><rect x="94" y="262" width="14" height="8" fill="#16a34a"/>
    <rect x="112" y="254" width="16" height="8" fill="#16a34a"/><rect x="100" y="222" width="12" height="8" fill="#22c55e"/>
    <rect x="84" y="284" width="48" height="8" fill="#d98650"/><rect x="88" y="292" width="40" height="34" fill="#c2703d"/>

    <rect x="372" y="236" width="76" height="52" fill="#1f2430"/><rect x="405" y="288" width="10" height="34" fill="#222"/><rect x="378" y="320" width="64" height="6" fill="#222"/>

    <polygon points="238,174 282,174 300,268 220,268" fill="#facc15" opacity="0.10"/>
    <rect x="258" y="174" width="4" height="92" fill="#666"/><rect x="238" y="158" width="44" height="16" fill="#facc15"/><rect x="240" y="264" width="40" height="6" fill="#444"/>

    <rect x="290" y="140" width="240" height="120" fill="#2a2f3a"/><rect x="298" y="148" width="224" height="104" fill="#0d1a14"/>
    <rect x="402" y="260" width="16" height="8" fill="#2a2f3a"/><rect x="380" y="266" width="60" height="4" fill="#2a2f3a"/>
    ${monitorSvg(d.commitLog)}

    <rect x="170" y="270" width="470" height="14" fill="#7a4a26"/><rect x="170" y="284" width="470" height="6" fill="#5b3518"/>
    <rect x="180" y="290" width="10" height="38" fill="#5b3518"/><rect x="620" y="290" width="10" height="38" fill="#5b3518"/>

    <rect x="560" y="248" width="20" height="22" fill="#f3f4f6"/><rect x="580" y="254" width="6" height="10" fill="none" stroke="#f3f4f6" stroke-width="3"/>
    <rect x="566" y="250" width="14" height="4" fill="#78350f"/>
    <rect x="565" y="238" width="3" height="6" fill="#e5e7eb" opacity="0.6"><animate attributeName="y" values="242;228" dur="2s" repeatCount="indefinite"/><animate attributeName="opacity" values="0.6;0" dur="2s" repeatCount="indefinite"/></rect>
    <rect x="573" y="240" width="3" height="6" fill="#e5e7eb" opacity="0.6"><animate attributeName="y" values="244;230" dur="2.4s" repeatCount="indefinite"/><animate attributeName="opacity" values="0.6;0" dur="2.4s" repeatCount="indefinite"/></rect>

    <rect x="620" y="316" width="26" height="6" fill="#f59e0b"/><rect x="640" y="306" width="62" height="22" fill="#f59e0b"/>
    <rect x="652" y="306" width="4" height="22" fill="#d97706"/><rect x="668" y="306" width="4" height="22" fill="#d97706"/><rect x="684" y="306" width="4" height="22" fill="#d97706"/>
    <rect x="698" y="310" width="22" height="18" fill="#f59e0b"/><rect x="698" y="303" width="6" height="8" fill="#f59e0b"/><rect x="714" y="303" width="6" height="8" fill="#f59e0b"/>
    <rect x="704" y="319" width="4" height="2" fill="#3b2a12"/><rect x="713" y="319" width="4" height="2" fill="#3b2a12"/><rect x="708" y="323" width="4" height="2" fill="#f9a8d4"/>
    <text x="724" y="298" font-family="${MONO}" font-weight="bold" font-size="14" fill="#cbd5e1">z<animate attributeName="opacity" values="0;1;0" dur="3s" repeatCount="indefinite"/><animate attributeName="y" values="300;282" dur="3s" repeatCount="indefinite"/></text>
    <text x="736" y="286" font-family="${MONO}" font-weight="bold" font-size="10" fill="#cbd5e1">z<animate attributeName="opacity" values="0;1;0" dur="3s" begin="1s" repeatCount="indefinite"/><animate attributeName="y" values="288;270" dur="3s" begin="1s" repeatCount="indefinite"/></text>
  </g>
  <rect x="1.5" y="1.5" width="797" height="397" rx="13" fill="none" stroke="#3a3a5a" stroke-width="3"/>
</svg>
`;
}

/* ───────────────────────── profile card ───────────────────────── */

function wrap(text, width, maxLines) {
  const words = text.split(/\s+/).filter(Boolean);
  const out = [];
  let cur = "";
  for (const w of words) {
    if ((cur + " " + w).trim().length > width) { out.push(cur); cur = w; } else cur = (cur + " " + w).trim();
  }
  if (cur) out.push(cur);
  if (out.length > maxLines) { out.length = maxLines; out[maxLines - 1] = clip(out[maxLines - 1] + "…", width); }
  return out;
}

function buildProfile(d) {
  const G = "#4ade80", CARD = "#161b22", LINE = "#30363d";
  const card = (y, h) => `<rect x="1" y="${y}" width="798" height="${h}" rx="10" fill="${CARD}" stroke="${LINE}" stroke-width="2"/>`;
  const bio = wrap(d.bio || "Building things on the internet.", 58, 2);
  const meta = [d.location, `${d.followers} followers`, `${d.repos} repositories`, `★ ${d.stars} stars`].filter(Boolean).join("  ·  ");

  const avatar = d.avatar
    ? `<image href="${d.avatar}" x="676" y="34" width="96" height="96" style="image-rendering:pixelated" preserveAspectRatio="xMidYMid slice"/>`
    : `<rect x="676" y="34" width="96" height="96" fill="#21262d"/>`;

  const stats = [
    [fmt(d.commits), "COMMITS"], [fmt(d.prs), "PULL REQS"], [fmt(d.stars), "STARS"], [`${d.best}D`, "BEST STREAK"],
  ];
  const statSvg = stats
    .map(([v, l], i) => `<text x="${100 + i * 200}" y="236" text-anchor="middle" font-family="${MONO}" font-size="30" font-weight="bold" fill="#e6edf3">${esc(v)}</text>
    <text x="${100 + i * 200}" y="256" text-anchor="middle" font-family="${MONO}" font-size="10" letter-spacing="1" fill="#7d8590">${l}</text>`)
    .join("\n");

  // heatmap: last 38 weeks, columns = weeks (Sun..Sat)
  const WEEKS = 38;
  const slice = d.days.slice(-(WEEKS * 7));
  const offset = slice.length ? new Date(slice[0].date + "T00:00:00Z").getUTCDay() : 0;
  const palette = ["#21262d", "#0e4429", "#006d32", "#26a641", "#4ade80"];
  const cells = slice
    .map((day, i) => {
      const k = i + offset;
      return `<rect x="${28 + Math.floor(k / 7) * 15}" y="${342 + (k % 7) * 15}" width="12" height="12" rx="2" fill="${palette[day.level] ?? palette[0]}"/>`;
    })
    .join("");

  const side = [
    ["CURRENT STREAK", `${d.cur} ${d.cur === 1 ? "day" : "days"}`],
    ["BEST STREAK", `${d.best} days`],
    ["THIS YEAR", fmt(d.year)],
  ]
    .map(([l, v], i) => `<text x="652" y="${352 + i * 42}" font-family="${MONO}" font-size="9" letter-spacing="1" fill="#7d8590">${l}</text>
    <text x="652" y="${372 + i * 42}" font-family="${MONO}" font-size="18" font-weight="bold" fill="#e6edf3">${esc(v)}</text>`)
    .join("\n");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 470" width="800" height="470">
  ${card(1, 170)}
  <text x="28" y="34" font-family="${MONO}" font-size="12" font-weight="bold" letter-spacing="1" fill="${G}">&gt; ABOUT</text>
  <text x="28" y="76" font-family="${MONO}" font-size="26" font-weight="bold" fill="#e6edf3">${esc(d.name)}</text>
  ${bio.map((l, i) => `<text x="28" y="${102 + i * 20}" font-family="${MONO}" font-size="13" fill="#9da7b3">${esc(l)}</text>`).join("\n  ")}
  <text x="28" y="152" font-family="${MONO}" font-size="11" fill="#7d8590">${esc(clip(meta, 80))}</text>
  <rect x="672" y="30" width="104" height="104" fill="#0d1117" stroke="#6b7280" stroke-width="3"/>
  ${avatar}

  ${card(187, 86)}
  ${statSvg}

  ${card(290, 178)}
  <text x="28" y="320" font-family="${MONO}" font-size="12" font-weight="bold" letter-spacing="1" fill="${G}">&gt; ACTIVITY</text>
  ${cells}
  ${side}
</svg>
`;
}

/* ───────────────────────── main ───────────────────────── */

if (!USER && !MOCK) throw new Error("GH_USER is not set");
const data = await loadData();
mkdirSync(OUT, { recursive: true });
writeFileSync(`${OUT}/banner.svg`, buildBanner(data));
writeFileSync(`${OUT}/profile.svg`, buildProfile(data));
console.log(`Wrote ${OUT}/banner.svg and ${OUT}/profile.svg for ${data.login}`);
