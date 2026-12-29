"""The native half of "Keep screen on" is registered everywhere it has to be.

A command missing from one of these lists still compiles; the app then answers
"not allowed by ACL" or "not found" and the button silently disappears.
"""
import json
import re
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
TAURI = ROOT / "desktop" / "src-tauri"
LIB = (TAURI / "src" / "lib.rs").read_text()


def test_the_command_is_declared_granted_and_handled():
    assert '"set_keep_awake"' in (TAURI / "build.rs").read_text()
    default = json.loads((TAURI / "capabilities" / "default.json").read_text())
    assert "allow-set-keep-awake" in default["permissions"]
    grant = LIB[LIB.index("fn grant_server_ipc"):LIB.index("const MAIN_WINDOW")]
    assert '.permission("allow-set-keep-awake")' in grant


def test_both_desktop_handler_lists_have_it_and_mobile_does_not():
    lists = re.findall(r"#\[cfg\(([^\n]*)\)\]\s*\{\s*builder = builder\.invoke_handler\("
                       r"tauri::generate_handler!\[(.*?)\]", LIB, re.S)
    assert len(lists) == LIB.count(".invoke_handler(") == 3
    has = {cfg: "set_keep_awake" in names for cfg, names in lists}
    assert has == {
        'all(desktop, target_os = "linux")': True,
        'all(desktop, not(target_os = "linux"))': True,
        "not(desktop)": False,
    }


@pytest.fixture(scope="module")
def main_activity(tmp_path_factory):
    """MainActivity.kt exactly as the workflow's shell writes it."""
    yml = (ROOT / ".github" / "workflows" / "build-desktop.yml").read_text()
    body = re.search(r'cat > "\$MAIN_ACT" << KOTLIN\n(.*?)\n          KOTLIN\n', yml, re.S).group(1)
    body = "\n".join(line[10:] for line in body.split("\n"))
    out = tmp_path_factory.mktemp("kt") / "MainActivity.kt"
    subprocess.run(["bash", "-eu", "-c", f'cat > "{out}" << KOTLIN\n{body}\nKOTLIN\n'],
                   check=True, env={"PACKAGE": "org.example", "PATH": "/usr/bin:/bin"})
    return out.read_text()


def test_android_bridge_sets_the_window_flag_on_the_ui_thread(main_activity):
    assert "import android.view.WindowManager\n" in main_activity
    bridge = main_activity[main_activity.index("inner class AndroidBridge"):
                           main_activity.index("override fun onCreate")]
    m = re.search(r"@JavascriptInterface\n\s*fun onKeepAwake\(on: Boolean\) \{\n\s*runOnUiThread \{(.*?)\n\s*\}\n\s*\}",
                  bridge, re.S)
    assert m, "onKeepAwake is not a bridge method running on the UI thread"
    assert "if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)" in m.group(1)
    assert "else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)" in m.group(1)
