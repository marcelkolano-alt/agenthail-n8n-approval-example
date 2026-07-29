import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { repositoryRoot, validateWorkflows } from './validate-workflows.mjs';

assert.equal(basename(repositoryRoot), 'agenthail-n8n-approval-example');
const gitRootResult = spawnSync('git', ['rev-parse', '--show-toplevel'], {
  cwd: repositoryRoot,
  encoding: 'utf8',
});
assert.equal(gitRootResult.status, 0, gitRootResult.stderr);
assert.equal(
  resolve(gitRootResult.stdout.trim()).toLowerCase(),
  resolve(repositoryRoot).toLowerCase(),
  'Repository validation must run at the standalone example Git root.',
);

validateWorkflows();

const files = walk(repositoryRoot);
for (const file of files.filter((candidate) => extname(candidate) === '.mjs')) {
  const result = spawnSync(process.execPath, ['--check', file], {
    cwd: repositoryRoot,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `${file}\n${result.stderr}`);
}

const runtimeFiles = files.filter(
  (file) =>
    file.includes(`${join('examples', 'multi-agent-outbound')}`) &&
    ['.mjs', '.json'].includes(extname(file)),
);
for (const file of runtimeFiles) {
  const content = readFileSync(file, 'utf8');
  assert.doesNotMatch(content, /https:\/\/agenthail\.com/i, `${file}: production URL`);
  assert.doesNotMatch(content, /\bah_live_[A-Za-z0-9_-]+/, `${file}: live key`);
}

const providerSource = readFileSync(
  join(
    repositoryRoot,
    'examples',
    'multi-agent-outbound',
    'mock',
    'provider-api.mjs',
  ),
  'utf8',
);
assert.doesNotMatch(
  providerSource,
  /node:https?|node:net|node:tls|undici|axios|got|nodemailer|sendgrid|mailgun|smtp|fetch\s*\(/i,
  'The provider core must contain no outbound transport client.',
);

console.log(`Repository validation passed for ${files.length} files.`);

function walk(directory) {
  const result = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (
      entry.name === '.git' ||
      entry.name === 'node_modules' ||
      entry.name === '.local-state' ||
      entry.name === '.n8n-validation'
    ) {
      continue;
    }
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) result.push(...walk(fullPath));
    else result.push(fullPath);
  }
  return result;
}
