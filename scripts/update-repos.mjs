import fs from "node:fs";
import path from "node:path";

const START_MARKER = "<!-- REPOS:START -->";
const END_MARKER = "<!-- REPOS:END -->";
const README_PATH = path.resolve("README.md");

const owner = process.env.GITHUB_OWNER || process.env.GITHUB_REPOSITORY_OWNER || "naresh043";
const token = process.env.GITHUB_TOKEN || "";
const maxRepos = Number.parseInt(process.env.MAX_REPOS || "8", 10);
const dryRun = process.argv.includes("--dry-run");

function escapeCell(value) {
  return String(value ?? "")
    .replace(/\r?\n/g, " ")
    .replace(/\|/g, "\\|")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .trim();
}

function formatDate(iso) {
  if (!iso) return "—";
  return String(iso).slice(0, 10);
}

function safeUrl(raw) {
  if (!raw) return "";
  const trimmed = String(raw).trim();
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

  const res = await fetch(url, { headers });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub API error (${res.status}): ${body.slice(0, 300)}`);
  }

  const repos = await res.json();
  if (!Array.isArray(repos)) {
    throw new Error("Unexpected GitHub API response: expected an array.");
  }

  return repos
    .filter((r) => !r.fork && !r.archived && !r.private)
    .filter((r) => String(r.name).toLowerCase() !== owner.toLowerCase())
    .sort((a, b) => new Date(b.pushed_at || 0) - new Date(a.pushed_at || 0))
    .slice(0, maxRepos);
}

function buildTable(repos) {
  if (repos.length === 0) {
    return "_No public repositories found right now — check back soon!_";
  }

  const lines = [
    "| Repository | Description | Language | Stars | Live | Updated |",
    "| :--- | :--- | :---: | :---: | :---: | :---: |",
  ];

  for (const repo of repos) {
    const name = escapeCell(repo.name);
    const repoUrl = safeUrl(repo.html_url);
    const description = escapeCell(repo.description || "—");
    const language = escapeCell(repo.language || "—");
    const stars = Number.isFinite(repo.stargazers_count) ? repo.stargazers_count : 0;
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
  const startIdx = content.indexOf(START_MARKER);
  const endIdx = content.indexOf(END_MARKER);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    throw new Error(`Could not find valid ${START_MARKER} ... ${END_MARKER} markers in README.md`);
  }

  const before = content.slice(0, startIdx + START_MARKER.length);
  const after = content.slice(endIdx);
  return `${before}\n${replacement}\n${after}`;
}

async function main() {
  const readme = fs.readFileSync(README_PATH, "utf8");
  const startIdx = readme.indexOf(START_MARKER);
  const endIdx = readme.indexOf(END_MARKER);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    throw new Error(`Missing or misordered ${START_MARKER} / ${END_MARKER} markers in README.md`);
  }

  if (dryRun) {
    console.log("Dry run passed: README markers found and script syntax is valid.");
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
