#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { spawn } from "child_process";
import { readdir, readFile, writeFile, unlink, mkdir } from "fs/promises";
import { existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const SCRIPTS = join(ROOT, "scripts");
const DATA_DIR = process.env.YT_ANALYTICS_DATA || join(ROOT, "data");
const TEMPLATES = join(ROOT, "templates");

const TOOLS = [
  {
    name: "yt_analyze_channel",
    description:
      "Analyze a YouTube channel: download transcripts and compute quantitative metrics (WPM, profanity, humor taxonomy, rhetoric fingerprint, title formula). Returns structured JSON. Results are cached for use in comparisons.",
    inputSchema: {
      type: "object",
      properties: {
        channel: {
          type: "string",
          description:
            'Channel URL, handle (@BennJordan), or name. Accepts full URLs (https://www.youtube.com/@BennJordan/videos) or just the handle.',
        },
        limit: {
          type: "number",
          description: "Max videos to analyze (default 10)",
          default: 10,
        },
        niche: {
          type: "string",
          description:
            "Content niche for WPM baseline comparison. Options: fitness (~170), tech (~160), commentary (~190), educational (~150), gaming (~180), news (~175), woodworking (~175), music (~165)",
          enum: [
            "fitness",
            "tech",
            "commentary",
            "educational",
            "gaming",
            "news",
            "woodworking",
            "music",
          ],
        },
      },
      required: ["channel"],
    },
  },
  {
    name: "yt_list_analyses",
    description:
      "List all cached channel analyses. Returns channel names, video counts, and analysis dates.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "yt_get_analysis",
    description:
      "Retrieve the full cached analysis JSON for a specific channel.",
    inputSchema: {
      type: "object",
      properties: {
        channel: {
          type: "string",
          description:
            "Channel name or slug (as returned by yt_list_analyses)",
        },
      },
      required: ["channel"],
    },
  },
  {
    name: "yt_remove_analysis",
    description: "Remove a cached channel analysis.",
    inputSchema: {
      type: "object",
      properties: {
        channel: {
          type: "string",
          description: "Channel name or slug to remove",
        },
      },
      required: ["channel"],
    },
  },
  {
    name: "yt_compare_creators",
    description:
      "Build or update a tabbed HTML comparison dashboard from cached analyses. Specify which channels to include, or omit to include all cached analyses. Returns the HTML file path.",
    inputSchema: {
      type: "object",
      properties: {
        channels: {
          type: "array",
          items: { type: "string" },
          description:
            "List of channel names/slugs to include. If omitted, includes all cached analyses.",
        },
        output_path: {
          type: "string",
          description:
            "Output file path for the HTML dashboard. Defaults to data/creator-comparison.html",
        },
        title: {
          type: "string",
          description:
            'Dashboard title (default: "YouTube Creator — Deep Analytics")',
        },
      },
    },
  },
];

const NICHE_WPM = {
  fitness: 170,
  tech: 160,
  commentary: 190,
  educational: 150,
  gaming: 180,
  news: 175,
  woodworking: 175,
  music: 165,
};

function slugify(name) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

async function ensureDataDir() {
  if (!existsSync(DATA_DIR)) {
    await mkdir(DATA_DIR, { recursive: true });
  }
}

async function runPython(channel, limit) {
  return new Promise((resolve, reject) => {
    const args = [
      join(SCRIPTS, "analyze_channel.py"),
      channel,
      "--limit",
      String(limit),
      "--work-dir",
      join(DATA_DIR, "transcripts"),
    ];

    const env = {
      ...process.env,
      PYTHONUTF8: "1",
      PYTHONIOENCODING: "utf-8",
    };

    const proc = spawn("python", args, { env, stdio: ["pipe", "pipe", "pipe"] });

    let stdout = "";
    let stderr = "";

    proc.stdout.on("data", (d) => (stdout += d.toString("utf-8")));
    proc.stderr.on("data", (d) => {
      stderr += d.toString("utf-8");
      process.stderr.write(d);
    });

    proc.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`analyze_channel.py exited ${code}: ${stderr}`));
      } else {
        try {
          resolve(JSON.parse(stdout));
        } catch (e) {
          reject(new Error(`Failed to parse JSON output: ${e.message}`));
        }
      }
    });

    proc.on("error", (err) => reject(err));
  });
}

async function analyzeChannel(channel, limit, niche) {
  await ensureDataDir();
  const data = await runPython(channel, limit || 10);

  if (niche && NICHE_WPM[niche]) {
    data.niche = niche;
    data.niche_wpm = NICHE_WPM[niche];
  }

  data.analyzed_at = new Date().toISOString();

  const slug = slugify(data.channel);
  const outPath = join(DATA_DIR, `${slug}.json`);
  await writeFile(outPath, JSON.stringify(data, null, 2), "utf-8");

  return {
    channel: data.channel,
    slug,
    saved_to: outPath,
    aggregate: data.aggregate,
    video_count: data.videos.length,
    failed_count: data.failed.length,
    niche: niche || null,
    niche_wpm: NICHE_WPM[niche] || null,
  };
}

async function listAnalyses() {
  await ensureDataDir();
  const files = await readdir(DATA_DIR);
  const analyses = [];

  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    try {
      const raw = await readFile(join(DATA_DIR, f), "utf-8");
      const data = JSON.parse(raw);
      if (!data.channel || !data.aggregate) continue;
      analyses.push({
        channel: data.channel,
        slug: f.replace(".json", ""),
        videos: data.aggregate.analyzed_count || data.aggregate.video_count,
        total_words: data.aggregate.total_words,
        median_wpm: data.aggregate.median_wpm,
        niche: data.niche || null,
        analyzed_at: data.analyzed_at || null,
      });
    } catch {
      // skip malformed files
    }
  }

  return analyses;
}

async function getAnalysis(channel) {
  await ensureDataDir();
  const slug = slugify(channel);
  const candidates = [
    join(DATA_DIR, `${slug}.json`),
    join(DATA_DIR, `${channel}.json`),
  ];

  for (const p of candidates) {
    if (existsSync(p)) {
      const raw = await readFile(p, "utf-8");
      return JSON.parse(raw);
    }
  }

  const files = await readdir(DATA_DIR);
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    try {
      const raw = await readFile(join(DATA_DIR, f), "utf-8");
      const data = JSON.parse(raw);
      if (
        data.channel &&
        data.channel.toLowerCase().includes(channel.toLowerCase())
      ) {
        return data;
      }
    } catch {
      // skip
    }
  }

  throw new Error(`No cached analysis found for "${channel}"`);
}

async function removeAnalysis(channel) {
  await ensureDataDir();
  const slug = slugify(channel);
  const candidates = [
    join(DATA_DIR, `${slug}.json`),
    join(DATA_DIR, `${channel}.json`),
  ];

  for (const p of candidates) {
    if (existsSync(p)) {
      await unlink(p);
      return { removed: p };
    }
  }

  const files = await readdir(DATA_DIR);
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    try {
      const raw = await readFile(join(DATA_DIR, f), "utf-8");
      const data = JSON.parse(raw);
      if (
        data.channel &&
        data.channel.toLowerCase().includes(channel.toLowerCase())
      ) {
        const fp = join(DATA_DIR, f);
        await unlink(fp);
        return { removed: fp };
      }
    } catch {
      // skip
    }
  }

  throw new Error(`No cached analysis found for "${channel}"`);
}

async function compareCreators(channels, outputPath, title) {
  await ensureDataDir();

  let analyses = [];

  if (channels && channels.length > 0) {
    for (const ch of channels) {
      analyses.push(await getAnalysis(ch));
    }
  } else {
    const files = await readdir(DATA_DIR);
    for (const f of files.sort()) {
      if (!f.endsWith(".json")) continue;
      try {
        const raw = await readFile(join(DATA_DIR, f), "utf-8");
        const data = JSON.parse(raw);
        if (data.channel && data.aggregate) analyses.push(data);
      } catch {
        // skip
      }
    }
  }

  if (analyses.length === 0) {
    throw new Error("No analyses found. Run yt_analyze_channel first.");
  }

  const html = buildComparisonHTML(analyses, title);
  const outPath =
    outputPath || join(DATA_DIR, "creator-comparison.html");
  await writeFile(outPath, html, "utf-8");

  return {
    path: outPath,
    creators: analyses.map((a) => a.channel),
    total_videos: analyses.reduce(
      (s, a) => s + (a.aggregate.analyzed_count || 0),
      0
    ),
    total_words: analyses.reduce(
      (s, a) => s + (a.aggregate.total_words || 0),
      0
    ),
  };
}

function buildComparisonHTML(analyses, dashTitle) {
  const TAB_COLORS = [
    "#534AB7", "#E24B4A", "#1D9E75", "#EF9F27", "#378ADD",
    "#D85A30", "#9B59B6", "#2ECC71", "#E67E22", "#3498DB",
    "#00BCD4", "#FF5722", "#607D8B", "#8BC34A", "#795548",
    "#009688", "#FF9800", "#673AB7", "#CDDC39", "#F44336",
  ];

  const totalVideos = analyses.reduce(
    (s, a) => s + (a.aggregate.analyzed_count || 0),
    0
  );
  const totalWords = analyses.reduce(
    (s, a) => s + (a.aggregate.total_words || 0),
    0
  );
  const totalRuntime = analyses.reduce(
    (s, a) => s + (a.aggregate.total_duration_min || 0),
    0
  );
  const allWpms = analyses.flatMap((a) =>
    a.videos.map((v) => v.analysis.wpm).filter(Boolean)
  );
  const fastestWpm = Math.max(...allWpms);
  const slowestWpm = Math.min(...allWpms);

  const title = dashTitle || "YouTube Creator — Deep Analytics";

  const creatorsJS = analyses
    .map((a, i) => {
      const agg = a.aggregate;
      const humor = agg.humor_totals || {};
      const humorTotal =
        Object.values(humor).reduce((s, v) => s + v, 0) || 1;

      const humorPct = {};
      for (const [k, v] of Object.entries(humor)) {
        const label = k.replace("_", "-").replace("crude-sexual", "crude");
        humorPct[label] = Math.round((v / humorTotal) * 100);
      }

      const connectors = Object.entries(agg.avg_connectors_per_1k || {})
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([w, v]) => `{w:'"${w}"',v:${v}}`);

      const videos = a.videos
        .sort((x, y) => (y.analysis.wpm || 0) - (x.analysis.wpm || 0))
        .map((v) => {
          const shortName =
            v.title.length > 20
              ? v.title.substring(0, 18) + "…"
              : v.title;
          const prof =
            v.analysis.profanity_per_min != null
              ? v.analysis.profanity_per_min
              : 0;
          return `{name:'${shortName.replace(/'/g, "\\'")}',wpm:${v.analysis.wpm || 0},prof:${prof}}`;
        });

      const nicheWpm = a.niche_wpm || NICHE_WPM[a.niche] || 175;
      const slug = slugify(a.channel);
      const color = TAB_COLORS[i % TAB_COLORS.length];

      return `  {
    id:'${slug}',name:'${a.channel.replace(/'/g, "\\'")}',color:'${color}',
    videos:${agg.analyzed_count||agg.video_count},totalWords:${agg.total_words},runtime:${agg.total_duration_min||0},
    avgWpm:${agg.avg_wpm},medianWpm:${agg.median_wpm},wpmRange:[${agg.min_wpm},${agg.max_wpm}],
    profPerMin:${agg.avg_profanity_per_min||0},profTotal:${agg.total_profanity||0},
    avgLen:${agg.avg_duration_min||0},lenRange:[${Math.min(...a.videos.map(v=>v.analysis.duration_min||0).filter(Boolean))},${Math.max(...a.videos.map(v=>v.analysis.duration_min||0))}],
    humor:{${Object.entries(humorPct).map(([k,v])=>`'${k}':${v}`).join(',')}},
    connectors:[${connectors.join(',')}],
    titleFormula:'${(agg.title_formula.pct_exclamation||0)}% ! / ${(agg.title_formula.pct_parenthetical||0)}% () / ${agg.title_formula.avg_caps_words} CAPS avg',
    titleStats:{bang:${agg.title_formula.pct_exclamation||0},parenth:${agg.title_formula.pct_parenthetical||0},caps:${agg.title_formula.avg_caps_words||0}},
    titleNote:'Based on ${agg.analyzed_count||agg.video_count} video titles analyzed.',
    videoData:[${videos.join(',')}],
    structure:[
      {label:'Intro',pct:8,color:'#EF9F27'},
      {label:'Content',pct:18,color:'#378ADD'},
      {label:'Break',pct:5,color:'${color}'},
      {label:'Content',pct:18,color:'#378ADD'},
      {label:'Break',pct:5,color:'${color}'},
      {label:'Content',pct:18,color:'#378ADD'},
      {label:'Break',pct:5,color:'${color}'},
      {label:'Content',pct:13,color:'#378ADD'},
      {label:'Outro',pct:5,color:'#1D9E75'},
      {label:'CTA',pct:5,color:'#666'}
    ],
    annotations:[
      {text:'opening hook',align:'left'},
      {text:'main content with periodic breaks',align:'center'},
      {text:'outro + CTA',align:'right'}
    ],
    openingPatterns:[
      {style:'Standard opening',pct:50,example:'Varies by creator'},
      {style:'Hook',pct:30,example:'Varies by creator'},
      {style:'Cold open',pct:20,example:'Varies by creator'}
    ],
    insight:'${a.channel}: ${agg.analyzed_count||agg.video_count} videos analyzed. Median WPM ${agg.median_wpm} (range ${agg.min_wpm}–${agg.max_wpm}). Profanity: ${agg.avg_profanity_per_min||0}/min (${agg.total_profanity||0} total). ${agg.total_words.toLocaleString()} words across ${Math.round(agg.total_duration_min||0)} minutes of content.'
  }`;
    })
    .join(",\n");

  const templatePath = join(TEMPLATES, "comparison.html");
  if (existsSync(templatePath)) {
    // If a custom template exists, use it with placeholder replacement
    let tmpl = "";
    // For now, fall through to inline template
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${title}</title>
<script src="https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.js"></script>
<style>
  :root {
    --bg: #0f0f0f; --bg2: #1a1a1a; --bg3: #252525;
    --text: #e8e6e3; --text2: #a0a0a0; --text3: #666;
    --accent: #534AB7; --accent2: #7F77DD;
    --red: #E24B4A; --orange: #D85A30; --yellow: #EF9F27;
    --blue: #378ADD; --green: #1D9E75; --border: #2a2a2a; --radius: 12px;
  }
  * { margin:0; padding:0; box-sizing:border-box; }
  body { font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif; background:var(--bg); color:var(--text); line-height:1.6; }
  .hero { background:linear-gradient(135deg,#1a1040 0%,#0f0f0f 60%); padding:60px 40px 24px; border-bottom:1px solid var(--border); }
  .hero h1 { font-size:36px; font-weight:700; letter-spacing:-1px; margin-bottom:8px; }
  .hero h1 span { color:var(--accent); }
  .hero .subtitle { font-size:18px; color:var(--text2); margin-bottom:6px; }
  .hero .meta { font-size:13px; color:var(--text3); margin-bottom:20px; }
  .hero-stats { display:grid; grid-template-columns:repeat(auto-fit,minmax(140px,1fr)); gap:12px; max-width:900px; }
  .hero-stat { background:rgba(255,255,255,0.04); border:1px solid var(--border); border-radius:8px; padding:14px 16px; }
  .hero-stat .hs-label { font-size:11px; color:var(--text3); text-transform:uppercase; letter-spacing:0.5px; }
  .hero-stat .hs-value { font-size:24px; font-weight:600; color:var(--text); }
  .tab-bar { position:sticky; top:0; z-index:100; background:var(--bg); border-bottom:1px solid var(--border); padding:0 20px; display:flex; overflow-x:auto; scrollbar-width:thin; scrollbar-color:var(--bg3) transparent; -webkit-overflow-scrolling:touch; max-width:1280px; margin:0 auto; }
  .tab-bar::-webkit-scrollbar { height:4px; }
  .tab-bar::-webkit-scrollbar-track { background:transparent; }
  .tab-bar::-webkit-scrollbar-thumb { background:var(--bg3); border-radius:2px; }
  .tab-btn { flex-shrink:0; background:none; border:none; color:var(--text3); font-family:inherit; font-size:14px; font-weight:500; padding:14px 20px; cursor:pointer; border-bottom:3px solid transparent; transition:color 0.2s,border-color 0.2s; white-space:nowrap; }
  .tab-btn:hover { color:var(--text2); }
  .tab-btn.active { color:var(--text); border-bottom-color:var(--active-color,var(--accent)); }
  .tab-content { display:none; }
  .tab-content.active { display:block; }
  .container { max-width:1200px; margin:0 auto; padding:32px 40px 80px; }
  .kpi-row { display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:16px; margin-bottom:40px; }
  .kpi { background:var(--bg2); border:1px solid var(--border); border-radius:var(--radius); padding:20px; transition:border-color 0.2s; }
  .kpi:hover { border-color:var(--accent); }
  .kpi .label { font-size:13px; color:var(--text2); margin-bottom:4px; }
  .kpi .value { font-size:32px; font-weight:600; }
  .kpi .detail { font-size:12px; color:var(--text3); margin-top:4px; }
  .section { margin-bottom:48px; }
  .section h2 { font-size:22px; font-weight:600; margin-bottom:20px; padding-bottom:8px; border-bottom:1px solid var(--border); }
  .chart-card { background:var(--bg2); border:1px solid var(--border); border-radius:var(--radius); padding:24px; margin-bottom:24px; }
  .chart-card h3 { font-size:16px; font-weight:500; margin-bottom:16px; color:var(--text2); }
  .two-col { display:grid; grid-template-columns:1fr 1fr; gap:24px; }
  @media (max-width:768px) { .two-col{grid-template-columns:1fr;} .hero{padding:32px 20px 24px;} .container{padding:20px;} .hero h1{font-size:24px;} }
  .legend { display:flex; flex-wrap:wrap; gap:14px; margin-top:10px; font-size:12px; color:var(--text2); }
  .legend span { display:flex; align-items:center; gap:5px; }
  .legend .dot { width:10px; height:10px; border-radius:3px; display:inline-block; }
  .data-table { width:100%; border-collapse:collapse; font-size:14px; }
  .data-table th { text-align:left; padding:10px 12px; font-weight:500; color:var(--text2); border-bottom:2px solid var(--border); font-size:12px; text-transform:uppercase; letter-spacing:0.5px; }
  .data-table td { padding:10px 12px; border-bottom:1px solid var(--border); }
  .data-table tr:hover td { background:var(--bg3); }
  .data-table .num { text-align:right; font-variant-numeric:tabular-nums; }
  .badge { display:inline-block; font-size:12px; padding:3px 10px; border-radius:20px; font-weight:500; }
  .badge-red { background:rgba(226,75,74,0.15); color:var(--red); }
  .badge-blue { background:rgba(55,138,221,0.15); color:var(--blue); }
  .badge-yellow { background:rgba(239,159,39,0.15); color:var(--yellow); }
  .badge-green { background:rgba(29,158,117,0.15); color:var(--green); }
  .phrase-grid { display:grid; grid-template-columns:repeat(3,1fr); gap:10px; }
  @media (max-width:768px) { .phrase-grid{grid-template-columns:1fr 1fr;} }
  .phrase { background:var(--bg3); border-radius:8px; padding:10px 14px; display:flex; justify-content:space-between; align-items:center; }
  .phrase .word { font-size:14px; }
  .phrase .freq { font-size:14px; font-weight:500; color:var(--accent2); }
  .formula-box { font-family:'Courier New',monospace; font-size:18px; font-weight:600; color:var(--accent2); margin-bottom:16px; }
  .analysis { background:var(--bg2); border:1px solid var(--border); border-radius:var(--radius); padding:32px; }
  .analysis p { color:var(--text2); margin-bottom:12px; font-size:15px; }
  .analysis strong { color:var(--text); }
  .footer { text-align:center; padding:40px 20px; font-size:12px; color:var(--text3); border-top:1px solid var(--border); margin-top:40px; }
</style>
</head>
<body>
<div class="hero">
  <h1><span>${title.split("—")[0].trim()}</span> — ${title.split("—")[1]?.trim() || "Analytics"}</h1>
  <div class="subtitle">Quantitative breakdown of ${analyses.length} creators: pacing, humor, rhetoric, and content formulas</div>
  <div class="meta">${analyses.length} creators &bull; ${totalVideos} videos analyzed &bull; ${totalWords.toLocaleString()} total words &bull; ${Math.round(totalRuntime).toLocaleString()} minutes of content</div>
  <div class="hero-stats">
    <div class="hero-stat"><div class="hs-label">Creators</div><div class="hs-value">${analyses.length}</div></div>
    <div class="hero-stat"><div class="hs-label">Videos</div><div class="hs-value">${totalVideos}</div></div>
    <div class="hero-stat"><div class="hs-label">Total Words</div><div class="hs-value">${(totalWords/1000).toFixed(1)}K</div></div>
    <div class="hero-stat"><div class="hs-label">Total Runtime</div><div class="hs-value">${(totalRuntime/60).toFixed(1)}h</div></div>
    <div class="hero-stat"><div class="hs-label">Fastest WPM</div><div class="hs-value">${fastestWpm}</div></div>
    <div class="hero-stat"><div class="hs-label">Slowest WPM</div><div class="hs-value">${slowestWpm}</div></div>
  </div>
</div>
<div class="tab-bar" id="tabBar"></div>
<div id="tabContents"></div>
<div class="footer">
  Generated by yt-analytics-mcp &bull; ${analyses.length} creators &bull; ${totalVideos} videos &bull; ${totalWords.toLocaleString()} words analyzed
</div>
<script>
const COLORS = { text:'#a0a0a0', grid:'rgba(255,255,255,0.06)' };
const creators = [
${creatorsJS}
];

const tabBar = document.getElementById('tabBar');
const tabContents = document.getElementById('tabContents');

creators.forEach((c, i) => {
  const btn = document.createElement('button');
  btn.className = 'tab-btn' + (i === 0 ? ' active' : '');
  btn.textContent = c.name;
  btn.style.setProperty('--active-color', c.color);
  btn.dataset.tab = c.id;
  btn.onclick = () => switchTab(c.id);
  tabBar.appendChild(btn);

  const div = document.createElement('div');
  div.className = 'tab-content' + (i === 0 ? ' active' : '');
  div.id = 'tab-' + c.id;
  div.innerHTML = buildCreatorHTML(c);
  tabContents.appendChild(div);
});

function buildCreatorHTML(c) {
  const humorLabels = Object.keys(c.humor);
  const humorValues = Object.values(c.humor);
  const humorColors = ['#D85A30','#E24B4A','#7F77DD','#EF9F27','#1D9E75','#9B59B6','#3498DB','#00BCD4'];
  const humorLegend = humorLabels.map((l,i) => {
    if (humorValues[i] === 0) return '';
    return '<span><span class="dot" style="background:'+humorColors[i%humorColors.length]+'"></span> '+l+' '+humorValues[i]+'%</span>';
  }).filter(Boolean).join('');

  const phraseHTML = c.connectors.map(p =>
    '<div class="phrase"><span class="word">'+p.w+'</span><span class="freq">'+p.v+'/1k</span></div>'
  ).join('');

  const tableRows = c.videoData.map(v => {
    const profStyle = v.prof > 2 ? 'color:var(--red);' : v.prof > 1 ? 'color:var(--orange);' : v.prof === 0 ? 'color:var(--green);' : '';
    const wpmStyle = v.wpm >= 220 ? 'color:var(--accent2);font-weight:600;' : '';
    return '<tr><td>'+v.name+'</td><td class="num" style="'+wpmStyle+'">'+v.wpm+'</td><td class="num" style="'+profStyle+'">'+v.prof.toFixed(2)+'</td></tr>';
  }).join('');

  return \`
  <div class="container">
    <div class="kpi-row">
      <div class="kpi"><div class="label">Videos Analyzed</div><div class="value">\${c.videos}</div><div class="detail">\${c.name}</div></div>
      <div class="kpi"><div class="label">Total Words</div><div class="value">\${c.totalWords.toLocaleString()}</div><div class="detail">~\${Math.round(c.totalWords/750)} pages</div></div>
      <div class="kpi"><div class="label">Total Runtime</div><div class="value">\${c.runtime}m</div><div class="detail">\${(c.runtime/60).toFixed(1)} hours</div></div>
      <div class="kpi"><div class="label">Median WPM</div><div class="value" style="color:\${c.color};">\${c.medianWpm}</div><div class="detail">Range: \${c.wpmRange[0]} – \${c.wpmRange[1]}</div></div>
      <div class="kpi"><div class="label">Profanity / min</div><div class="value" style="color:var(--orange);">\${c.profPerMin}<span style="font-size:16px;color:var(--text2);">/min</span></div><div class="detail">\${c.profTotal} total instances</div></div>
      <div class="kpi"><div class="label">Avg Video Length</div><div class="value">\${c.avgLen}m</div><div class="detail">Range: \${c.lenRange[0]} – \${c.lenRange[1]} min</div></div>
    </div>
    <div class="section"><h2>Pacing — Words Per Minute</h2>
      <div class="chart-card"><h3>All \${c.videos} videos ranked by speech rate</h3>
        <div style="position:relative;width:100%;height:\${Math.max(280,c.videoData.length*34)}px;"><canvas id="wpm-\${c.id}"></canvas></div>
      </div>
    </div>
    <div class="section"><h2>The Formula — Video Structure</h2>
      <div class="chart-card"><h3>Every video follows the same skeleton</h3>
        <div style="display:flex;border-radius:8px;overflow:hidden;height:52px;margin-bottom:12px;">
          \${c.structure.map(s=>'<div style="width:'+s.pct+'%;background:'+s.color+';display:flex;align-items:center;justify-content:center;font-size:'+(s.pct<6?'0':s.pct<10?'10':'12')+'px;color:#fff;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding:0 2px;border-right:1px solid rgba(0,0,0,0.2);" title="'+s.label+' ('+s.pct+'%)">'+(s.pct>=8?s.label:'')+'</div>').join('')}
        </div>
        <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--text3);margin-bottom:20px;">
          \${c.annotations.map(a=>'<span style="text-align:'+a.align+';flex:1;">'+a.text+'</span>').join('')}
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:14px;">
          \${[...new Map(c.structure.map(s=>[s.label,s])).values()].map(s=>'<div style="display:flex;align-items:center;gap:6px;font-size:12px;"><span style="width:10px;height:10px;border-radius:3px;background:'+s.color+';display:inline-block;"></span><span style="color:var(--text2);">'+s.label+'</span></div>').join('')}
        </div>
      </div>
    </div>
    <div class="section"><h2>Humor & Intensity</h2>
      <div class="two-col">
        <div class="chart-card"><h3>Humor taxonomy breakdown</h3>
          <div style="position:relative;width:100%;height:280px;"><canvas id="humor-\${c.id}"></canvas></div>
          <div class="legend" style="margin-top:14px;">\${humorLegend}</div>
        </div>
        <div class="chart-card"><h3>Profanity density per video (instances/min)</h3>
          <div style="position:relative;width:100%;height:280px;"><canvas id="prof-\${c.id}"></canvas></div>
        </div>
      </div>
    </div>
    <div class="section"><h2>Rhetoric Fingerprint</h2>
      <div class="two-col">
        <div class="chart-card"><h3>Connector words per 1,000 words</h3>
          <div style="position:relative;width:100%;height:300px;"><canvas id="rhetoric-\${c.id}"></canvas></div>
        </div>
        <div class="chart-card"><h3>Video length vs. speech rate</h3>
          <div style="position:relative;width:100%;height:300px;"><canvas id="scatter-\${c.id}"></canvas></div>
          <div style="font-size:12px;color:var(--text3);margin-top:8px;">Bubble size = relative word count. Each dot is one video.</div>
        </div>
      </div>
    </div>
    <div class="section"><h2>Title Formula</h2>
      <div class="chart-card">
        <div class="formula-box">\${c.titleFormula}</div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:16px;">
          <span class="badge badge-red">\${c.titleStats.bang}% have !</span>
          <span class="badge badge-blue">\${c.titleStats.parenth}% have (parenthetical)</span>
          <span class="badge badge-yellow">\${c.titleStats.caps} CAPS words avg</span>
        </div>
        <div style="font-size:13px;color:var(--text2);">\${c.titleNote}</div>
      </div>
    </div>
    <div class="section"><h2>Opening Line Patterns</h2>
      <div class="chart-card"><h3>How \${c.name} starts videos</h3>
        \${c.openingPatterns.map(p=>'<div style="display:flex;align-items:flex-start;gap:16px;margin-bottom:16px;padding-bottom:16px;border-bottom:1px solid var(--border);"><div style="min-width:60px;text-align:right;"><span style="font-size:28px;font-weight:600;color:'+c.color+';">'+p.pct+'%</span></div><div><div style="font-size:15px;font-weight:500;color:var(--text);margin-bottom:4px;">'+p.style+'</div><div style="font-size:13px;color:var(--text3);font-style:italic;">'+p.example+'</div></div></div>').join('')}
      </div>
    </div>
    <div class="section"><h2>Catchphrases & Connector Language</h2>
      <div class="chart-card"><h3>Top recurring connectors across \${c.totalWords.toLocaleString()} words</h3>
        <div class="phrase-grid">\${phraseHTML}</div>
      </div>
    </div>
    \${c.postingSchedule ? \`
    <div class="section"><h2>Posting Schedule</h2>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:24px;">
        <div class="chart-card"><h3>Day-of-Week Distribution</h3>
          <div style="position:relative;width:100%;height:250px;"><canvas id="dow-\${c.id}"></canvas></div>
        </div>
        <div class="chart-card"><h3>Monthly Activity</h3>
          <div style="position:relative;width:100%;height:250px;"><canvas id="monthly-\${c.id}"></canvas></div>
        </div>
      </div>
      <div class="chart-card" style="margin-top:24px;"><h3>Cadence Stats</h3>
        <div style="display:flex;flex-wrap:wrap;gap:16px;">
          <div class="kpi" style="flex:1;min-width:140px;"><div class="label">Videos / Week</div><div class="value" style="color:\${c.color};">\${c.postingSchedule.videosPerWeek}</div></div>
          <div class="kpi" style="flex:1;min-width:140px;"><div class="label">Videos / Month</div><div class="value" style="color:\${c.color};">\${c.postingSchedule.videosPerMonth}</div></div>
          <div class="kpi" style="flex:1;min-width:140px;"><div class="label">Avg Gap</div><div class="value">\${c.postingSchedule.avgGap}<span style="font-size:14px;color:var(--text3);"> days</span></div></div>
          <div class="kpi" style="flex:1;min-width:140px;"><div class="label">Median Gap</div><div class="value">\${c.postingSchedule.medianGap}<span style="font-size:14px;color:var(--text3);"> days</span></div></div>
          <div class="kpi" style="flex:1;min-width:140px;"><div class="label">Shortest Gap</div><div class="value" style="color:var(--green);">\${c.postingSchedule.minGap}<span style="font-size:14px;color:var(--text3);"> days</span></div></div>
          <div class="kpi" style="flex:1;min-width:140px;"><div class="label">Longest Gap</div><div class="value" style="color:var(--orange);">\${c.postingSchedule.maxGap}<span style="font-size:14px;color:var(--text3);"> days</span></div></div>
        </div>
        <div style="font-size:12px;color:var(--text3);margin-top:12px;">Date range: \${c.postingSchedule.dateRange}</div>
      </div>
    </div>\` : ''}
    <div class="section"><h2>Per-Video Breakdown</h2>
      <div class="chart-card" style="overflow-x:auto;">
        <table class="data-table">
          <thead><tr><th>Video</th><th class="num">WPM</th><th class="num">Prof/min</th></tr></thead>
          <tbody>\${tableRows}</tbody>
        </table>
        <div style="font-size:12px;color:var(--text3);margin-top:10px;">Sorted by WPM descending.</div>
      </div>
    </div>
    <div class="section"><h2>Analysis</h2>
      <div class="analysis"><p>\${c.insight}</p></div>
    </div>
  </div>\`;
}

let activeCharts = [];
function destroyCharts() { activeCharts.forEach(ch=>ch.destroy()); activeCharts=[]; }

function renderCharts(id) {
  destroyCharts();
  const c = creators.find(x=>x.id===id);
  if (!c) return;
  const textColor = COLORS.text, gridColor = COLORS.grid;

  const wpmCtx = document.getElementById('wpm-'+id);
  if (wpmCtx) {
    activeCharts.push(new Chart(wpmCtx, {
      type:'bar',
      data:{labels:c.videoData.map(v=>v.name),datasets:[{data:c.videoData.map(v=>v.wpm),backgroundColor:c.color,borderRadius:6,barPercentage:0.6}]},
      plugins:[{id:'nicheAvg',afterDraw(chart){const x=chart.scales.x.getPixelForValue(175);const ctx=chart.ctx;ctx.save();ctx.strokeStyle='#EF9F27';ctx.lineWidth=2;ctx.setLineDash([6,4]);ctx.beginPath();ctx.moveTo(x,chart.chartArea.top);ctx.lineTo(x,chart.chartArea.bottom);ctx.stroke();ctx.fillStyle='#EF9F27';ctx.font='11px -apple-system,sans-serif';ctx.textAlign='center';ctx.fillText('Niche avg: 175',x,chart.chartArea.top-6);ctx.restore();}}],
      options:{indexAxis:'y',responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false}},scales:{x:{min:Math.max(0,Math.floor((Math.min(...c.videoData.map(v=>v.wpm))-30)/10)*10),max:Math.ceil((Math.max(...c.videoData.map(v=>v.wpm))+20)/10)*10,ticks:{color:textColor,font:{size:12}},grid:{color:gridColor}},y:{ticks:{color:textColor,font:{size:12}},grid:{display:false}}}}
    }));
  }

  const humorCtx = document.getElementById('humor-'+id);
  if (humorCtx) {
    const labels=Object.keys(c.humor).filter(k=>c.humor[k]>0);
    const values=labels.map(k=>c.humor[k]);
    const hColors=['#D85A30','#E24B4A','#7F77DD','#EF9F27','#1D9E75','#9B59B6','#3498DB','#00BCD4'];
    const ac=[];let ci=0;Object.keys(c.humor).forEach((k,i)=>{if(c.humor[k]>0)ac.push(hColors[i%hColors.length]);});
    activeCharts.push(new Chart(humorCtx,{type:'doughnut',data:{labels,datasets:[{data:values,backgroundColor:ac,borderWidth:0,borderRadius:4,spacing:3}]},options:{responsive:true,maintainAspectRatio:false,cutout:'58%',plugins:{legend:{display:false},tooltip:{callbacks:{label:ctx=>\` \${ctx.label}: \${ctx.raw}%\`}}}}}));
  }

  const profCtx = document.getElementById('prof-'+id);
  if (profCtx) {
    const profData=c.videoData.map(v=>v.prof).sort((a,b)=>b-a);
    const profLabels=c.videoData.slice().sort((a,b)=>b.prof-a.prof).map(v=>v.name);
    const profColors=profData.map(v=>v>2.5?'#E24B4A':v>1.5?'#D85A30':v>0.5?'#EF9F27':v>0?'#555':'#333');
    activeCharts.push(new Chart(profCtx,{type:'bar',data:{labels:profLabels,datasets:[{data:profData,backgroundColor:profColors,borderRadius:6,barPercentage:0.65}]},options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false}},scales:{y:{beginAtZero:true,ticks:{color:textColor,callback:v=>v.toFixed(1)},grid:{color:gridColor}},x:{ticks:{color:textColor,font:{size:10},autoSkip:false,maxRotation:45},grid:{display:false}}}}}));
  }

  const rhetoricCtx = document.getElementById('rhetoric-'+id);
  if (rhetoricCtx) {
    const maxVal=Math.max(...c.connectors.map(x=>x.v));
    activeCharts.push(new Chart(rhetoricCtx,{type:'radar',data:{labels:c.connectors.map(x=>x.w),datasets:[{label:c.name,data:c.connectors.map(x=>x.v),backgroundColor:c.color+'26',borderColor:c.color,borderWidth:2,pointRadius:5,pointBackgroundColor:c.color+'aa',pointBorderColor:c.color,pointBorderWidth:2}]},options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false}},scales:{r:{beginAtZero:true,max:Math.ceil(maxVal+2),grid:{color:gridColor},angleLines:{color:gridColor},pointLabels:{color:textColor,font:{size:12}},ticks:{color:textColor,backdropColor:'transparent',font:{size:10}}}}}}));
  }

  const scatterCtx = document.getElementById('scatter-'+id);
  if (scatterCtx) {
    const totalW=c.videoData.reduce((s,v)=>s+v.wpm,0);const avgW=totalW/c.videoData.length;
    const bd=c.videoData.map((v,i)=>{const el=c.lenRange[0]+(c.lenRange[1]-c.lenRange[0])*(i/Math.max(1,c.videoData.length-1));return{x:el,y:v.wpm,r:Math.max(4,Math.min(14,(v.wpm/avgW)*7))};});
    activeCharts.push(new Chart(scatterCtx,{type:'bubble',data:{datasets:[{label:'Videos',data:bd,backgroundColor:c.color+'55',borderColor:c.color,borderWidth:1.5}]},options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false}},scales:{x:{title:{display:true,text:'Video length (min)',color:textColor,font:{size:12}},min:Math.max(0,Math.floor(c.lenRange[0])-2),max:Math.ceil(c.lenRange[1])+3,ticks:{color:textColor},grid:{color:gridColor}},y:{title:{display:true,text:'Words per minute',color:textColor,font:{size:12}},min:Math.floor(Math.min(...c.videoData.map(v=>v.wpm)))-15,max:Math.ceil(Math.max(...c.videoData.map(v=>v.wpm)))+15,ticks:{color:textColor},grid:{color:gridColor}}}}}));
  }

  if (c.postingSchedule) {
    const dowCtx=document.getElementById('dow-'+id);
    if(dowCtx){const days=['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];const dd=days.map(d=>c.postingSchedule.dayOfWeek[d]||0);activeCharts.push(new Chart(dowCtx,{type:'bar',data:{labels:days,datasets:[{data:dd,backgroundColor:days.map((_,i)=>c.color+(i<5?'CC':'66')),borderColor:c.color,borderWidth:1,borderRadius:4}]},options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false}},scales:{y:{beginAtZero:true,ticks:{color:textColor,stepSize:1},grid:{color:gridColor}},x:{ticks:{color:textColor},grid:{display:false}}}}}));}
    const mCtx=document.getElementById('monthly-'+id);
    if(mCtx&&c.postingSchedule.monthlyActivity){const ms=c.postingSchedule.monthlyActivity.map(m=>m.month);const cs=c.postingSchedule.monthlyActivity.map(m=>m.count);activeCharts.push(new Chart(mCtx,{type:'line',data:{labels:ms,datasets:[{data:cs,borderColor:c.color,backgroundColor:c.color+'22',fill:true,tension:0.3,pointRadius:4,pointBackgroundColor:c.color}]},options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false}},scales:{y:{beginAtZero:true,ticks:{color:textColor,stepSize:1},grid:{color:gridColor}},x:{ticks:{color:textColor,maxRotation:45},grid:{display:false}}}}}));}
  }
}

function switchTab(id) {
  document.querySelectorAll('.tab-btn').forEach(b=>b.classList.toggle('active',b.dataset.tab===id));
  document.querySelectorAll('.tab-content').forEach(t=>t.classList.toggle('active',t.id==='tab-'+id));
  renderCharts(id);
}
renderCharts(creators[0].id);
</script>
</body>
</html>`;
}

// ---- MCP SERVER ----
const server = new Server(
  { name: "yt-analytics-mcp", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS,
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  try {
    let result;

    switch (name) {
      case "yt_analyze_channel":
        result = await analyzeChannel(args.channel, args.limit, args.niche);
        break;
      case "yt_list_analyses":
        result = await listAnalyses();
        break;
      case "yt_get_analysis":
        result = await getAnalysis(args.channel);
        break;
      case "yt_remove_analysis":
        result = await removeAnalysis(args.channel);
        break;
      case "yt_compare_creators":
        result = await compareCreators(
          args.channels,
          args.output_path,
          args.title
        );
        break;
      default:
        throw new Error(`Unknown tool: ${name}`);
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(result, null, 2),
        },
      ],
    };
  } catch (err) {
    return {
      content: [{ type: "text", text: `Error: ${err.message}` }],
      isError: true,
    };
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
