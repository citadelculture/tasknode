#!/home/postfiat/.pft/venv/bin/python3
"""Quote, sign and settle one NFT transaction on postfiat-wan-devnet-2, then confirm it on all six validators.

Usage:
  l1_nft.py submit --wallet-dir DIR --operation-json JSON
  l1_nft.py info --nft-id ID
  l1_nft.py issuer-nfts --issuer ADDR [--collection-id ID]
  l1_nft.py account-nfts --account ADDR
Prints one JSON object. The wallet backup never leaves this machine; only the signed transaction is uploaded.
"""
from __future__ import annotations

import argparse
import json
import re
import secrets
import subprocess
import sys
import tempfile
import time
from pathlib import Path, PurePosixPath

from pft_wallet import ce22
from pft_wallet.config import load_config

SDK = "/home/postfiat/var/train-a-r1/target/release/postfiat-rpc-sdk"


def rt(config):
    # The validators run train-a-r9; the wallet tool's configured runtime path is older.
    return "/opt/postfiat/releases/train-a-r9/postfiat-node"


def topology(config):
    return "/etc/postfiat/releases/train-a-r9/topology.json"


def node(config, validator, args, *, as_postfiat=False, timeout=120, allow_error=False):
    cmd = (["sudo", "-u", "postfiat"] if as_postfiat else []) + [rt(config), *args]
    last = None
    for attempt in range(6):
        try:
            out = ce22._ssh(validator, cmd, timeout=timeout)
            return json.loads(out)
        except ce22.Ce22Error as error:
            last = error
            text = str(error)
            if "storage_writer_busy" in text or "held by another process" in text:
                time.sleep(2 + attempt)
                continue
            if allow_error:
                return {"ok": False, "error": text}
            raise
    if allow_error:
        return {"ok": False, "error": str(last)}
    raise last


def rpc(config, validator, method, flags, **kw):
    return node(config, validator, ["rpc", "--method", method, "--data-dir", validator.data_dir, *flags], **kw)


def six(config, method, flags):
    rows = []
    for validator in ce22.validators(config):
        rows.append(rpc(config, validator, method, flags, allow_error=True))
    return rows


def nft_info_six(config, nft_id):
    rows = six(config, "nft_info", ["--nft-id", nft_id])
    views = []
    for row in rows:
        result = row.get("result") if row.get("ok") is True else None
        views.append(result)
    return views


def submit(config, wallet_dir: Path, operation: dict) -> dict:
    key = json.loads((wallet_dir / "transparent-0.key.json").read_text())
    source = key["address"]
    fleet = ce22.validators(config)
    status = ce22.exact_six_status(config)
    height = int(status["height"]) + 1
    quote = rpc(config, fleet[0], "nft_fee_quote", [
        "--source", source, "--operation-json", json.dumps(operation, separators=(",", ":")),
    ])
    if quote.get("ok") is not True:
        raise SystemExit(json.dumps({"ok": False, "stage": "quote", "quote": quote}))
    with tempfile.TemporaryDirectory() as tmp:
        quote_file = Path(tmp) / "quote.json"
        signed_file = Path(tmp) / "signed.json"
        quote_file.write_text(json.dumps(quote))
        done = subprocess.run([
            SDK, "wallet-sign-nft-transaction", "--backup-file", str(wallet_dir / "transparent-0.backup.json"),
            "--quote-response", str(quote_file), "--output", str(signed_file),
        ], capture_output=True, text=True)
        if done.returncode != 0:
            raise SystemExit(json.dumps({"ok": False, "stage": "sign", "error": done.stderr[-600:]}))
        signed = json.loads(signed_file.read_text())
        probe = node(config, fleet[0], ["block-proposer", "--data-dir", fleet[0].data_dir, "--height", str(height), "--view", "0"])
        match = re.fullmatch(r"validator-(\d)", str(probe.get("proposer")))
        if not match:
            raise SystemExit(json.dumps({"ok": False, "stage": "proposer", "probe": probe}))
        proposer = fleet[int(match.group(1))]
        root = str(PurePosixPath(proposer.data_dir) / "pft-wallet" / f"nft-migration-{secrets.token_hex(6)}")
        ce22._ssh(proposer, ["install", "-d", "-o", "postfiat", "-g", "postfiat", "-m", "700", root])
        ce22._scp(str(signed_file), proposer, f"{root}/signed-nft.json")
        ce22._ssh(proposer, ["chown", "postfiat:postfiat", f"{root}/signed-nft.json"])
    admit = node(config, proposer, [
        "mempool-submit-signed-nft-transaction", "--data-dir", proposer.data_dir,
        "--signed-nft-transaction-json", json.dumps(signed, separators=(",", ":")),
    ], as_postfiat=True, allow_error=True)
    round_report, round_error = None, None
    try:
        round_report = node(config, proposer, [
            "transport-peer-certified-mempool-round", "--data-dir", proposer.data_dir,
            "--topology", topology(config),
            "--key-file", f"{proposer.data_dir}/validator_keys.json",
            "--proposal-key-file", f"{proposer.data_dir}/validator_keys.json",
            "--require-local-proposer", "--quorum-early-full-propagation", "--local-apply-before-certified-send",
            "--artifact-dir", f"{root}/artifacts", "--height", str(height), "--view", "0",
            "--timeout-ms", "60000", "--send-retries", "2", "--retry-backoff-ms", "100",
            "--max-transactions", "1",
        ], as_postfiat=True, timeout=240)
    except ce22.Ce22Error as error:
        round_error = str(error)[-700:]
    deadline = time.monotonic() + 90
    reached = False
    while time.monotonic() < deadline:
        try:
            if int(ce22.exact_six_status(config)["height"]) >= height:
                reached = True
                break
        except ce22.Ce22Error:
            pass
        time.sleep(2)
    return {
        "ok": reached, "height": height, "proposer": f"validator-{proposer.index}", "source": source,
        "tx_id": (admit.get("tx_id") or (admit.get("result") or {}).get("tx_id") or (round_report or {}).get("submitted_tx_id")),
        "admit": {k: admit.get(k) for k in ("ok", "tx_id", "error", "schema", "status") if k in admit},
        "round_ok": None if round_report is None else round_report.get("round_ok"),
        "round_error": round_error, "artifact_dir": root,
        "fee": (quote.get("result") or {}).get("minimum_fee"),
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("submit"); s.add_argument("--wallet-dir", required=True); s.add_argument("--operation-json", required=True)
    i = sub.add_parser("info"); i.add_argument("--nft-id", required=True)
    n = sub.add_parser("issuer-nfts"); n.add_argument("--issuer", required=True); n.add_argument("--collection-id")
    a = sub.add_parser("account-nfts"); a.add_argument("--account", required=True)
    sub.add_parser("status")
    args = parser.parse_args()
    config = load_config()
    if args.cmd == "submit":
        out = submit(config, Path(args.wallet_dir), json.loads(args.operation_json))
    elif args.cmd == "info":
        views = nft_info_six(config, args.nft_id)
        out = {"ok": all(v is not None for v in views) and len({json.dumps(v, sort_keys=True) for v in views}) == 1,
               "agree": len({json.dumps(v, sort_keys=True) for v in views}), "views": views[:1], "present": sum(v is not None for v in views)}
    elif args.cmd == "issuer-nfts":
        flags = ["--issuer", args.issuer] + (["--collection-id", args.collection_id] if args.collection_id else [])
        out = rpc(config, ce22.validators(config)[0], "issuer_nfts", flags, allow_error=True)
    elif args.cmd == "account-nfts":
        out = rpc(config, ce22.validators(config)[0], "account_nfts", ["--account", args.account], allow_error=True)
    else:
        out = ce22.exact_six_status(config)
    print(json.dumps(out))


if __name__ == "__main__":
    main()
