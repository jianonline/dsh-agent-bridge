#!/usr/bin/env node
/**
 * Local & CI verification script for dsh-agent-bridge.
 * Checks Python, JavaScript, JSON, Shell syntax, and ensures every
 * `type: "object"` schema in dsh-agent-bridge/lib/index.js declares
 * an explicit `additionalProperties` boolean (required by DSH 0.2.3+).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const errors = [];

function runCheck(label, cmd, args) {
  try {
    execFileSync(cmd, args, { cwd: ROOT, stdio: "pipe" });
    console.log(`OK   ${label}`);
  } catch (err) {
    const stderr = err.stderr ? String(err.stderr).trim() : String(err.message || err);
    errors.push(`FAIL ${label}:\n${stderr}`);
  }
}

// 1. Python syntax check
const pyBins = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
const pyCmd = pyBins.find((bin) => {
  try {
    execFileSync(bin, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
});

if (pyCmd) {
  runCheck("Python syntax (server.py)", pyCmd, [
    "-m",
    "py_compile",
    "chrome-cdp/agent-bridge/server.py",
  ]);
} else {
  console.log("SKIP Python syntax (python not found in PATH)");
}

// 2. JavaScript ESM syntax check
for (const jsFile of [
  "dsh-agent-bridge/lib/index.js",
  "chrome-cdp/agent-bridge/extension/background.js",
]) {
  runCheck(`JS syntax (${jsFile})`, process.execPath, ["--check", jsFile]);
}

// 3. JSON files check
for (const jsonFile of [
  "manifest.json",
  "chrome-cdp/agent-bridge/extension/manifest.json",
  "dsh-agent-bridge/package.json",
]) {
  try {
    JSON.parse(readFileSync(join(ROOT, jsonFile), "utf8"));
    console.log(`OK   JSON (${jsonFile})`);
  } catch (err) {
    errors.push(`FAIL JSON (${jsonFile}): ${err.message}`);
  }
}

// 4. Shell scripts syntax check (if bash is available)
let hasBash = false;
try {
  execFileSync("bash", ["--version"], { stdio: "ignore" });
  hasBash = true;
} catch {}

if (hasBash) {
  for (const shFile of ["start-bridge.sh", "install/install-unix.sh"]) {
    if (existsSync(join(ROOT, shFile))) {
      runCheck(`Shell syntax (${shFile})`, "bash", ["-n", shFile]);
    }
  }
} else {
  console.log("SKIP Shell syntax (bash not found in PATH)");
}

// 5. Verify every `type: "object"` schema in dsh-agent-bridge/lib/index.js
// explicitly sets `additionalProperties: true | false`.
function verifyObjectSchemas(relPath) {
  const src = readFileSync(join(ROOT, relPath), "utf8");
  const lines = src.split(/\r?\n/);
  const schemaErrors = [];

  for (let i = 0; i < lines.length; i++) {
    if (!/\btype\s*:\s*["']object["']/.test(lines[i])) continue;

    let depth = 0;
    let startLine = i;
    let startCol = -1;
    for (let r = i; r >= 0; r--) {
      const line = lines[r];
      const maxC = r === i ? line.indexOf("type") : line.length - 1;
      for (let c = maxC; c >= 0; c--) {
        const ch = line[c];
        if (ch === "}") depth++;
        else if (ch === "{") {
          if (depth === 0) {
            startLine = r;
            startCol = c;
            break;
          }
          depth--;
        }
      }
      if (startCol !== -1) break;
    }

    if (startCol === -1) {
      schemaErrors.push(`Line ${i + 1}: could not locate enclosing '{' for type: "object"`);
      continue;
    }

    depth = 0;
    let endLine = -1;
    let inStr = null;
    let escaped = false;
    for (let r = startLine; r < lines.length; r++) {
      const line = lines[r];
      const minC = r === startLine ? startCol : 0;
      for (let c = minC; c < line.length; c++) {
        const ch = line[c];
        if (inStr) {
          if (escaped) {
            escaped = false;
          } else if (ch === "\\") {
            escaped = true;
          } else if (ch === inStr) {
            inStr = null;
          }
          continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
          inStr = ch;
          continue;
        }
        if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) {
            endLine = r;
            break;
          }
        }
      }
      if (endLine !== -1) break;
    }

    if (endLine === -1) {
      schemaErrors.push(`Line ${i + 1}: could not locate closing '}' for type: "object"`);
      continue;
    }

    const block = lines.slice(startLine, endLine + 1).join("\n");
    if (!/\badditionalProperties\s*:\s*(true|false)\b/.test(block)) {
      schemaErrors.push(
        `Line ${i + 1} (object block lines ${startLine + 1}-${endLine + 1}): missing explicit additionalProperties: true|false`,
      );
    }
  }

  if (schemaErrors.length) {
    errors.push(`FAIL Schema check (${relPath}):\n  ${schemaErrors.join("\n  ")}`);
  } else {
    console.log(`OK   Schema check (${relPath})`);
  }
}

verifyObjectSchemas("dsh-agent-bridge/lib/index.js");

if (errors.length) {
  console.error("\n" + errors.join("\n\n"));
  process.exit(1);
}

console.log("\nAll checks passed.");
