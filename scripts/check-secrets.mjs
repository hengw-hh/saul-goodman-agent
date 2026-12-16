#!/usr/bin/env node
// Cross-platform tracked-file secret scanner (zero external dependencies).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const PATTERNS = [
  { name: 'openai_sk', regex: /\bsk-[A-Za-z0-9]{20,}\b/u },
  { name: 'google_aiza', regex: /\bAIza[0-9A-Za-z_-]{35}\b/u },
  { name: 'google_studio_aq', regex: /\bAQ\.[A-Za-z0-9._-]{30,}\b/u },
  { name: 'github_pat', regex: /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}\b/u },
  { name: 'private_key', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/u },
];

const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
  encoding: 'utf8',
})
  .split('\0')
  .filter(Boolean);

const findings = [];
for (const file of files) {
  if (file.endsWith('.test.ts') || file.endsWith('.test.mjs')) continue;
  let content;
  try {
    content = readFileSync(file, 'utf8');
  } catch {
    continue;
  }
  for (const { name, regex } of PATTERNS) {
    if (regex.test(content)) findings.push(`${file}: matched ${name}`);
  }
}

if (findings.length > 0) {
  console.error('SECRET_CHECK_FAILED');
  for (const finding of findings) console.error(` - ${finding}`);
  process.exit(1);
}
console.log(`SECRET_CHECK_PASSED (${files.length} tracked files scanned)`);
