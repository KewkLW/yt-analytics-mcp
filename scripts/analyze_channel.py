"""
YouTube Channel Deep Analytics — transcript extraction + quantitative analysis.

Usage:
    python analyze_channel.py <channel_url_or_handle> [--limit N] [--skip-download] [--work-dir DIR]

Outputs JSON to stdout with per-video and aggregate metrics:
    WPM, profanity density, humor markers, rhetoric fingerprint, title formula, video structure.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import time
from collections import Counter
from datetime import datetime, timedelta
from html import unescape
from pathlib import Path


PROFANITY = {
    "shit", "damn", "hell", "ass", "crap", "bullshit", "dumbass", "badass",
    "goddamn", "bastard", "piss", "suck", "sucks", "sucking", "bitch",
    "dick", "balls", "nuts", "butt", "screw", "screwed", "freaking",
    "frickin", "freakin", "friggin",
}

CONNECTORS = ["but", "so", "because", "now", "if you", "for example", "the fact that",
              "turns out", "actually", "literally", "basically", "obviously", "honestly"]

HUMOR_CRUDE_PATTERNS = [
    r"\bballs?\b", r"\bnuts?\b", r"\bdick\b", r"\bbutt\b", r"\bass\b",
    r"\bboner\b", r"\berect\b", r"\bhard[- ]?on\b", r"\bpenis\b",
    r"\bsex\w*\b", r"\bhorn[yi]\b", r"\bnaked\b", r"\bstrip\b",
    r"\bjerk\w*\b", r"\bwank\b", r"\bpleasur\w*\b", r"\bvirgin\b",
    r"\bturn\w* (?:me |you )?on\b", r"\bsize\b.*\b(?:matter|big|small|huge)\b",
]

HUMOR_SELF_DEPRECATING = [
    r"\bi(?:'m| am) (?:stupid|dumb|idiot|wrong|bad|terrible|ugly|fat|skinny)\b",
    r"\bmy (?:stupid|dumb|ugly|fat|skinny)\b",
    r"\bi suck\b", r"\bi(?:'m| am) not (?:smart|good|great)\b",
    r"\bdon'?t judge me\b", r"\bdon'?t look at me\b",
]

HUMOR_CONFRONTATIONAL = [
    r"\byou(?:'re| are) (?:wrong|stupid|dumb|an idiot)\b",
    r"\bstop (?:doing|being|saying)\b", r"\bwhat are you doing\b",
    r"\bnobody (?:cares|asked)\b", r"\bget out of here\b",
    r"\bshut up\b", r"\bfight me\b", r"\bcome at me\b",
]

HUMOR_HYPERBOLIC = [
    r"\b(?:literally|actually) (?:die|dead|dying|kill|insane|crazy)\b",
    r"\bblow\w* (?:your |my )?mind\b", r"\bgame[ -]?changer\b",
    r"\blife[ -]?changing\b", r"\bworld.?ending\b",
    r"\bmillion\b", r"\bbillion\b",
    r"\bthe (?:best|worst|greatest|most insane)\b",
]


def run_yt_dlp(args_list):
    cmd = ["yt-dlp"] + args_list
    result = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8")
    return result


def fetch_upload_dates(channel_url, count):
    """Fetch upload dates using yt-dlp --print (fast, no full metadata)."""
    print(f"Fetching upload dates for up to {count} videos...", file=sys.stderr)
    args = ["--skip-download", "--print", "%(id)s %(upload_date)s",
            "--playlist-end", str(count), channel_url + "/videos"]
    result = run_yt_dlp(args)
    dates = {}
    if result.returncode == 0 and result.stdout.strip():
        for line in result.stdout.strip().split("\n"):
            parts = line.strip().split(" ", 1)
            if len(parts) == 2 and parts[1] and parts[1] != "NA":
                dates[parts[0]] = parts[1]
    print(f"  got {len(dates)} dates", file=sys.stderr)
    return dates


def get_channel_videos(channel_url, limit=None, max_age_days=None):
    """Fetch video list from channel using yt-dlp flat playlist."""
    args = ["--flat-playlist", "-J", channel_url + "/videos"]
    result = run_yt_dlp(args)
    if result.returncode != 0:
        print(f"Error fetching channel: {result.stderr}", file=sys.stderr)
        sys.exit(1)

    data = json.loads(result.stdout)
    entries = data.get("entries", [])

    has_dates = any(e.get("upload_date") for e in entries[:5])

    if max_age_days and limit:
        fetch_count = min(len(entries), limit * 3, 100)
    else:
        fetch_count = limit if limit else min(len(entries), 60)
    if not has_dates and entries:
        date_map = fetch_upload_dates(channel_url, fetch_count)
        for e in entries:
            if e.get("id") in date_map:
                e["upload_date"] = date_map[e["id"]]

    cutoff = None
    if max_age_days:
        cutoff = datetime.now() - timedelta(days=max_age_days)
        print(f"Filtering videos newer than {cutoff.strftime('%Y-%m-%d')} ({max_age_days} days)", file=sys.stderr)

    videos = []
    for e in entries:
        upload_date_str = e.get("upload_date")
        upload_date = None
        if upload_date_str:
            try:
                upload_date = datetime.strptime(upload_date_str, "%Y%m%d")
            except ValueError:
                pass

        if cutoff and upload_date and upload_date < cutoff:
            continue

        vid = {
            "id": e.get("id"),
            "title": e.get("title", ""),
            "duration": e.get("duration"),
            "url": f"https://www.youtube.com/watch?v={e.get('id')}",
            "upload_date": upload_date.strftime("%Y-%m-%d") if upload_date else None,
        }
        videos.append(vid)

    if limit:
        videos = videos[:limit]

    return videos, data.get("channel", data.get("uploader", "Unknown"))


def download_transcript(video_id, work_dir):
    """Download auto-generated subtitles via yt-dlp srv1 format."""
    out_path = work_dir / f"{video_id}"
    srv1_path = work_dir / f"{video_id}.en.srv1"

    if srv1_path.exists():
        return srv1_path

    args = [
        "--write-auto-sub", "--sub-lang", "en", "--sub-format", "srv1",
        "--skip-download", "-o", str(out_path),
        f"https://www.youtube.com/watch?v={video_id}"
    ]
    result = run_yt_dlp(args)

    if srv1_path.exists():
        return srv1_path

    vtt_path = work_dir / f"{video_id}.en.vtt"
    if vtt_path.exists():
        return vtt_path

    return None


def try_transcript_api(video_id):
    """Try youtube_transcript_api first (faster, no file needed)."""
    try:
        from youtube_transcript_api import YouTubeTranscriptApi
        transcript = YouTubeTranscriptApi.get_transcript(video_id)
        return " ".join(t["text"] for t in transcript), sum(t.get("duration", 0) for t in transcript)
    except Exception:
        return None, None


def parse_srv1(filepath):
    """Parse srv1 XML subtitle file into plain text and duration."""
    content = filepath.read_text(encoding="utf-8", errors="replace")
    matches = re.findall(r'<text[^>]*start="([^"]*)"[^>]*dur="([^"]*)"[^>]*>(.*?)</text>', content, re.DOTALL)
    if not matches:
        matches_simple = re.findall(r'<text[^>]*>(.*?)</text>', content, re.DOTALL)
        text = " ".join(unescape(m).replace("\n", " ") for m in matches_simple)
        text = re.sub(r'\s+', ' ', text).strip()
        return text, None

    texts = []
    max_end = 0.0
    for start_s, dur_s, txt in matches:
        texts.append(unescape(txt).replace("\n", " "))
        try:
            end = float(start_s) + float(dur_s)
            if end > max_end:
                max_end = end
        except ValueError:
            pass

    text = " ".join(texts)
    text = re.sub(r'\s+', ' ', text).strip()
    return text, max_end if max_end > 0 else None


def parse_vtt(filepath):
    """Parse VTT subtitle file into plain text."""
    content = filepath.read_text(encoding="utf-8", errors="replace")
    lines = content.split("\n")
    texts = []
    for line in lines:
        line = line.strip()
        if not line or line.startswith("WEBVTT") or line.startswith("Kind:") or line.startswith("Language:"):
            continue
        if re.match(r'^\d{2}:\d{2}', line) or re.match(r'^\d+$', line):
            continue
        clean = re.sub(r'<[^>]+>', '', line)
        if clean.strip():
            texts.append(clean.strip())
    text = " ".join(texts)
    text = re.sub(r'\s+', ' ', text).strip()
    return text


def analyze_text(text, duration_sec):
    """Run all quantitative analyses on a transcript."""
    words = text.lower().split()
    word_count = len(words)
    duration_min = duration_sec / 60.0 if duration_sec else None
    wpm = word_count / duration_min if duration_min and duration_min > 0 else None

    profanity_count = sum(1 for w in words if w.strip(".,!?'\"()") in PROFANITY)
    profanity_per_min = profanity_count / duration_min if duration_min else None

    connector_counts = {}
    text_lower = text.lower()
    for c in CONNECTORS:
        count = len(re.findall(r'\b' + re.escape(c) + r'\b', text_lower))
        if count > 0:
            connector_counts[c] = round(count / (word_count / 1000), 1) if word_count > 0 else 0

    humor = {"crude_sexual": 0, "self_deprecating": 0, "confrontational": 0, "hyperbolic": 0, "absurd": 0}
    for pat in HUMOR_CRUDE_PATTERNS:
        humor["crude_sexual"] += len(re.findall(pat, text_lower))
    for pat in HUMOR_SELF_DEPRECATING:
        humor["self_deprecating"] += len(re.findall(pat, text_lower))
    for pat in HUMOR_CONFRONTATIONAL:
        humor["confrontational"] += len(re.findall(pat, text_lower))
    for pat in HUMOR_HYPERBOLIC:
        humor["hyperbolic"] += len(re.findall(pat, text_lower))

    sentences = re.split(r'[.!?]+', text)
    avg_sentence_len = sum(len(s.split()) for s in sentences if s.strip()) / max(len([s for s in sentences if s.strip()]), 1)

    return {
        "word_count": word_count,
        "duration_sec": round(duration_sec, 1) if duration_sec else None,
        "duration_min": round(duration_min, 1) if duration_min else None,
        "wpm": round(wpm, 1) if wpm else None,
        "profanity_count": profanity_count,
        "profanity_per_min": round(profanity_per_min, 2) if profanity_per_min else None,
        "connectors_per_1k": connector_counts,
        "humor_counts": humor,
        "avg_sentence_words": round(avg_sentence_len, 1),
    }


def analyze_title(title):
    """Analyze a video title for formula patterns."""
    caps_words = len(re.findall(r'\b[A-Z]{2,}\b', title))
    has_exclamation = "!" in title
    has_parenthetical = bool(re.search(r'\(.*?\)', title))
    has_pipe = "|" in title
    has_question = "?" in title
    word_count = len(title.split())

    return {
        "title": title,
        "word_count": word_count,
        "caps_words": caps_words,
        "has_exclamation": has_exclamation,
        "has_parenthetical": has_parenthetical,
        "has_pipe": has_pipe,
        "has_question": has_question,
    }


def compute_posting_schedule(results):
    """Analyze posting frequency and day-of-week distribution."""
    dates = []
    for r in results:
        d = r.get("upload_date")
        if d:
            try:
                dates.append(datetime.strptime(d, "%Y-%m-%d"))
            except ValueError:
                pass

    if len(dates) < 2:
        return None

    dates.sort()

    day_names = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
    day_counts = {d: 0 for d in day_names}
    for d in dates:
        day_counts[day_names[d.weekday()]] += 1

    gaps = []
    for i in range(1, len(dates)):
        gaps.append((dates[i] - dates[i - 1]).days)

    monthly = Counter()
    for d in dates:
        monthly[d.strftime("%Y-%m")] += 1

    months_sorted = sorted(monthly.keys())
    monthly_data = [{"month": m, "count": monthly[m]} for m in months_sorted]

    span_days = (dates[-1] - dates[0]).days or 1
    videos_per_week = len(dates) / (span_days / 7.0)
    videos_per_month = len(dates) / (span_days / 30.0)

    return {
        "total_videos_with_dates": len(dates),
        "date_range": {"start": dates[0].strftime("%Y-%m-%d"), "end": dates[-1].strftime("%Y-%m-%d")},
        "span_days": span_days,
        "avg_days_between_posts": round(sum(gaps) / len(gaps), 1),
        "median_days_between_posts": round(sorted(gaps)[len(gaps) // 2], 1),
        "min_gap_days": min(gaps),
        "max_gap_days": max(gaps),
        "videos_per_week": round(videos_per_week, 2),
        "videos_per_month": round(videos_per_month, 1),
        "day_of_week": day_counts,
        "monthly_activity": monthly_data,
    }


def aggregate(results):
    """Compute aggregate stats across all analyzed videos."""
    valid = [r for r in results if r["analysis"]["wpm"] is not None]
    if not valid:
        return {}

    wpms = [r["analysis"]["wpm"] for r in valid]
    durations = [r["analysis"]["duration_min"] for r in valid if r["analysis"]["duration_min"]]
    word_counts = [r["analysis"]["word_count"] for r in valid]
    prof_rates = [r["analysis"]["profanity_per_min"] for r in valid if r["analysis"]["profanity_per_min"] is not None]

    total_humor = Counter()
    for r in valid:
        for k, v in r["analysis"]["humor_counts"].items():
            total_humor[k] += v

    all_connectors = Counter()
    for r in valid:
        for k, v in r["analysis"]["connectors_per_1k"].items():
            all_connectors[k] += v
    avg_connectors = {k: round(v / len(valid), 1) for k, v in all_connectors.items()}
    avg_connectors = dict(sorted(avg_connectors.items(), key=lambda x: -x[1]))

    title_analyses = [r["title_analysis"] for r in results if "title_analysis" in r]
    avg_caps = sum(t["caps_words"] for t in title_analyses) / max(len(title_analyses), 1)
    pct_exclamation = sum(1 for t in title_analyses if t["has_exclamation"]) / max(len(title_analyses), 1) * 100
    pct_parenthetical = sum(1 for t in title_analyses if t["has_parenthetical"]) / max(len(title_analyses), 1) * 100

    posting_schedule = compute_posting_schedule(results)

    return {
        "video_count": len(results),
        "analyzed_count": len(valid),
        "total_words": sum(word_counts),
        "total_duration_min": round(sum(durations), 1) if durations else None,
        "avg_wpm": round(sum(wpms) / len(wpms), 1),
        "median_wpm": round(sorted(wpms)[len(wpms) // 2], 1),
        "min_wpm": round(min(wpms), 1),
        "max_wpm": round(max(wpms), 1),
        "avg_duration_min": round(sum(durations) / len(durations), 1) if durations else None,
        "median_duration_min": round(sorted(durations)[len(durations) // 2], 1) if durations else None,
        "avg_words_per_video": round(sum(word_counts) / len(word_counts)),
        "avg_profanity_per_min": round(sum(prof_rates) / len(prof_rates), 2) if prof_rates else None,
        "total_profanity": sum(r["analysis"]["profanity_count"] for r in valid),
        "humor_totals": dict(total_humor),
        "avg_connectors_per_1k": avg_connectors,
        "title_formula": {
            "avg_caps_words": round(avg_caps, 1),
            "pct_exclamation": round(pct_exclamation),
            "pct_parenthetical": round(pct_parenthetical),
        },
        "posting_schedule": posting_schedule,
    }


def main():
    parser = argparse.ArgumentParser(description="YouTube Channel Deep Analytics")
    parser.add_argument("channel", help="Channel URL or @handle")
    parser.add_argument("--limit", type=int, default=10, help="Max videos to analyze (default 10)")
    parser.add_argument("--skip-download", action="store_true", help="Use existing transcript files only")
    parser.add_argument("--work-dir", type=str, default=None, help="Working directory for transcript files")
    parser.add_argument("--sleep", type=float, default=0.5, help="Sleep between downloads (default 0.5s)")
    parser.add_argument("--max-age-days", type=int, default=None, help="Only include videos from the last N days")
    args = parser.parse_args()

    channel_url = args.channel
    if channel_url.startswith("@"):
        channel_url = f"https://www.youtube.com/{channel_url}"
    elif not channel_url.startswith("http"):
        channel_url = f"https://www.youtube.com/@{channel_url}"

    work_dir = Path(args.work_dir) if args.work_dir else Path.cwd() / "yt-analytics-work"
    work_dir.mkdir(parents=True, exist_ok=True)

    print(f"Fetching video list from {channel_url}...", file=sys.stderr)
    videos, channel_name = get_channel_videos(channel_url, args.limit, args.max_age_days)
    print(f"Found {len(videos)} videos from '{channel_name}'", file=sys.stderr)

    results = []
    failed = []

    for i, video in enumerate(videos):
        vid_id = video["id"]
        title = video["title"]
        print(f"[{i+1}/{len(videos)}] {title} ({vid_id})...", file=sys.stderr)

        text = None
        duration = video.get("duration")

        if not args.skip_download:
            text, api_dur = try_transcript_api(vid_id)
            if text:
                if api_dur and api_dur > 0:
                    duration = api_dur
                print(f"  -> transcript API OK ({len(text.split())} words)", file=sys.stderr)

        if not text:
            sub_path = download_transcript(vid_id, work_dir)
            if sub_path and sub_path.exists():
                if sub_path.suffix == ".srv1":
                    text, parsed_dur = parse_srv1(sub_path)
                    if parsed_dur:
                        duration = parsed_dur
                else:
                    text = parse_vtt(sub_path)
                if text:
                    print(f"  -> subtitle file OK ({len(text.split())} words)", file=sys.stderr)

        if not text or len(text.split()) < 20:
            print(f"  -> SKIP (no transcript)", file=sys.stderr)
            failed.append({"id": vid_id, "title": title, "reason": "no transcript"})
            continue

        if not duration or duration <= 0:
            duration = len(text.split()) / 200.0 * 60

        analysis = analyze_text(text, duration)
        title_info = analyze_title(title)

        results.append({
            "id": vid_id,
            "title": title,
            "url": video["url"],
            "upload_date": video.get("upload_date"),
            "analysis": analysis,
            "title_analysis": title_info,
        })

        if not args.skip_download and i < len(videos) - 1:
            time.sleep(args.sleep)

    agg = aggregate(results)

    output = {
        "channel": channel_name,
        "channel_url": channel_url,
        "aggregate": agg,
        "videos": sorted(results, key=lambda r: -(r["analysis"]["wpm"] or 0)),
        "failed": failed,
    }

    print(json.dumps(output, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
