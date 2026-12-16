import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { transformWithOxc } from "vite";
import { REACT } from "../wallet/l1/bridge/react-harness.mjs";

const source = await readFile(new URL("./BlacklistView.jsx", import.meta.url), "utf8");
const { code } = await transformWithOxc(source, "BlacklistView.jsx", { jsx: { runtime: "automatic" } });
const moduleUrl = (body) => "data:text/javascript," + encodeURIComponent(body);
const hooks = moduleUrl(REACT);
const react = await import(hooks);
const imports = {
  react: hooks,
  "react/jsx-runtime": import.meta.resolve("react/jsx-runtime"),
  "lucide-react": moduleUrl("export const RefreshCw = () => null"),
  "../hive/HiveView.jsx": moduleUrl("export const formatCompactPft = String"),
  "./ReinstatementOverrides.jsx": moduleUrl("export const ReinstatementOverrides = () => null"),
  "./directory.css": moduleUrl(""),
};

async function renderResult(result) {
  const api = moduleUrl(`export async function requestJson() { return ${JSON.stringify(result)}; }`);
  const modules = { ...imports, "../../api": api };
  const { BlacklistView } = await import(moduleUrl(code.replace(/import (?:.*? from )?"([^"]+)"/g,
    (line, name) => line.replace(name, modules[name]))));
  try {
    react.render(BlacklistView, {});
    await new Promise(resolve => setImmediate(resolve));
    return renderToStaticMarkup(react.render(BlacklistView, {}));
  } finally {
    react.unmount();
  }
}

test("a populated blacklist renders the response body and policy", async () => {
  const entries = [{ handle: "sample-member", reason_code: "operator_blacklist" }];
  const html = await renderResult({ ok: true, body: { ok: true, entries, policy: "Sample policy" } });
  assert.match(html, /sample-member/);
  assert.match(html, /Sample policy/);
  assert.doesNotMatch(html, /No accounts are blacklisted/);
});

test("only a valid empty response displays an empty blacklist", async () => {
  const empty = await renderResult({ ok: true, body: { entries: [] } });
  assert.match(empty, /No accounts are blacklisted/);
  for (const result of [{ ok: false, status: 503, body: { entries: [] } }, { ok: true, body: {} }]) {
    const html = await renderResult(result);
    assert.match(html, /The blacklist could not be loaded/);
    assert.doesNotMatch(html, /No accounts are blacklisted/);
  }
});
