"""deploy/linyi/receive.sh against stand-ins for docker, sudo, curl and sleep: build beside the running
container, wait for work in flight, switch by re-tagging, check, and go back by re-tagging."""
import io
import os
import shutil
import subprocess
import tarfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
SHA = "a" * 40

DOCKER = r"""#!/bin/bash
echo "docker $*" >> "$LOG"
case "$1" in
  compose)
    if [[ " $* " == *" build "* ]]; then
      echo "build tag=$ZHENXUN_TAG version=$APP_VERSION" >> "$LOG"
      [ -n "$FAIL_BUILD" ] && exit 1
      touch "$IMAGES/$ZHENXUN_TAG"
    fi
    [[ " $* " == *" up "* ]] && echo "up tag=$ZHENXUN_TAG current=$(cat "$IMAGES/current" 2>/dev/null)" >> "$LOG"
    exit 0 ;;
  image)
    if [ "$2" = inspect ] && [ "$3" = -f ]; then echo "sha256:ids"; exit 0; fi
    [ "$2" = inspect ] && { [ -e "$IMAGES/${3#zhenxun:}" ]; exit $?; }
    exit 0 ;;
  tag) src="${2#zhenxun:}"; dst="${3#zhenxun:}"; [ -e "$IMAGES/$src" ] || exit 1
       { cat "$IMAGES/$src" 2>/dev/null || true; } > "$IMAGES/$dst.tmp"; [ -s "$IMAGES/$dst.tmp" ] || echo "$src" > "$IMAGES/$dst.tmp"
       mv "$IMAGES/$dst.tmp" "$IMAGES/$dst"; exit 0 ;;
  inspect) case "$3" in *Health*) echo "$HEALTH" ;; *) echo zhenxun:old ;; esac; exit 0 ;;
  exec) n=$(cat "$STATE/busy" 2>/dev/null || echo 0)
        if [ "$n" -gt 0 ]; then echo $((n - 1)) > "$STATE/busy"; echo '{"busy":true,"imports":1,"answers":0,"background":0}'
        else echo '{"busy":false,"imports":0,"answers":0,"background":0}'; fi; exit 0 ;;
  *) exit 0 ;;
esac
"""
CURL = r"""#!/bin/bash
case "$*" in *api/health*) echo "{\"ok\":true,\"version\":\"$PUBLIC_VERSION\"}" ;; *) echo '<script src="/ZhenXun/assets/index.js">' ;; esac
"""


def archive(revision: str | None) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        def add(name, data):
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
        add("deploy/linyi/compose.yaml", b"services: {}\n")
        if revision:
            add("REVISION", revision.encode() + b"\n")
    return buf.getvalue()


@pytest.fixture
def server(tmp_path):
    if not shutil.which("flock"):
        pytest.skip("needs flock (util-linux): the server has it")
    home, bin_dir, images, state = tmp_path / "home", tmp_path / "bin", tmp_path / "images", tmp_path / "state"
    for d in (home, bin_dir, images, state):
        d.mkdir()
    (home / "projects/zhenxun/deploy/linyi").mkdir(parents=True)
    (home / "projects/zhenxun/deploy/linyi/.env").write_text("LLM_API_KEY=kept\n")
    for name, body in {"docker": DOCKER, "curl": CURL, "sudo": '#!/bin/bash\nexec "$@"\n', "sleep": "#!/bin/bash\n"
                       'echo "sleep $*" >> "$LOG"\n'}.items():
        (bin_dir / name).write_text(body)
        (bin_dir / name).chmod(0o755)
    (images / "latest").write_text("old-image")  # what ran before images carried commits
    log = tmp_path / "calls.log"

    def deploy(revision=SHA, **env):
        result = subprocess.run(["bash", str(ROOT / "deploy/linyi/receive.sh")], input=archive(revision), capture_output=True,
                                env={"PATH": f"{bin_dir}:{os.environ['PATH']}", "HOME": str(home), "LOG": str(log),
                                     "IMAGES": str(images), "STATE": str(state), "HEALTH": "healthy",
                                     "PUBLIC_VERSION": revision or "", **env})
        return result.returncode, result.stdout.decode() + result.stderr.decode(), log.read_text() if log.exists() else ""

    return deploy, home, images, state


def test_a_good_deployment_builds_beside_switches_by_tag_and_records_the_commit(server):
    deploy, home, images, _ = server
    code, out, calls = deploy()
    assert code == 0, out
    assert f"build tag={SHA} version={SHA}" in calls  # the image carries the commit
    assert calls.index("build tag=") < calls.index("docker tag")  # built before anything switched
    assert (images / "previous").read_text().strip() == "old-image"  # the image that ran before, kept to go back to
    assert (images / "current").read_text().strip() == SHA
    assert "up -d --no-build" in calls and f"deployed: {SHA}" in out
    assert f"deployed {SHA}" in (home / ".zhenxun-deploys.log").read_text()
    assert (home / "projects/zhenxun/deploy/linyi/.env").read_text() == "LLM_API_KEY=kept\n"


def test_a_failed_build_switches_nothing(server):
    deploy, home, images, _ = server
    code, out, calls = deploy(FAIL_BUILD="1")
    assert code == 1 and "build failed: nothing was switched" in out
    assert "docker tag" not in calls and " up " not in calls
    assert not (images / "current").exists() and not (home / "projects/zhenxun.prev").exists()


def test_an_unhealthy_start_goes_back_to_the_previous_image_without_building(server):
    deploy, home, images, _ = server
    assert deploy()[0] == 0
    second = "b" * 40
    code, out, calls = deploy(second, HEALTH="unhealthy")
    assert code == 1 and "previous version running again" in out
    assert (images / "current").read_text().strip() == SHA  # :previous (the first deployment) is :current again
    after = calls.split("docker tag zhenxun:previous zhenxun:current")[-1]  # what happened once it went back
    assert "build tag=" not in after and "up -d --no-build" in after  # a re-tag and a restart, no rebuild
    assert (home / "projects/zhenxun.failed").is_dir()
    assert f"rolled-back {second}" in (home / ".zhenxun-deploys.log").read_text()


def test_a_wrong_public_answer_also_rolls_back(server):
    deploy, *_ = server
    assert deploy()[0] == 0
    code, out, _ = deploy("c" * 40, PUBLIC_VERSION="something-else")
    assert code == 1 and "does not answer as" in out


def test_it_waits_for_imports_and_answers_in_flight_before_switching(server):
    deploy, _, _, state = server
    (state / "busy").write_text("2")  # busy for two more checks
    code, out, calls = deploy()
    assert code == 0 and "waiting for work in flight" in out
    assert calls.count("sleep 10") == 2 and calls.index("sleep 10") < calls.index("docker tag")


def test_an_archive_without_a_revision_is_deployed_under_a_manual_name(server):
    deploy, _, images, _ = server
    code, out, _ = deploy(None, PUBLIC_VERSION="")
    assert "deploying manual-" in out
