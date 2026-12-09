"""复诊入口默认值的纯函数测试：不连接模型、存储或网络。"""
from app.core.follow_up_engine import _recommendation_defaults


def test_formula_defaults_follow_recommended_course():
    defaults = _recommendation_defaults({
        "confirmed_doses": 3,
        "suggested_doses": 3,
        "recommendation_generated_at": 1795000000,
        "decoction_instructions": "水煎服，每日1剂。分早晚两次于饭后温服。",
    }, "formula")

    assert defaults["recommendation_generated_at"] == 1795000000
    assert defaults["suggested_course_days"] == 3
    assert defaults["suggested_doses_text"] == "3 剂"
    assert defaults["suggested_frequency_text"] == "每日 2 次"


def test_cpm_defaults_use_its_own_course_and_frequency():
    defaults = _recommendation_defaults({
        "recommendation_generated_at": 1795000000,
        "cpm_recommendations": [{
            "name": "通宣理肺颗粒", "dosage": "每次1袋，每日2次", "course": "5天",
        }],
    }, "cpm")

    assert defaults["suggested_course_days"] == 5
    assert defaults["suggested_doses_text"] == "5天"
    assert defaults["suggested_frequency_text"] == "每日 2 次"


def test_both_uses_formula_as_primary_course():
    defaults = _recommendation_defaults({
        "confirmed_doses": 6,
        "decoction_instructions": "每日2剂，分早晚两次温服。",
        "cpm_recommendations": [{"name": "通宣理肺颗粒", "course": "5天"}],
    }, "both")

    assert defaults["suggested_course_days"] == 3
    assert defaults["suggested_doses_text"] == "6 剂"
    assert defaults["suggested_frequency_text"] == "每日 2 次"


def test_missing_fields_stay_empty_instead_of_being_invented():
    defaults = _recommendation_defaults({"confirmed_doses": 3}, "formula")

    assert defaults["recommendation_generated_at"] is None
    assert defaults["suggested_course_days"] == 3
    assert defaults["suggested_doses_text"] == "3 剂"
    assert defaults["suggested_frequency_text"] is None


def test_placeholder_dose_never_becomes_followup_duration():
    raw = {
        "confirmed_doses": 1,
        "suggested_doses": 1,
        "decoction_instructions": "每日1剂，连服1天。",
    }
    real = _recommendation_defaults(raw, "formula")
    assert real["suggested_course_days"] == 1
    assert real["suggested_doses_text"] == "1 剂"

    placeholder = _recommendation_defaults({**raw, "dose_rationale": "数字 1 仅作占位"}, "formula")
    assert placeholder["suggested_course_days"] is None
    assert placeholder["suggested_doses_text"] is None

    missing = _recommendation_defaults({"decoction_instructions": "每日1剂。"}, "formula")
    assert missing["suggested_course_days"] is None
    assert missing["suggested_doses_text"] is None
