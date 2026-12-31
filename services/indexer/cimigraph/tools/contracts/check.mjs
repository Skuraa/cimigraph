// Run from the monorepo checkout after the worker build, with root dev dependencies.
import { createRequire } from 'node:module';
const ts = createRequire(new URL('../../../../../package.json', import.meta.url))('typescript');
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { SCOPE_RESOLVERS } from '../../dist/core/ingestion/scope-resolution/pipeline/registry.js';
const here = fileURLToPath(new URL('.', import.meta.url));
const source = join(here, '../../src');
const contract = join(source, 'core/ingestion/scope-resolution/contract');
const providers = [...SCOPE_RESOLVERS.keys()].sort();
const parse = (f) => ts.createSourceFile(f, readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, true);
const inventory = {};
const declared = new Set();
for (const file of readdirSync(contract).sort()) {
  if (!file.endsWith('-hooks.ts') && file !== 'scope-resolver.ts') continue;
  for (const n of parse(join(contract, file)).statements) {
    if (!ts.isInterfaceDeclaration(n)) continue;
    const group = n.name.text;
    if (group === 'ScopeResolver') {
      assert.equal(n.members.length, 0, 'Add a focused hook protocol');
      for (const clause of n.heritageClauses)
        for (const t of clause.types) declared.add(t.expression.getText());
      continue;
    }
    inventory[group] = {};
    for (const member of n.members) {
      assert.equal(!!member.questionToken, group !== 'BaseResolver');
      const name = member.name.getText();
      const users = providers.filter((lang) => SCOPE_RESOLVERS.get(lang)[name] !== undefined);
      assert.ok(users.length, name + ' has no provider');
      if (group === 'BaseResolver') assert.deepEqual(users, providers);
      const fn = ts.isMethodSignature(member) || ts.isFunctionTypeNode(member.type);
      for (const lang of users) {
        const value = SCOPE_RESOLVERS.get(lang)[name];
        if (fn) assert.equal(typeof value, 'function', lang + ' ' + name);
      }
      inventory[group][name] = users;
    }
  }
}
assert.deepEqual(new Set(Object.keys(inventory)), declared);
const baseline = join(here, 'capabilities.json');
if (process.argv.includes('--write'))
  writeFileSync(baseline, JSON.stringify(inventory, null, 2) + '\n');
assert.deepEqual(
  inventory,
  JSON.parse(readFileSync(baseline, 'utf8')),
  'Review changes to resolver capabilities, then refresh with --write',
);
const { audit } = JSON.parse(readFileSync(join(here, 'semantic-debt.json'), 'utf8'));
const counts = Object.fromEntries(Object.keys(audit).map((k) => [k, 0]));
function visit(n) {
  if (ts.isCallExpression(n)) {
    const callee = n.expression;
    const name = ts.isIdentifier(callee)
      ? callee.text
      : ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : null;
    if (Object.hasOwn(counts, name)) counts[name]++;
  }
  if (
    ts.isPropertyAccessExpression(n) &&
    n.name.text === 'scopes' &&
    /(^|\.)\w*model$/i.test(n.expression.getText())
  )
    counts['model.scopes']++;
  ts.forEachChild(n, visit);
}
for (const file of readdirSync(source, { recursive: true })) {
  if (!file.endsWith('.ts')) continue;
  const f = join(source, file);
  if (/reconcileOwnership|resolveTypeRef|attachScopeIndexes|\.scopes/.test(readFileSync(f, 'utf8')))
    visit(parse(f));
}
for (const [name, { max, exit }] of Object.entries(audit)) {
  assert.ok(exit && counts[name] <= max, name + ' call sites exceeded budget ' + max);
}
console.log({ providers: providers.length, protocols: declared.size - 1, counts });
