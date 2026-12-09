import json
from uuid import uuid4

import pytest

from app.chatcore.catalog import FormulaCatalogAdapter
from app.core.context_assembler import ContextAssembler, normalize_negative_fact
from app.core.intake_capture import build_capture_projection, validate_capture
from app.core.workbench_evidence import _formula


@pytest.mark.adapter
def test_workbench_formula_evidence_prioritizes_classical_source_on_close_match():
    adapter = FormulaCatalogAdapter()
    result = _formula(adapter, '风寒表实，恶寒，发热，无汗，头痛，清涕，鼻塞，脉浮紧', 10)
    assert result['status'] == 'ok'
    uris = [item['uri'] for item in result['items']]
    traditional = next(i for i, uri in enumerate(uris) if '《伤寒论》' in uri and '_麻黄汤_' in uri)
    modern = next(i for i, uri in enumerate(uris) if '《临证医案医方》_感冒汤2号_' in uri)
    assert traditional < modern
    assert _formula(adapter, '感冒汤2号', 1)['items'][0]['title'] == '感冒汤2号'


@pytest.mark.unit
def test_formula_source_preference_is_bounded_and_uses_attributed_source(tmp_path):
    library = tmp_path / 'formulas.jsonl'
    records = [
        dict(stable_id='a', formula_name='经验方', source_name='《临证医案医方》',
             source_text='方论参考《伤寒论》', indication_text='头痛，口干'),
        dict(stable_id='b', formula_name='古方', source_name='《宋•太平惠民和剂局方》',
             indication_text='头痛，口干'),
        dict(stable_id='c', formula_name='更贴合方', source_name='《现代经验方》',
             indication_text='头痛，口干，恶寒，发热'),
        dict(stable_id='d', formula_name='不相关古方', source_name='《伤寒论》',
             indication_text='腹痛'),
    ]
    library.write_text('\n'.join(json.dumps(row, ensure_ascii=False) for row in records), encoding='utf-8')
    adapter = FormulaCatalogAdapter(library)
    assert [item.title for item in adapter.search_with_indications(
        '头痛，口干，恶寒，发热', ['头痛', '口干', '恶寒', '发热'],
    )] == ['更贴合方', '古方', '经验方']


@pytest.mark.unit
@pytest.mark.parametrize('scenario', ['first_visit', 'follow_up'])
@pytest.mark.parametrize(('role', 'action'), [('reasoning_agent', 'reasoning'), ('review_agent', 'review')])
def test_render_names_confirmed_tongue_dimensions_without_changing_states(scenario, role, action):
    def capture(dimension, state, kind, value, time_scope='current'):
        return dict(fact_id=str(uuid4()), key=f'四诊.望诊.舌象.{dimension}', state=state,
                    value_kind=kind, value=value, time_scope=time_scope, source={'kind': 'operator'},
                    captured_at='2026-11-27T00:00:00Z', fact_revision=1)

    current, history = validate_capture([
        capture('舌质.颜色', 'denied', 'enum', '淡红(正常)'),
        capture('舌苔.颜色', 'observed', 'enum', '白苔'),
        capture('舌苔.质地', 'denied', 'multi_enum', ['薄润(正常)']),
        capture('舌质.形态', 'unknown', 'none', None),
        capture('舌苔.厚薄', 'denied', 'none', None),
    ], [capture('原话', 'observed', 'text', '历史：舌红', 'history')], 'operator')
    layers = build_capture_projection(current, history).model_layers
    denied = {item['key']: normalize_negative_fact(item['value']) for item in layers['denied']}
    envelope, _ = ContextAssembler().assemble_v2(
        role=role, scenario=scenario, action=action, channel='workbench',
        facts={item['key']: item['value'] for item in layers['observed']}, fact_capture=layers,
        negative_facts=denied, unknown_facts={item['key']: None for item in layers['unknown']},
        unobserved_declarations=[], output_schema={'type': 'object'},
        current_candidate={'reasoning_summary': '候选摘要'} if action == 'review' else None,
    )
    _, user = envelope.render_messages()
    payload = json.loads(user)
    facts = payload['layer5_facts']
    tongue_boundary = payload['fact_boundaries']['tongue']
    assert '明确勾选确认的正常生理所见' in tongue_boundary
    assert '完全一致而非冲突' in tongue_boundary
    assert '直接采信' in tongue_boundary
    assert list(facts['舌象已采集所见'].items()) == [
        ('舌质颜色', '淡红(正常)'), ('舌苔颜色', '白苔'), ('舌苔质地', '薄润(正常)'),
    ]
    assert facts['denied'] == denied
    assert facts['observed'] == {'四诊.望诊.舌象.舌苔.颜色': '白苔'}
    assert facts['unknown'] == {'四诊.望诊.舌象.舌质.形态': None}
