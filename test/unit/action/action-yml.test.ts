import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readInputs } from '../../../scripts/action/lib.mjs';
import { asList, asMap, parseYaml, type Yaml } from './miniYaml';

const ROOT = join(__dirname, '..', '..', '..');
/** A repository file with LF line endings (checkouts with core.autocrlf have CRLF). */
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');

const INPUT_DEFAULTS: Record<string, string> = {
  path: '.',
  lint: 'true',
  'fail-on': 'error',
  sarif: 'dbnext.sarif',
  'pr-comment': 'true',
  dbmap: '',
  html: '',
  token: '${{ github.token }}',
  'node-version': '22',
};
const OUTPUTS = ['findings', 'errors', 'warnings', 'schema-changed', 'sarif-file'];
const BRANDING_COLORS = ['white', 'black', 'yellow', 'blue', 'green', 'orange', 'red', 'purple', 'gray-dark'];

describe('mini YAML reader', () => {
  it('reads mappings, sequences, quoting and block scalars', () => {
    expect(parseYaml("a: 1\nb:\n  - x\n  - k: 'it''s' # comment\n    j: \"q\"\nc: [d, e]\nd: |\n  line 1\n  # not a comment\ne: >-\n  one\n  two\nf:\n- g\n")).toEqual({
      a: '1',
      b: ['x', { k: "it's", j: 'q' }],
      c: ['d', 'e'],
      d: 'line 1\n# not a comment\n',
      e: 'one two',
      f: ['g'],
    });
  });

  it('rejects what GitHub would reject', () => {
    for (const bad of ['a: 1\na: 2', 'a:\n\tb: 1', 'a: b: c', "a: 'open", 'a:\n  b: 1\n c: 2', 'a: @x', '- a\nb: 1', 'a: *ref']) {
      expect(() => parseYaml(bad), bad).toThrow(/YAML line/);
    }
  });
});

describe('action.yml', () => {
  const action = asMap(parseYaml(read('action.yml')), 'action.yml');
  const inputs = asMap(action.inputs, 'inputs');
  const outputs = asMap(action.outputs, 'outputs');
  const runs = asMap(action.runs, 'runs');
  const steps = asList(runs.steps, 'runs.steps').map((s, i) => asMap(s, `step ${i}`));
  const text = read('action.yml');

  it('is a branded composite action', () => {
    expect(Object.keys(action)).toEqual(['name', 'description', 'author', 'branding', 'inputs', 'outputs', 'runs']);
    expect(typeof action.name).toBe('string');
    expect(String(action.description).length).toBeLessThanOrEqual(125); // Marketplace limit
    const branding = asMap(action.branding, 'branding');
    expect(BRANDING_COLORS).toContain(branding.color);
    expect(branding.icon).toBe('database');
    expect(runs.using).toBe('composite');
  });

  it('declares the documented inputs with their defaults', () => {
    expect(Object.keys(inputs)).toEqual(Object.keys(INPUT_DEFAULTS));
    for (const [name, value] of Object.entries(inputs)) {
      const input = asMap(value, name);
      expect(typeof input.description, name).toBe('string');
      expect(input.required, name).toBe('false');
      expect(input.default ?? '', name).toBe(INPUT_DEFAULTS[name]);
    }
  });

  it('maps every output to the run step', () => {
    expect(Object.keys(outputs)).toEqual(OUTPUTS);
    const run = steps.find((s) => s.id === 'dbnext');
    expect(run).toBeDefined();
    for (const name of OUTPUTS) {
      const output = asMap(outputs[name], name);
      expect(typeof output.description).toBe('string');
      expect(output.value).toBe(`\${{ steps.dbnext.outputs.${name} }}`);
    }
  });

  it('has well-formed steps that only reference known inputs and earlier steps', () => {
    const seen = new Set<string>();
    for (const step of steps) {
      expect(typeof step.name).toBe('string');
      expect('run' in step !== 'uses' in step, String(step.name)).toBe(true);
      if ('run' in step) expect(step.shell, String(step.name)).toBe('bash');
      if ('uses' in step) expect(String(step.uses)).toMatch(/^actions\/(setup-node|cache)@v\d+$/);
      const source = JSON.stringify(step);
      for (const m of source.matchAll(/steps\.([\w-]+)\.outputs/g)) expect(seen.has(m[1]), `${String(step.name)} uses steps.${m[1]}`).toBe(true);
      if (typeof step.id === 'string') seen.add(step.id);
    }
    for (const m of text.matchAll(/inputs\.([\w-]+)/g)) expect(Object.keys(INPUT_DEFAULTS)).toContain(m[1]);
    for (const name of Object.keys(INPUT_DEFAULTS)) expect(text, name).toContain(`inputs.${name}`);
    // Inputs reach scripts through env, never spliced into the shell code.
    for (const step of steps) if (typeof step.run === 'string') expect(step.run).not.toContain('${{');
  });

  it('builds from files that exist in the repository', () => {
    expect(text).toContain('$GITHUB_ACTION_PATH/scripts/action/run.mjs');
    expect(existsSync(join(ROOT, 'scripts', 'action', 'run.mjs'))).toBe(true);
    expect(existsSync(join(ROOT, 'package-lock.json'))).toBe(true);
    expect(steps.find((s) => s.name === 'Build the DBNext CLI')?.run).toBe('node esbuild.mjs --production');
    expect(read('esbuild.mjs')).toContain("outfile: 'dist/cli.js'");
    const cache = asMap(steps.find((s) => s.id === 'cache')?.with, 'cache.with');
    expect(cache.path).toBe('${{ github.action_path }}/node_modules');
    expect(steps.find((s) => s.name === 'Install DBNext build dependencies')?.if).toBe("steps.cache.outputs.cache-hit != 'true'");
  });

  it('computes the cache key from the lockfile', () => {
    const run = String(steps.find((s) => s.id === 'cache-key')?.run);
    const script = /^node -e '([^']+)' "\$GITHUB_ACTION_PATH\/package-lock\.json" >> "\$GITHUB_OUTPUT"$/.exec(run);
    expect(script, run).not.toBeNull();
    const r = spawnSync(process.execPath, ['-e', script![1], join(ROOT, 'package-lock.json')], { encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.stdout.trim()).toMatch(/^key=dbnext-action-\w+-\w+-node\d+-[0-9a-f]{32}$/);
  });

  it('hands the script its inputs as DBNEXT_* variables, and the token only with pr-comment', () => {
    const env = asMap(steps.find((s) => s.id === 'dbnext')?.env, 'env') as Record<string, Yaml>;
    expect(env.DBNEXT_TOKEN).toBe("${{ inputs.pr-comment == 'true' && inputs.token || '' }}");
    // What GitHub passes with the defaults, as the script reads it.
    const resolved: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
      const m = /^\$\{\{ inputs\.([\w-]+) \}\}$/.exec(String(value));
      if (m) resolved[key] = INPUT_DEFAULTS[m[1]];
    }
    expect(Object.keys(resolved).sort()).toEqual(['DBNEXT_DBMAP', 'DBNEXT_FAIL_ON', 'DBNEXT_HTML', 'DBNEXT_LINT', 'DBNEXT_PATH', 'DBNEXT_PR_COMMENT', 'DBNEXT_SARIF']);
    expect(readInputs({ ...resolved, DBNEXT_TOKEN: 'ghs_x' })).toEqual({
      path: '.',
      lint: true,
      failOn: 'error',
      sarif: 'dbnext.sarif',
      prComment: true,
      dbmap: '',
      html: '',
      token: 'ghs_x',
    });
    for (const key of Object.keys(env)) expect(read('scripts/action/lib.mjs')).toContain(key);
  });

  it('is left out of the extension package', () => {
    const ignore = read('.vscodeignore').split(/\r?\n/);
    expect(ignore[0]).toBe('**');
    for (const line of ignore.filter((l) => l.startsWith('!'))) expect(line).not.toMatch(/action|scripts|docs/);
  });
});

describe('docs/github-action.md', () => {
  const doc = read('docs/github-action.md');
  const blocks = [...doc.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]);
  const declared = Object.keys(INPUT_DEFAULTS);

  it('has example workflows that parse and use only declared inputs', () => {
    expect(blocks.length).toBeGreaterThanOrEqual(5);
    let uses = 0;
    const walk = (node: Yaml): void => {
      if (Array.isArray(node)) node.forEach(walk);
      else if (node && typeof node === 'object') {
        if (node.uses === 'suvijya/dbnext@v0.3.0') {
          uses++;
          for (const key of Object.keys(asMap(node.with ?? {}, 'with'))) expect(declared).toContain(key);
        } else if (typeof node.uses === 'string') {
          expect(node.uses).toMatch(/^(actions|github)\/[\w/-]+@v\d+$/);
        }
        Object.values(node).forEach(walk);
      }
    };
    for (const block of blocks) walk(parseYaml(block));
    expect(uses).toBe(blocks.length);
  });

  it('shows SARIF upload, PR comments and GitHub Pages', () => {
    expect(doc).toContain('github/codeql-action/upload-sarif@v3');
    expect(doc).toContain('pull-requests: write');
    expect(doc).toContain('actions/deploy-pages@v4');
    expect(doc).toContain('<!-- dbnext-schema-diff -->');
    for (const name of [...declared, ...OUTPUTS]) expect(doc, name).toContain(`| \`${name}\` |`);
  });
});
