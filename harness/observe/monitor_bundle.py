"""Package a validated Monitor project using only deployment inputs."""
import argparse
import json
import os
import subprocess
import tempfile
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED


def package(project, output, server):
    def validate(root):
        return json.loads(subprocess.check_output([server, "validate", root]))

    source = validate(project)
    policies = source["policies"]
    if not policies:
        raise ValueError("No online evaluations found")
    manifest = {
        "format": "openworker/v1",
        "id": source["project"],
        "agents": sorted({p["agent"] for p in policies}),
    }
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        (root / "project.json").write_text(json.dumps(manifest, indent=2) + "\n")
        for kind, field in (("online-evaluations", "id"), ("evaluators", "evaluator")):
            for key in sorted({p[field] for p in policies}):
                rel = Path("quality") / kind / (key + ".json")
                file = (project / rel).resolve(strict=True)
                file.relative_to(project.resolve())
                doc = json.loads(file.read_bytes())
                (root / rel).parent.mkdir(parents=True, exist_ok=True)
                (root / rel).write_text(json.dumps(doc, indent=2) + "\n")
        if validate(root)["policies"] != policies:
            raise ValueError("The deployment policies changed during packaging")
        with ZipFile(output, "x", ZIP_DEFLATED) as archive:
            for file in sorted(root.rglob("*.json")):
                archive.write(file, file.relative_to(root))
    print(f"{output} contains {len(policies)} online policies and their evaluator definitions")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("project", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--server", default=os.getenv("SERVER_BIN", "openworker-server"))
    args = parser.parse_args()
    package(args.project, args.output, args.server)
