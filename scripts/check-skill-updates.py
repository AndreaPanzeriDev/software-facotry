#!/usr/bin/env python3
"""Read-only vendored-skill integrity and upstream update report."""
import argparse
import hashlib
import io
import json
import os
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

ROOT = Path.cwd()
IGNORED = {"UPSTREAM.json", "UPSTREAM_LICENSE", "UPSTREAM_NOTICE.md"}


def run(args, cwd=None, binary=False):
    result = subprocess.run(args, cwd=cwd, capture_output=True)
    if result.returncode != 0:
        error = result.stderr if binary else result.stderr.decode(errors="replace")
        raise RuntimeError(error.strip() or f"Command failed: {' '.join(args)}")
    return result.stdout if binary else result.stdout.decode()


def file_hash(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def tree_files(directory):
    if not directory.exists():
        return {}
    output = {}
    for path in directory.rglob("*"):
        if path.is_file() and path.name not in IGNORED:
            output[str(path.relative_to(directory))] = file_hash(path)
    return output


def load_checksums(path):
    output = {}
    if not path.exists():
        return output
    for line in path.read_text().splitlines():
        if line.strip():
            digest, filename = line.split("  ", 1)
            output[filename] = digest
    return output


def archive(repo, commit, path, destination):
    destination.mkdir(parents=True, exist_ok=True)
    data = run(["git", "-C", str(repo), "archive", "--format=tar", commit, path], binary=True)
    with tarfile.open(fileobj=io.BytesIO(data), mode="r") as archive_file:
        for member in archive_file.getmembers():
            target = (destination / member.name).resolve()
            if destination.resolve() not in target.parents and target != destination.resolve():
                raise ValueError(f"Unsafe archive member: {member.name}")
        archive_file.extractall(destination)


def compare(local, baseline, checksums):
    current = tree_files(local)
    changes = []
    for relative, digest in checksums.items():
        if relative not in current:
            changes.append({"path": relative, "status": "missing"})
        elif current[relative] != digest:
            changes.append({"path": relative, "status": "modified"})
    for relative in current:
        if relative not in checksums:
            changes.append({"path": relative, "status": "extra"})
    return changes


def repository(temp, url, repositories):
    if url not in repositories:
        repo = temp / ("repo-" + hashlib.sha256(url.encode()).hexdigest()[:16])
        repo.parent.mkdir(parents=True, exist_ok=True)
        run(["git", "clone", "--quiet", "--filter=blob:none", "--no-checkout", url, str(repo)])
        repositories[url] = repo
    return repositories[url]


def report(entry, temp, show_diff, repositories):
    local = ROOT / entry["local_path"]
    repo = repository(temp, entry["repository"], repositories)
    pinned = entry["pinned_commit"]
    track = entry.get("track", "main")
    latest = run(["git", "-C", str(repo), "rev-parse", f"origin/{track}"]).strip()
    upstream_diff = run(["git", "-C", str(repo), "diff", "--name-status", f"{pinned}..{latest}", "--", entry["path"]])
    upstream_files = [line for line in upstream_diff.splitlines() if line.strip()]
    expected = load_checksums(ROOT / "skills/checksums.sha256")
    prefix = entry["local_path"].rstrip("/") + "/"
    checksums = {path[len(prefix):]: digest for path, digest in expected.items() if path.startswith(prefix)}
    baseline = temp / "baseline"
    archive(repo, pinned, entry["path"], baseline)
    local_changes = compare(local, baseline, checksums)
    local_paths = {change["path"] for change in local_changes}
    upstream_prefix = entry["path"].rstrip("/") + "/"
    upstream_paths = set()
    for line in upstream_files:
        changed = line.split("\t", 1)[-1]
        upstream_paths.add(changed[len(upstream_prefix):] if changed.startswith(upstream_prefix) else changed)
    conflicts = sorted(local_paths & upstream_paths)
    result = {
        "id": entry["id"],
        "pinned_commit": pinned,
        "upstream_commit": latest,
        "upstream_changed_files": upstream_files,
        "local_changes": local_changes,
        "conflicts": conflicts,
    }
    if show_diff:
        result["upstream_diff"] = run(["git", "-C", str(repo), "diff", f"{pinned}..{latest}", "--", entry["path"]])
        if local_changes:
            process = subprocess.run(["git", "diff", "--no-index", str(baseline), str(local)], text=True, capture_output=True)
            result["local_diff"] = process.stdout
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--skill")
    parser.add_argument("--diff", action="store_true")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    lock = json.loads((ROOT / "skills/upstream.lock.json").read_text())
    results = []
    with tempfile.TemporaryDirectory(prefix="factory-skill-check-") as directory:
        repositories = {}
        for entry in lock:
            if args.skill and entry["id"] != args.skill:
                continue
            try:
                results.append(report(entry, Path(directory) / entry["id"].replace(":", "-"), args.diff, repositories))
            except Exception as error:
                results.append({"id": entry["id"], "error": str(error)})
    if args.json:
        print(json.dumps(results, indent=2))
    else:
        for result in results:
            print(result["id"])
            if "error" in result:
                print(f"  error: {result['error']}")
                continue
            print(f"  pinned:   {result['pinned_commit']}")
            print(f"  upstream: {result['upstream_commit']}")
            print(f"  upstream files changed: {len(result['upstream_changed_files'])}")
            print(f"  local changes: {len(result['local_changes'])}")
            print(f"  conflicts: {len(result['conflicts'])}")
            for change in result["local_changes"]:
                print(f"    local {change['status']}: {change['path']}")
            for conflict in result["conflicts"]:
                print(f"    conflict: {conflict}")
            if args.diff:
                if result.get("upstream_diff"):
                    print(result["upstream_diff"])
                if result.get("local_diff"):
                    print(result["local_diff"])
    changed = any(result.get("error") or result.get("upstream_changed_files") or result.get("local_changes") or result.get("conflicts") for result in results)
    return 1 if changed else 0


if __name__ == "__main__":
    sys.exit(main())
