"""Check literal component paths against the complete Git index."""
import os
import subprocess
from collections import defaultdict
from pathlib import PurePosixPath


def ownership_errors(root, components, product, normalize):
    listing = subprocess.run(
        ["git", "ls-files", "--cached", "-z"], cwd=root, capture_output=True,
    )
    if listing.returncode:
        return ["cannot enumerate tracked files for component ownership"]
    tracked = set(os.fsdecode(listing.stdout).split("\0")) - {""}
    errors = []
    claims = defaultdict(list)
    for component, manifest in components.items():
        paths = manifest.get("code", {}).get("paths", [])
        if not paths:
            errors.append(f"{component}: at least one literal code path is required")
        for path in paths:
            clean = normalize(path)
            if clean is not None:
                claims[clean].append(component)

    shared = product.get("shared_paths")
    if not isinstance(shared, list):
        errors.append("product.toml: shared_paths must list individual tracked files")
        shared = []
    for path in shared:
        if normalize(path) != path or not isinstance(path, str) or path not in tracked:
            errors.append(f"product.toml: invalid shared file {path!r}")
        else:
            claims[path].append("shared")

    used = set()
    for file in sorted(tracked):
        owners = []
        for path in (file, *(str(p) for p in PurePosixPath(file).parents)):
            if path in claims:
                used.add(path)
                owners.extend(claims[path])
        # Component metadata has a location-based owner. Keep it outside the
        # implementation scope so recording a review cannot stale that review.
        parts = PurePosixPath(file).parts
        if len(parts) >= 3 and parts[0] == "superstructure" and parts[1] in components:
            if parts[2:] == ("component.toml",) or (len(parts) == 4 and parts[2] == "audits"):
                owners.append(parts[1])
        if not owners:
            errors.append(f"unowned tracked file: {file}")
        elif len(owners) > 1:
            errors.append(f"overlapping ownership: {file} ({', '.join(owners)})")
    for path in sorted(claims.keys() - used):
        errors.append(f"ownership path covers no tracked file: {path}")
    return errors
