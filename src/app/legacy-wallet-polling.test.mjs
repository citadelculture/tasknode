import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { REACT, fakeTime } from "../features/wallet/l1/bridge/react-harness.mjs";

test("legacy balance polling waits for bootstrap, stops on L1 and resumes only on legacy", async (t) => {
  const source = await readFile(new URL("./App.jsx", import.meta.url), "utf8");
  // Run the app's balance callback and both effects without mounting unrelated views.
  const start = source.indexOf("  const legacyBalanceEnabled");
  const end = source.indexOf("\n\n  useEffect(", start);
  assert.ok(start >= 0 && end > start);
  const hooks = await import("data:text/javascript," + encodeURIComponent(REACT));
  const time = fakeTime();
  time.install();
  t.after(() => time.restore());
  const calls = [];
  let streams = 0;
  const window = {
    setInterval, clearInterval, clearTimeout,
    EventSource: class {
      constructor() { streams++; }
      addEventListener() {}
      removeEventListener() {}
      close() { streams--; }
    },
  };
  const screen = runInNewContext(`({ appState, networkMode }) => {
    ${source.slice(start, end)}
    return refreshWalletBalance;
  }`, {
    ...hooks, window, signedIn: true, linkedWalletAddress: "linked", WALLET_BALANCE_REFRESH_MS: 1000,
    requestJson: async path => calls.push(path),
    accountBoundaryRef: { current: {} }, accountBoundaryCaptureIsCurrent: () => true,
    setAppState() {},
  });
  const render = (snapshot, isL1) => hooks.render(screen, { appState: { networkMode: snapshot }, networkMode: { isL1 } });
  const legacy = { mode: "legacy" };
  try {
    render(null, false);
    render({ mode: "l1_testnet_1" }, false);
    render({ ...legacy, forcedL1Only: true }, false);
    assert.equal(time.active, 0);
    assert.equal(streams, 0);
    assert.deepEqual(calls, []);
    render(legacy, false);
    await time.advance(1000);
    assert.deepEqual(calls, Array(2).fill("/api/wallet/balance?force=1"));
    assert.equal(streams, 1);
    const refresh = render(legacy, true);
    await refresh({ force: true });
    await time.advance(3000);
    assert.equal(time.active, 0);
    assert.equal(streams, 0);
    assert.equal(calls.length, 2);
    render(legacy, false);
    assert.equal(calls.length, 3);
  } finally {
    hooks.unmount();
  }
});
