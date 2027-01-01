import { createHash } from "node:crypto";
import ts from "typescript";

/** One test as a file registers it: where it sits, and a hash of the whole call. */
export interface ListedTest {
  key: string;
  name: string;
  hash: string;
}

const TEST_FILE = /\.test\.tsx?$/;

/** Tells whether a path holds tests. */
export function isTestFile(path: string) {
  return TEST_FILE.test(path);
}

/** Names the function a call starts from, through `.skip`, `.each(…)` and `(a ? test : test.skip)`. */
function calledName(expression: ts.Expression): string {
  let current = expression;
  for (;;) {
    if (
      ts.isPropertyAccessExpression(current) ||
      ts.isCallExpression(current) ||
      ts.isParenthesizedExpression(current)
    ) {
      current = current.expression;
    } else if (ts.isConditionalExpression(current)) {
      current = current.whenTrue;
    } else {
      return ts.isIdentifier(current) ? current.text : "";
    }
  }
}

/**
 * Lists the tests in one file, whatever name registers them (`test`, `nativeTest`, `jjTest`).
 *
 * The hash covers the whole call with spaces left out, so an added `.skip` or a changed `.each`
 * table counts as a change and reformatting doesn't.
 */
export function listTests(path: string, source: string): ListedTest[] {
  const file = ts.createSourceFile(
    path,
    source,
    ts.ScriptTarget.Latest,
    true,
    path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const tests: ListedTest[] = [];

  const visit = (node: ts.Node, groups: string[]) => {
    let inside = groups;
    if (ts.isCallExpression(node) && node.arguments.length > 1) {
      const called = calledName(node.expression);
      const title = node.arguments[0]!;
      const titled = ts.isStringLiteralLike(title) || ts.isTemplateExpression(title);
      const name = title.getText(file).slice(1, -1);
      if (/^describe|Describe$/.test(called)) {
        inside = [...groups, name];
      } else if (/^(test|it)$/.test(called) || (called.endsWith("Test") && titled)) {
        const call = node.getText(file).replace(/\s+/g, "");
        const hash = createHash("sha1").update(call).digest("hex").slice(0, 16);
        tests.push({ key: [path, ...inside, name].join(" > "), name, hash });
        return;
      }
    }
    ts.forEachChild(node, (child) => visit(child, inside));
  };
  visit(file, []);
  return tests;
}

/** Groups tests by key. Tests that share one keep their order in a joined hash. */
export function indexTests(tests: ListedTest[]) {
  const index = new Map<string, ListedTest>();
  for (const test of tests) {
    const same = index.get(test.key);
    index.set(test.key, same ? { ...test, hash: `${same.hash},${test.hash}` } : test);
  }
  return index;
}

/** A test that left or changed since a list was made. `hash` is what it is now, or "gone". */
export interface TestFinding {
  side: "ours" | "upstream";
  key: string;
  name: string;
  hash: string;
}

/**
 * Compares the tests in the working files with both sides' lists.
 *
 * Ours are the tests the fork added or changed. Each has to be there unchanged. Upstream's are all
 * of its tests at the change we reached, and only a test that isn't ours has to match its text.
 */
export function compareTests(
  now: Map<string, ListedTest>,
  ours: Map<string, string>,
  upstream: Map<string, ListedTest>,
  settled: Map<string, string>,
): TestFinding[] {
  const findings: TestFinding[] = [];
  const add = (side: TestFinding["side"], key: string, name: string) => {
    const hash = now.get(key)?.hash ?? "gone";
    if (settled.get(key) !== hash) findings.push({ side, key, name, hash });
  };
  for (const [key, hash] of ours) {
    if (now.get(key)?.hash !== hash) add("ours", key, key.split(" > ").at(-1)!);
  }
  for (const [key, test] of upstream) {
    if (!ours.has(key) && now.get(key)?.hash !== test.hash) add("upstream", key, test.name);
  }
  return findings;
}
