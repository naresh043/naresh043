import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const README_PATH = path.join(REPO_ROOT, "README.md");

const START_MARKER = "<!-- REPOS:START -->";
const END_MARKER = "<!-- REPOS:END -->";
const GITHUB_USERNAME_RE = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}/;

const owner = (process.env.GITHUB_OWNER || process.env.GITHUB_REPOSITORY_OWNER || "naresh043").trim();
const token = process.env.GITHUB_TOKEN || "";
const rawMaxRepos = (process.env.MAX_REPOS || "8").trim();
const maxRepos = /^\d+$/.test(rawMaxRepos) ? Number.parseInt(rawMaxRepos, 10) : Number.NaN;
const dryRun = process.argv.includes("--dry-run");

function validateConfig() {
  if (!GITHUB_USERNAME_RE.test(owner)) {
    throw new Error(`Invalid GITHUB_OWNER "${owner}": expected a valid GitHub username.`);
  }
  if (!Number.isInteger(maxRepos) || maxRepos < 1 || maxRepos > 100) {
    throw new Error(`Invalid MAX_REPOS "${rawMaxRepos}": expected an integer between 1 and 100.`);
  }
}

function findMarkers(content) {
  const startMatches = content.split(START_MARKER).length - 1;
  const endMatches = content.split(END_MARKER).length - 1;
  if (startMatches !== 1 || endMatches !== 1) {
    throw new Error(
      `Expected exactly one ${START_MARKER} and one ${END_MARKER} marker in README.md (found ${startMatches} start, ${endMatches} end).`,
    );
  }
  const startIdx = content.indexOf(START_MARKER);
  const endIdx = content.indexOf(END_MARKER);
  if (endIdx <= startIdx) {
    throw new Error(`Marker ordering invalid: ${END_MARKER} appears before ${START_MARKER}.`);
  }
  return { startIdx, endIdx };
}

function escapeCell(value) {
  return String(value ?? "")
    .replace(/\r?\n/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\|/g, "\\|")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .trim();
}

function formatDate(iso) {
  if (typeof iso !== "string" || !ISO_DATE_RE.test(iso)) return "—";
  return iso.slice(0, 10);
}

function safeUrl(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || /[\s<>"'`\\]/.test(trimmed)) return "";
  if (/^(javascript|data|vbscript|file):/i.test(trimmed)) return "";
  const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.href;
    }
  } catch {
    return "";
  }
  return "";
}

async function fetchPublicRepos() {
  const url = `https://api.github.com/users/${encodeURIComponent(owner)}/repos?per_page=100&sort=pushed&direction=desc`;
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": `${owner}-profile-readme-updater`,
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let res;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  } catch (err) {
    throw new Error(`Network error fetching GitHub repositories for ${owner}: ${err.message}`);
  }

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub API error (${res.status}) for ${owner}: ${body.slice(0, 300)}`);
  }

  const repos = await res.json();
  if (!Array.isArray(repos)) {
    throw new Error("Unexpected GitHub API response: expected an array.");
  }

  const seen = new Set();
  const filtered = [];
  for (const repo of repos) {
    if (!repo || typeof repo !== "object") continue;
    if (repo.fork || repo.archived || repo.private) continue;
    const repoName = typeof repo.name === "string" ? repo.name.trim() : "";
    if (!repoName || repoName.toLowerCase() === owner.toLowerCase()) continue;
    const repoUrl = safeUrl(repo.html_url);
    if (!repoUrl) continue;
    const dedupeKey = (typeof repo.full_name === "string" ? repo.full_name : repoName).toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    filtered.push({ ...repo, name: repoName, html_url: repoUrl });
  }

  return filtered
    .sort((a, b) => Date.parse(b.pushed_at || "") - Date.parse(a.pushed_at || "") || 0)
    .slice(0, maxRepos);
}

function buildTable(repos) {
  if (repos.length === 0) {
    return "_No public repositories found right now — check back soon._";
  }

  const lines = [
    "| Repository | Description | Language | Stars | Live | Updated |",
    "| :--- | :--- | :---: | :---: | :---: | :---: |",
  ];

  for (const repo of repos) {
    const name = escapeCell(repo.name);
    const repoUrl = safeUrl(repo.html_url);
    if (!repoUrl) continue;
    const description = escapeCell(repo.description || "—") || "—";
    const language = escapeCell(repo.language || "—") || "—";
    const stars = Number.isInteger(repo.stargazers_count) && repo.stargazers_count >= 0 ? repo.stargazers_count : 0;
    const homepage = safeUrl(repo.homepage);
    const liveCell = homepage ? `[Demo](${homepage})` : "—";
    const updated = formatDate(repo.pushed_at);

    lines.push(
      `| [${name}](${repoUrl}) | ${description} | ${language} | ${stars} | ${liveCell} | ${updated} |`,
    );
  }

  return lines.join("\n");
}

function replaceBlock(content, replacement) {
  const { startIdx, endIdx } = findMarkers(content);
  const before = content.slice(0, startIdx + START_MARKER.length);
  const after = content.slice(endIdx);
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const normalizedReplacement = replacement.replace(/\r?\n/g, eol);
  return `${before}${eol}${normalizedReplacement}${eol}${after}`;
}

async function main() {
  validateConfig();

  if (!fs.existsSync(README_PATH)) {
    throw new Error(`README.md not found at ${README_PATH}`);
  }

  const readme = fs.readFileSync(README_PATH, "utf8");
  const { startIdx, endIdx } = findMarkers(readme);
  const blockBody = readme.slice(startIdx + START_MARKER.length, endIdx).trim();
  const blockLines = blockBody ? blockBody.split(/\r?\n/) : [];
  const dataRows = blockLines.filter((line) => line.startsWith("| [")).length;

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          mode: "dry-run",
          status: "ok",
          owner,
          maxRepos,
          readmePath: README_PATH,
          markerStartOffset: startIdx,
          markerEndOffset: endIdx,
          existingBlockLines: blockLines.length,
          existingRepoRows: dataRows,
        },
        null,
        2,
      ),
    );
    return;
  }

  const repos = await fetchPublicRepos();
  const table = buildTable(repos);
  const updated = replaceBlock(readme, table);

  if (updated === readme) {
    console.log("README.md repository showcase is already up to date.");
    return;
  }

  fs.writeFileSync(README_PATH, updated, "utf8");
  console.log(`Updated README.md with ${repos.length} public repositories for ${owner}.`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
