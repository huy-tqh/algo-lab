const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const portalHtml = fs.readFileSync(path.join(root, "index.html"), "utf8");
const html = fs.readFileSync(path.join(root, "dsa.html"), "utf8");
const cStringHtml = fs.readFileSync(path.join(root, "c-string.html"), "utf8");
const cStructHtml = fs.readFileSync(path.join(root, "c-struct.html"), "utf8");
const agentsMd = fs.existsSync(path.join(root, "AGENTS.md"))
  ? fs.readFileSync(path.join(root, "AGENTS.md"), "utf8")
  : "";

function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    process.exit(1);
  }
}

// 0. Portal, c-string, and c-struct integrity checks
assert(
  portalHtml.includes('href="./dsa.html"') &&
    portalHtml.includes('href="./c-string.html"') &&
    portalHtml.includes('href="./c-struct.html"'),
  "Portal index.html must link to ./dsa.html, ./c-string.html, and ./c-struct.html."
);
assert(!portalHtml.includes("\u2014"), "index.html must not contain emdash (\u2014). Use hyphen (-).");
assert(!/Be Vietnam Pro|JetBrains Mono/i.test(portalHtml), "index.html must not use AI default fonts.");
assert(cStringHtml.includes("Học String trong C"), "c-string.html must exist and contain the C String lesson.");
const cStringScripts = [...cStringHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join("\n");
new Function(cStringScripts);

assert(cStructHtml.includes("Học Struct trong C"), "c-struct.html must exist and contain the C Struct lesson.");
assert(!cStructHtml.includes("\u2014"), "c-struct.html must not contain emdash (\u2014). Use hyphen (-).");
assert(!/Be Vietnam Pro|JetBrains Mono/i.test(cStructHtml), "c-struct.html must not use AI default fonts.");
const cStructScripts = [...cStructHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join("\n");
new Function(cStructScripts);

// Test CStructEngine compiler & runner inside c-struct.html
const noop = () => {};
const mockEl = () => ({
  classList: { toggle: noop, add: noop, remove: noop, contains: () => false },
  style: {},
  addEventListener: noop,
  setAttribute: noop,
  getAttribute: () => "",
  querySelectorAll: () => [],
  querySelector: () => null,
  insertAdjacentHTML: noop,
  scrollIntoView: noop,
  innerHTML: "",
  textContent: "",
  value: "",
  clientWidth: 360,
  scrollWidth: 300,
});
const mockDoc = {
  readyState: "loading",
  documentElement: { style: { setProperty: noop } },
  body: { classList: { toggle: noop } },
  addEventListener: noop,
  getElementById: () => mockEl(),
  querySelectorAll: () => [],
  querySelector: () => null,
  createElement: () => mockEl(),
  head: { appendChild: noop },
};
const structRunner = new Function(
  "window",
  "document",
  cStructScripts + "\nreturn { LAB_PRESETS, parseCProgram, executeCProgram, computeStructLayout };"
);
const sCtx = structRunner({ scrollTo: noop, addEventListener: noop }, mockDoc);

Object.keys(sCtx.LAB_PRESETS).forEach((k) => {
  const preset = sCtx.LAB_PRESETS[k];
  const parsed = sCtx.parseCProgram(preset.code, preset.filename);
  assert(parsed.ok, `c-struct ${k} failed to compile: ${parsed.errors.join("; ")}`);
  const out = sCtx.executeCProgram(parsed);
  assert(out && out.trim().length > 0, `c-struct ${k} produced empty output.`);
});

// Verify padding calculation (Beej Ch 20.5)
const badLay = sCtx.computeStructLayout([
  { type: "int", name: "a" },
  { type: "char", name: "b" },
  { type: "int", name: "c" },
  { type: "char", name: "d" },
], {});
assert(badLay.totalSize === 16 && badLay.padBytes === 6, `Expected 16B/6B padding, got ${badLay.totalSize}/${badLay.padBytes}`);

// Verify compiler catches classic struct mistakes
const errPtrDot = sCtx.parseCProgram("typedef struct { int age; } T; void f(T *t) { *t.age = 1; } int main(void) { return 0; }", "t.c");
assert(!errPtrDot.ok, "Compiler must reject *t.age precedence error.");

const errEq = sCtx.parseCProgram("typedef struct { int x; } P; int main(void) { P a = {1}; P b = {1}; if (a == b) { return 1; } return 0; }", "p.c");
assert(!errEq.ok, "Compiler must reject direct struct comparison a == b.");


// Verify bit-field address error & self-inclusion error
const errBf = sCtx.parseCProgram("struct F { unsigned int r : 1; }; int main(void) { struct F f = {1}; printf(\"%p\", &f.r); return 0; }", "bf.c");
assert(!errBf.ok, "Compiler must reject taking address of bit-field &f.r.");

const errSelf = sCtx.parseCProgram("struct N { int v; struct N next; }; int main(void) { return 0; }", "n.c");
assert(!errSelf.ok, "Compiler must reject direct self-inclusion struct N next.");
assert(Object.keys(sCtx.LAB_PRESETS).length === 6, "Expected 6 labs in c-struct.html.");

// 1. No emdash anywhere
assert(!html.includes("\u2014"), "dsa.html must not contain emdash (\u2014). Use hyphen (-).");
assert(!agentsMd.includes("\u2014"), "AGENTS.md must not contain emdash (\u2014). Use hyphen (-).");

// 2. No AI default fonts
assert(!/Be Vietnam Pro/i.test(html), "dsa.html must not use 'Be Vietnam Pro'.");
assert(!/JetBrains Mono/i.test(html), "dsa.html must not use 'JetBrains Mono'.");

// 3. Uniform LaTeX rendering in formulas and no escaped HTML tags inside renderInlineMathText inputs
assert(
  !/\.katex\s+\.text\b[\s\S]*?font-family\s*:\s*var\(--font-sans\)/i.test(html),
  "Do not override .katex .text font-family with --font-sans."
);
assert(
  html.includes("liveBox.innerHTML = renderMath('\\\\text{Giá trị hiện tại: } '"),
  "Formula live value box must be rendered completely inside renderMath()."
);
assert(
  html.includes("var sharedRatio = 1;"),
  "applyDynamicMobileScale must compute a sharedRatio for uniform formula sizing."
);
assert(
  !/renderEssayDraftGuide[\s\S]*?<code>/.test(html),
  "Do not embed raw <code> HTML tags inside renderEssayDraftGuide strings passed to renderInlineMathText; use backticks."
);
assert(
  html.includes("trace-meta-list") && html.includes("legend-chip"),
  "Trace header strip must use structured list items (.trace-meta-list) and chips (.legend-chip), not comma-separated paragraphs."
);

// 4. Mobile tab bar mutual exclusivity
assert(
  html.includes("function updateActiveNavSection(secId)") &&
    html.includes("btn.classList.toggle('active', btn.getAttribute('data-mb-sec') === secId)"),
  "updateActiveNavSection must keep only one active mobile tab."
);

// 5. Flowchart SVG foreignObject integrity
assert(
  !html.includes("<foreignObject") || html.includes('xmlns="http://www.w3.org/1999/xhtml"'),
  "Flowchart <foreignObject> children must include xmlns='http://www.w3.org/1999/xhtml'."
);
assert(
  !/\.flow-fo-text\s*\{[^}]*flex-direction\s*:\s*column/i.test(html),
  ".flow-fo-text must not use flex-direction: column."
);
assert(
  !/\.flow-node\.active-node\s*\{[^}]*filter\s*:/i.test(html),
  ".flow-node.active-node must not apply filter directly on <g>."
);

// 6. 4-step tracker initial state, essay auto-play & color scheme (no green+blue)
assert(
  html.includes("hasInteracted: false") &&
    html.includes("appState.hasInteracted ? getActiveTemplateStepIndex"),
  "4-step template tracker must remain neutral until hasInteracted is true."
);
assert(
  html.includes('id="btn-essay-play"') && html.includes("syncPlayButtons("),
  "Essay section must have a synced auto-play button (#btn-essay-play)."
);
assert(
  html.includes("draft-color-legend"),
  "Diagrams must render compact draft color legend (.draft-color-legend)."
);
assert(
  !/\.tpl-step\.tpl-done\s*\{[^}]*--accent-green/i.test(html) &&
    !/\.formula-card\.status-done\s*\{[^}]*150,\s*105/i.test(html),
  "Do not use green together with blue in 4-step tracker or formula cards."
);

// 7. JS syntax & runtime trace table column consistency check
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map((m) => m[1])
  .join("\n");
new Function(scripts);

const allScripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
const mainScript = allScripts[allScripts.length - 1][1];
const runner = new Function(
  "window",
  "document",
  "requestAnimationFrame",
  mainScript +
    "\nreturn { MODULES, appState, getTraceConfig, formatTraceCells, switchModule };"
);
const ctx = runner(
  { innerWidth: 1200, addEventListener: noop },
  mockDoc,
  noop
);

["gen", "bt", "bst", "graph", "gen"].forEach((modKey) => {
  ctx.switchModule(modKey);
});

["gen", "bt", "bst", "graph"].forEach((modKey) => {
  const mod = ctx.MODULES[modKey];
  const steps = mod.buildSteps(ctx.appState.params[modKey]);
  assert(steps.length > 0, `Module ${modKey} produced 0 steps.`);
  const cfg = ctx.getTraceConfig(modKey, ctx.appState.params[modKey], steps);
  steps.forEach((st, idx) => {
    const cells = ctx.formatTraceCells(
      modKey,
      st,
      idx > 0 ? steps[idx - 1] : null,
      idx
    );
    assert(
      cells.length === cfg.headers.length,
      `Module ${modKey} step ${idx} cell count (${cells.length}) != header count (${cfg.headers.length}).`
    );
  });
});

console.log("ALL_TESTS_PASSED");
