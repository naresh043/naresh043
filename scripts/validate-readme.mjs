import fs from "node:fs";
import path from "node:path";

const errors = [];
const readmePath = path.resolve("README.md");

if (!fs.existsSync(readmePath)) {
  console.error("README.md not found.");
  process.exit(1);
}

const readme = fs.readFileSync(readmePath, "utf8");

function isExternalOrSpecial(ref) {
  return /^(https?:|mailto:|tel:|#|data:)/i.test(ref);
}

function normalizeLocalPath(ref) {
  return decodeURIComponent(ref.split("#")[0].split("?")[0]).trim();
}

function checkLocalRef(ref, kind) {
  if (!ref || isExternalOrSpecial(ref)) return;
  const local = normalizeLocalPath(ref);
  if (!local) return;
  const fullPath = path.resolve(local);
  if (!fs.existsSync(fullPath)) {
    errors.push(`Missing local ${kind} target: "${ref}" (resolved to ${local})`);
  }
}

// 1. Check HTML src / srcset / href attributes
for (const match of readme.matchAll(/\b(?:src|href)\s*=\s*["']([^"']+)["']/gi)) {
  checkLocalRef(match[1], "attribute");
}
for (const match of readme.matchAll(/\bsrcset\s*=\s*["']([^"']+)["']/gi)) {
  for (const part of match[1].split(",")) {
    const candidate = part.trim().split(/\s+/)[0];
    checkLocalRef(candidate, "srcset");
  }
}

// 2. Check Markdown links & images
for (const match of readme.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
  checkLocalRef(match[1], "markdown link/image");
}

// 3. Ensure every <img> tag has a non-empty alt attribute
for (const match of readme.matchAll(/<img\b[^>]*>/gi)) {
  const tag = match[0];
  const altMatch = tag.match(/\balt\s*=\s*["']([^"']*)["']/i);
  if (!altMatch || !altMatch[1].trim()) {
    errors.push(`<img> missing non-empty alt text: ${tag.slice(0, 120)}`);
  }
}

// 4. Check REPOS markers
const startIdx = readme.indexOf("<!-- REPOS:START -->");
const endIdx = readme.indexOf("<!-- REPOS:END -->");
if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
  errors.push("README.md must contain balanced <!-- REPOS:START --> and <!-- REPOS:END --> markers.");
}

// 5. Guard against known stale/wrong repo references
if (/naresh043\/Naresh_Portfolio\/output\//i.test(readme)) {
  errors.push("Found wrong snake repo URL pointing to Naresh_Portfolio/output instead of naresh043/output.");
}
if (/nareshsanjeeevportfolio\.netlify\.app/i.test(readme)) {
  errors.push("Found old portfolio URL (nareshsanjeeevportfolio.netlify.app); expected nareshsanjeev.netlify.app.");
}

// 6. Basic hygiene check for workflow YAML files & dependabot
const yamlFiles = [
  ".github/dependabot.yml",
  ...fs
    .readdirSync(".github/workflows")
    .filter((f) => /\.ya?ml$/i.test(f))
    .map((f) => path.join(".github/workflows", f)),
];

for (const file of yamlFiles) {
  if (!fs.existsSync(file)) {
    errors.push(`Expected config file missing: ${file}`);
    continue;
  }
  const content = fs.readFileSync(file, "utf8");
  const lines = content.split(/\r?\n/);
  lines.forEach((line, idx) => {
    if (line.includes("\t")) {
      errors.push(`Tab character found in ${file}:${idx + 1} (YAML forbids tab indentation).`);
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

console.log(`Validation passed! Checked README.md and ${yamlFiles.length} YAML config files.`);
