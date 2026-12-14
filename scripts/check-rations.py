"""Exercise the same allowance arithmetic as Fabric without a server or clock changes."""
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory() as directory:
    subprocess.run([
        "javac", "-encoding", "UTF-8", "-d", directory,
        ROOT / "packages/fabric/src/mcagent/BreadBudget.java",
        ROOT / "tests/fabric/BreadBudgetTest.java",
    ], check=True)
    subprocess.run(["java", "-ea", "-cp", directory, "mcagent.BreadBudgetTest"], check=True)
