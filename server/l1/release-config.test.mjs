import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { L1_SERVER_READ_METHODS } from "./release-config.js";
import { getAccountNetworkModeSnapshot, isAccountOnL1Network } from "./account-network-mode.js";
import { startBackgroundWorkers } from "../background-workers.js";
import { startIpfsReplicationWorker } from "../ipfs-replication-worker.js";

test("Fly keeps the old chain usable: no L1-only switch, legacy writes on, five legacy cache workers on", async () => {
  const fly = await readFile(new URL("../../fly.toml", import.meta.url), "utf8");
  const env = fly.split(/^\[env\]\s*$/m)[1].split(/^\[/m)[0];
  const settings = Object.fromEntries(Array.from(env.matchAll(/^\s*(\w+)\s*=\s*"(true|false)"/gm), ([, key, value]) => [key, value]));
  assert.notEqual(settings.TASKNODE_L1_ONLY, "true");
  assert.notEqual(settings.TASKNODE_LEGACY_PFTL_WRITES_DISABLED, "true");
  for (const name of ["WSS_WATCHER", "WORKER", "REDUCER_WORKER", "ARCHIVE_WORKER", "RETENTION_WORKER"]) {
    const key = `PFTL_CACHE_${name}_ENABLED`;
    assert.equal(settings[key], "true", key);
  }
});

test("the server relay allows account history and NFT reads", () => {
  for (const method of ["account_tx", "account_nfts"]) assert.ok(L1_SERVER_READ_METHODS.has(method), method);
  assert.equal(L1_SERVER_READ_METHODS.has("mempool_submit_signed_asset_transaction"), false);
});

test("L1 only overrides stored, missing and injected legacy preferences", async () => {
  const env = { TASKNODE_L1_ONLY: "true", TASKNODE_L1_ENABLED: "false" };
  for (const id of ["existing", "new", ""]) {
    const snapshot = await getAccountNetworkModeSnapshot(id, {
      env, store: new Map([["existing", "legacy"]]), getLinkedL1WalletFn: async () => null,
    });
    assert.equal(snapshot.mode, "l1_testnet_1");
    assert.equal(snapshot.legacyWritesDisabled, true);
    assert.equal(snapshot.forcedL1Only, true);
  }
  assert.equal(await isAccountOnL1Network("existing", { env, getAccountNetworkModeFn: async () => "legacy" }), true);
});

test("the PFTL role still starts IPFS replication alone in L1-only mode", (t) => {
  const prior = process.env.TASKNODE_L1_ONLY;
  t.after(() => {
    if (prior === undefined) delete process.env.TASKNODE_L1_ONLY;
    else process.env.TASKNODE_L1_ONLY = prior;
  });
  process.env.TASKNODE_L1_ONLY = "true";
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const calls = [];
  const result = startBackgroundWorkers({
    role: "worker:pftl",
    runWorker(start) {
      calls.push(start);
      if (start === startIpfsReplicationWorker) {
        const env = { TASKNODE_IPFS_REPLICATION_PIN_ENDPOINT: "https://pin.example.test" };
        assert.equal(start({ env }).started, true);
      }
    },
  });
  assert.deepEqual(result.startedWorkerGroups, ["ipfs_replication"]);
  assert.deepEqual(calls, [startIpfsReplicationWorker]);
});
