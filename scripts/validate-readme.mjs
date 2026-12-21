import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const README_PATH = path.join(REPO_ROOT, "README.md");

const START_MARKER = "<!-- REPOS:START -->";
const END_MARKER = "<!-- REPOS:END -->";

const REQUIRED_CONFIGS = [
  ".github/dependabot.yml",
  ".github/workflows/profile-3d.yml",
  ".github/workflows/snake.yml",
  ".github/workflows/readme-showcase.yml",
  ".github/workflows/validate.yml",
];

const MOJIBAKE_RE = /(?:\u00f0\u0178|\u00e2\u20ac|\u00c3[\u0080-\u00bf]|\u00ef\u00b8)/;
const CONFLICT_RE = /^(<{7}|={7}|>{7})(\s|$)/m;
const SECRET_RE =
  /(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})/;

const errors = [];
const stats = {
  bytes: 0,
  localRefsChecked: 0,
  imagesChecked: 0,
  headingsChecked: 0,
  yamlFilesChecked: 0,
  workflowRefsChecked: 0,
};

function readStrictUtf8(filePath, label) {
  const buf = fs.readFileSync(filePath);
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    errors.push(`${label}: unexpected UTF-8 BOM.`);
  }
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
    errors.push(`${label}: unexpected UTF-16 BOM.`);
    return "";
  }
  if (buf.includes(0)) {
    errors.push(`${label}: contains NUL byte(s).`);
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    errors.push(`${label}: invalid UTF-8 byte sequence.`);
    return "";
  }
  if (text.includes("\uFFFD")) {
    errors.push(`${label}: contains Unicode replacement character (U+FFFD).`);
  }
  if (MOJIBAKE_RE.test(text)) {
    errors.push(`${label}: appears to contain mojibake characters.`);
  }
  if (CONFLICT_RE.test(text)) {
    errors.push(`${label}: contains Git conflict markers.`);
  }
  if (SECRET_RE.test(text)) {
    errors.push(`${label}: matched a potential hardcoded secret pattern.`);
  }
  return text;
}

function stripCodeBlocksAndInlineCode(markdown) {
  return markdown
    .replace(/```[\s\S]*?```/g, "")
    .replace(/~~~[\s\S]*?~~~/g, "")
    .replace(/`[^`\r\n]*`/g, "");
}

function isExternalOrSpecial(ref) {
  return /^(https?:|mailto:|tel:|#|data:)/i.test(ref);
}

function checkLocalRef(rawRef, kind) {
  const ref = rawRef.trim();
  if (!ref || isExternalOrSpecial(ref)) return;
  stats.localRefsChecked += 1;

  const withoutQueryOrHash = ref.split("#")[0].split("?")[0].trim();
  if (!withoutQueryOrHash) return;

  let decoded;
  try {
    decoded = decodeURIComponent(withoutQueryOrHash);
  } catch {
    errors.push(`README.md: malformed URI encoding in local ${kind} target "${ref}".`);
    return;
  }

  const resolved = path.resolve(REPO_ROOT, decoded);
  if (!resolved.startsWith(REPO_ROOT + path.sep) && resolved !== REPO_ROOT) {
    errors.push(`README.md: local ${kind} target escapes repository root: "${ref}".`);
    return;
  }
  if (!fs.existsSync(resolved)) {
    errors.push(`README.md: missing local ${kind} target "${ref}" (resolved to ${decoded}).`);
  }
}

function normalizeHeading(text) {
  return text
    .replace(/<[^>]+>/g, "")
    .replace(/[*_`~]/g, "")
    .replace(/[^\p{L}\p{N}\s/-]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function checkHtmlBalance(content) {
  for (const tag of ["div", "details", "picture", "p", "table", "summary"]) {
    const openCount = (content.match(new RegExp(`<${tag}(?:\\s[^>]*)?>`, "gi")) || []).length;
    const selfCloseCount = (content.match(new RegExp(`<${tag}(?:\\s[^>]*)?/>`, "gi")) || []).length;
    const closeCount = (content.match(new RegExp(`</${tag}\\s*>`, "gi")) || []).length;
    if (openCount - selfCloseCount !== closeCount) {
      errors.push(`README.md: unbalanced <${tag}> tags (${openCount - selfCloseCount} open vs ${closeCount} close).`);
    }
  }
}

if (!fs.existsSync(README_PATH)) {
  console.error(`README.md not found at ${README_PATH}.`);
  process.exit(1);
}

stats.bytes = fs.statSync(README_PATH).size;
const readme = readStrictUtf8(README_PATH, "README.md");
const scannable = stripCodeBlocksAndInlineCode(readme);

// 1. Validate local HTML attributes & Markdown links/images
for (const match of scannable.matchAll(/\b(?:src|href)\s*=\s*["']([^"']+)["']/gi)) {
  checkLocalRef(match[1], "HTML attribute");
}
for (const match of scannable.matchAll(/\bsrcset\s*=\s*["']([^"']+)["']/gi)) {
  for (const part of match[1].split(",")) {
    const candidate = part.trim().split(/\s+/)[0];
    if (candidate) checkLocalRef(candidate, "srcset");
  }
}
for (const match of scannable.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
  checkLocalRef(match[1], "Markdown link/image");
}

// 2. Validate every <img> tag has meaningful non-empty alt text
for (const match of scannable.matchAll(/<img\b[^>]*>/gi)) {
  stats.imagesChecked += 1;
  const tag = match[0];
  const altMatch = tag.match(/\balt\s*=\s*["']([^"']*)["']/i);
  if (!altMatch || !altMatch[1].trim()) {
    errors.push(`README.md: <img> missing non-empty alt text: ${tag.slice(0, 120)}`);
  }
}

// 3. Validate HTML container tag balance
checkHtmlBalance(scannable);

// 4. Validate automation markers appear exactly once and in order
const startCount = readme.split(START_MARKER).length - 1;
const endCount = readme.split(END_MARKER).length - 1;
if (startCount !== 1 || endCount !== 1) {
  errors.push(`README.md: expected exactly one ${START_MARKER} and one ${END_MARKER} (found ${startCount} start, ${endCount} end).`);
} else if (readme.indexOf(END_MARKER) <= readme.indexOf(START_MARKER)) {
  errors.push(`README.md: ${END_MARKER} appears before ${START_MARKER}.`);
}

// 5. Validate headings (non-empty, unique, no empty sections)
const seenHeadings = new Map();
const lines = readme.split(/\r?\n/);
let inFence = false;
const headingEntries = [];
for (let i = 0; i < lines.length; i += 1) {
  const line = lines[i];
  if (/^(```|~~~)/.test(line.trim())) {
    inFence = !inFence;
    continue;
  }
  if (inFence) continue;
  const hMatch = line.match(/^(#{1,6})\s*(.*)$/);
  if (!hMatch) continue;
  stats.headingsChecked += 1;
  const level = hMatch[1].length;
  const rawText = hMatch[2].trim();
  if (!rawText) {
    errors.push(`README.md:${i + 1}: empty heading.`);
    continue;
  }
  const key = normalizeHeading(rawText);
  if (seenHeadings.has(key)) {
    errors.push(`README.md:${i + 1}: duplicate heading "${rawText}" (already seen at line ${seenHeadings.get(key)}).`);
  } else {
    seenHeadings.set(key, i + 1);
  }
  headingEntries.push({ lineIdx: i, level, rawText });
}

for (let i = 0; i < headingEntries.length; i += 1) {
  const current = headingEntries[i];
  if (current.level < 3) continue;
  const nextLineIdx = i + 1 < headingEntries.length ? headingEntries[i + 1].lineIdx : lines.length;
  const body = lines
    .slice(current.lineIdx + 1, nextLineIdx)
    .map((l) => l.trim())
    .filter((l) => l && l !== "---");
  if (body.length === 0) {
    errors.push(`README.md:${current.lineIdx + 1}: empty subsection/project card "${current.rawText}".`);
  }
}

// 6. Validate workflow paths mentioned in README exist
for (const match of readme.matchAll(/\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml/g)) {
  stats.workflowRefsChecked += 1;
  const rel = match[0];
  if (!fs.existsSync(path.join(REPO_ROOT, rel))) {
    errors.push(`README.md: referenced workflow file does not exist: ${rel}`);
  }
}

// 7. Regression guards for known stale URLs
if (/naresh043\/Naresh_Portfolio\/output\//i.test(readme)) {
  errors.push("README.md: wrong snake URL pointing to Naresh_Portfolio/output instead of naresh043/output.");
}
if (/nareshsanjeeevportfolio\.netlify\.app/i.test(readme)) {
  errors.push("README.md: stale portfolio URL (nareshsanjeeevportfolio.netlify.app); expected nareshsanjeev.netlify.app.");
}

// 8. Validate required hygiene files & YAML indentation/encoding
for (const rel of ["LICENSE", ".gitignore", "scripts/update-repos.mjs", "scripts/validate-readme.mjs"]) {
  const full = path.join(REPO_ROOT, rel);
  if (!fs.existsSync(full)) {
    errors.push(`Missing required repository file: ${rel}`);
  } else {
    readStrictUtf8(full, rel);
  }
}

const workflowsDir = path.join(REPO_ROOT, ".github", "workflows");
const discoveredWorkflows = fs.existsSync(workflowsDir)
  ? fs
      .readdirSync(workflowsDir)
      .filter((f) => /\.ya?ml$/i.test(f))
      .map((f) => `.github/workflows/${f}`)
  : [];

const yamlFiles = [...new Set([...REQUIRED_CONFIGS, ...discoveredWorkflows])];
for (const rel of yamlFiles) {
  const full = path.join(REPO_ROOT, rel);
  if (!fs.existsSync(full)) {
    errors.push(`Missing required config file: ${rel}`);
    continue;
  }
  stats.yamlFilesChecked += 1;
  const content = readStrictUtf8(full, rel);
  content.split(/\r?\n/).forEach((line, idx) => {
    if (line.includes("\t")) {
      errors.push(`${rel}:${idx + 1}: tab character found (YAML forbids tab indentation).`);
    }
  });
}

if (errors.length > 0) {
  console.error("Validation failed:");
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `Validation passed! bytes=${stats.bytes}, localRefs=${stats.localRefsChecked}, images=${stats.imagesChecked}, headings=${stats.headingsChecked}, workflowRefs=${stats.workflowRefsChecked}, yamlFiles=${stats.yamlFilesChecked}`,
);
