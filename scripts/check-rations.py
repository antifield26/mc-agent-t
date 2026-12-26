"""Exercise the same allowance arithmetic as Fabric without a server or clock changes."""
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory() as directory:
    subprocess.run([
        # Keep these stand-alone checks usable without the game server's newer JDK.
        "javac", "--release", "17", "-encoding", "UTF-8", "-d", directory,
        ROOT / "packages/fabric/src/mcagent/BreadBudget.java",
        ROOT / "packages/fabric/src/mcagent/GardenBudget.java",
        ROOT / "packages/fabric/src/mcagent/Grain.java",
        ROOT / "packages/fabric/src/mcagent/FarmWindow.java",
        ROOT / "packages/fabric/src/mcagent/PhantomWatch.java",
        ROOT / "packages/fabric/src/mcagent/RetreatPath.java",
        ROOT / "tests/fabric/PhantomWatchTest.java",
        ROOT / "tests/fabric/RetreatPathTest.java",
        ROOT / "tests/fabric/FarmWindowTest.java",
        ROOT / "tests/fabric/GrainTest.java",
        ROOT / "tests/fabric/GardenBudgetTest.java",
        ROOT / "tests/fabric/BreadBudgetTest.java",
    ], check=True)
    for test in ("BreadBudgetTest", "GardenBudgetTest", "GrainTest", "FarmWindowTest", "RetreatPathTest", "PhantomWatchTest"):
        subprocess.run(["java", "-ea", "-cp", directory, "mcagent." + test], check=True)
    subprocess.run(["node", ROOT / "scripts/check-farm.ts", directory], check=True)
