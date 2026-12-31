/**
 * Lowercase forward-slash path substrings. Directory needles include a leading
 * slash so they match path components after the caller slash-prefixes relative
 * paths. `/test/` already covers Maven `src/test` and `/test/fixtures/`;
 * `/tests/` covers Laravel `tests/Feature` and `/tests/fixtures/`.
 */
const TEST_PATH_SUBSTRINGS: readonly string[] = [
  '.test.',
  '.spec.',
  '__tests__/',
  '__mocks__/',
  '/test/',
  '/tests/',
  '/testing/',
  '/spec/',
  '/test_',
  '/conftest.',
  '/uitests/',
  '.tests/',
  '.test/',
  '.integrationtests/',
  '.unittests/',
  '/testproject/',
];

/** Case-insensitive suffixes that already include a delimiter (`_test.py`, not `test.py`). */
const TEST_PATH_DELIMITED_SUFFIXES: readonly string[] = [
  '_test.py',
  '_test.go',
  '_test.dart',
  '_spec.rb',
  '_test.rb',
];

/**
 * Case-sensitive `Test`/`Tests`/`Spec` suffixes. Lowercasing first would also
 * match production names such as `Contest.swift` and `Latest.php`.
 */
const TEST_PATH_CASED_SUFFIXES: readonly string[] = [
  'Tests.swift',
  'Test.swift',
  'Tests.cs',
  'Test.cs',
  'Test.php',
  'Spec.php',
];

/** Absent / empty paths are not test paths. */
export function isTestFilePath(filePath: string | null | undefined): boolean {
  if (!filePath) return false;
  const slashed = filePath.replace(/\\/g, '/');
  const prefixed = slashed.startsWith('/') ? slashed : `/${slashed}`;
  const lower = prefixed.toLowerCase();
  if (TEST_PATH_SUBSTRINGS.some((needle) => lower.includes(needle))) return true;
  if (TEST_PATH_DELIMITED_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return true;
  // Xcode `{Product}UITests` targets. Slash-anchored `/uitests/` does not match
  // `MyAppUITests`; an unanchored `uitests/` substring also matches `fruitests`.
  if (prefixed.split('/').some((seg) => seg.endsWith('UITests'))) return true;
  const basename = prefixed.slice(prefixed.lastIndexOf('/') + 1);
  return TEST_PATH_CASED_SUFFIXES.some((suffix) => basename.endsWith(suffix));
}
