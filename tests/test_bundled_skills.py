"""Bundled skills (coworker/skills/builtin + cloned vendor packs).

conftest turns bundled skills off for every test so skill tests see only what they
create. These tests opt back in and pin how the bundled set joins the catalog.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from coworker.skills import SkillLoader, SkillStore, bundled_skill_dirs

BUILTIN = Path(__file__).resolve().parent.parent / "coworker" / "skills" / "builtin"
# Shipped in-repo (not cloned from vendor/), so present on every checkout.
SHIPPED = {"korean-business-docs", "executive-dashboard-ko", "code-security-review-ko"}


@pytest.fixture()
def bundled_on(monkeypatch):
    monkeypatch.delenv("COWORKER_BUNDLED_SKILLS", raising=False)


@pytest.mark.parametrize("value", ["0", "false", "OFF", " no "])
def test_the_switch_turns_bundled_skills_off(monkeypatch, value):
    monkeypatch.setenv("COWORKER_BUNDLED_SKILLS", value)
    assert bundled_skill_dirs() == []


def test_builtin_dir_is_first_when_on(bundled_on):
    dirs = bundled_skill_dirs()
    assert dirs and dirs[0] == BUILTIN
    assert all(d.is_dir() for d in dirs)


def test_shipped_builtins_list_as_bundled_global_rows(bundled_on, tmp_path):
    rows = {r["name"]: r for r in SkillStore(global_dir=tmp_path / "g").rows()}
    for name in SHIPPED:
        assert name in rows, name
        assert rows[name]["scope"] == "global"
        assert rows[name]["source"] == "bundled"
        assert rows[name]["enabled"] is True


def test_a_user_skill_shadows_a_bundled_one_of_the_same_name(bundled_on, tmp_path):
    g = tmp_path / "g"
    (g / "korean-business-docs").mkdir(parents=True)
    (g / "korean-business-docs" / "SKILL.md").write_text(
        "---\nname: korean-business-docs\ndescription: mine\n---\nbody\n", encoding="utf-8"
    )
    rows = [r for r in SkillStore(global_dir=g).rows() if r["name"] == "korean-business-docs"]
    assert len(rows) == 1
    assert rows[0]["description"] == "mine"
    assert rows[0]["source"] == "local"


def test_loader_sees_bundled_skills(bundled_on):
    assert SHIPPED <= set(SkillLoader(bundled_skill_dirs()).names())
