"""脚本静态扫描与步骤产出（backend/engine/var_catalog.py）。

对应 frontend/js/varCatalog.js 的引擎子集：只认写死的 `env.set('名字', …)`，
动态拼出来的名字宁可少报也不能错报；公共脚本引用看「真正会跑的那份草稿」。
"""
from __future__ import annotations

import unittest

from backend.engine import var_catalog as vc


class VarNamesOfScriptTest(unittest.TestCase):
    def test_recognizes_env_variants_and_quotes(self):
        text = (
            "env.set('a', 1);\n"
            'pm.environment.set("b", 2);\n'
            'pm.variables.set(`c`, 3);\n'
            'variables.set("d", 4);\n'
            'environment.set(\'e\', 5);'
        )
        self.assertEqual(vc.var_names_of_script(text), ['a', 'b', 'c', 'd', 'e'])

    def test_dedupes_and_keeps_first_seen_order(self):
        text = "env.set('b', 1); env.set('a', 2); env.set('b', 3);"
        self.assertEqual(vc.var_names_of_script(text), ['b', 'a'])

    def test_trims_and_accepts_dashed_plus_dotted_and_unicode_names(self):
        text = "env.set( ' x ' , 1); env.set('$datetime+8h', 2); env.set('用户.名', 3); env.set('a-b', 4);"
        self.assertEqual(vc.var_names_of_script(text), ['x', '$datetime+8h', '用户.名', 'a-b'])

    def test_dynamic_or_non_literal_names_are_not_reported(self):
        self.assertEqual(vc.var_names_of_script("env.set('t' + '-' + i, v)"), [])
        self.assertEqual(vc.var_names_of_script("env.set(name, 1)"), [])
        self.assertEqual(vc.var_names_of_script("env.set('', 1)"), [])
        self.assertEqual(vc.var_names_of_script("env.set('has space', 1)"), [])

    def test_one_argument_form_counts(self):
        self.assertEqual(vc.var_names_of_script("env.set('only')"), ['only'])
        self.assertEqual(vc.var_names_of_script("env.set('only') "), ['only'])

    def test_reads_are_not_writes_and_blank_inputs_are_safe(self):
        self.assertEqual(vc.var_names_of_script("env.get('x'); env.has('y');"), [])
        self.assertEqual(vc.var_names_of_script(''), [])
        self.assertEqual(vc.var_names_of_script(None), [])


class HasDynamicScriptWritesTest(unittest.TestCase):
    def test_static_literal_writes_are_not_dynamic(self):
        self.assertFalse(vc.has_dynamic_script_writes("env.set('a', 1); pm.variables.set('b', 2)"))

    def test_dynamic_name_or_extra_call_counts_as_dynamic(self):
        self.assertTrue(vc.has_dynamic_script_writes("env.set('t' + '-' + i, v)"))
        self.assertTrue(vc.has_dynamic_script_writes('env.set(name, 1)'))
        self.assertTrue(vc.has_dynamic_script_writes("env.set('a', 1); env.set(name, 2)"))

    def test_no_writes_is_not_dynamic(self):
        self.assertFalse(vc.has_dynamic_script_writes("env.get('a')"))
        self.assertFalse(vc.has_dynamic_script_writes(''))
        self.assertFalse(vc.has_dynamic_script_writes(None))


class ScriptTextOfTest(unittest.TestCase):
    def test_inline_scripts_by_phase(self):
        req = {'script': 'pre code', 'afterScript': 'post code'}
        self.assertEqual(vc.script_text_of(req, 'pre'), 'pre code')
        self.assertEqual(vc.script_text_of(req, 'post'), 'post code')
        self.assertEqual(vc.script_text_of(req), 'pre code')
        self.assertEqual(vc.script_text_of(None), '')
        self.assertEqual(vc.script_text_of({'script': None}, 'pre'), '')

    def test_public_script_ref_reads_draft_not_inline(self):
        req = {
            'script': 'inline pre',
            'afterScript': 'inline post',
            'preScriptId': 'ps-1',
            'postScriptId': 'ps-2',
            'scriptDrafts': {'ps-1': 'draft pre', 'ps-2': 'draft post'},
        }
        self.assertEqual(vc.script_text_of(req, 'pre'), 'draft pre')
        self.assertEqual(vc.script_text_of(req, 'post'), 'draft post')

    def test_ref_without_string_draft_uses_library_then_inline(self):
        req = {'script': 'inline', 'preScriptId': 'ps-1'}
        library = [{'id': 'ps-1', 'script': "env.set('fromLib', 1)"}]
        # 草稿缺失：优先用公共脚本库本体，不再回退自定义脚本或给空串
        self.assertEqual(vc.script_text_of(req, 'pre', library), "env.set('fromLib', 1)")
        self.assertEqual(
            vc.script_text_of({**req, 'scriptDrafts': {'ps-1': 5}}, 'pre', library),
            "env.set('fromLib', 1)",
        )
        # 库本体也没了才回落到请求上的自定义脚本
        self.assertEqual(vc.script_text_of(req, 'pre'), 'inline')
        self.assertEqual(vc.script_text_of({**req, 'scriptDrafts': []}, 'pre'), 'inline')


class StepProducesTest(unittest.TestCase):
    def test_extracts_and_both_phases_of_inline_scripts(self):
        step = {
            'request': {
                'extracts': [{'to': 'token'}, {'to': ''}, None, {'from': 'body'}],
                'script': "env.set('sig', 1); env.set('token', 2)",
                'afterScript': "pm.variables.set('after', response.status)",
            }
        }
        self.assertEqual(vc.step_produces(step), {'token', 'sig', 'after'})

    def test_public_script_drafts_are_used_for_both_phases(self):
        step = {
            'request': {
                'script': "env.set('inlinePre', 1)",
                'afterScript': "env.set('inlinePost', 1)",
                'preScriptId': 'ps-1',
                'postScriptId': 'ps-2',
                'scriptDrafts': {'ps-1': "env.set('pubPre', 1)", 'ps-2': "env.set('pubPost', 1)"},
            }
        }
        self.assertEqual(vc.step_produces(step), {'pubPre', 'pubPost'})

    def test_missing_pieces_are_tolerated(self):
        self.assertEqual(vc.step_produces(None), set())
        self.assertEqual(vc.step_produces({}), set())
        self.assertEqual(vc.step_produces({'request': {'extracts': 'oops'}}), set())
        # 提取只看 to；脚本里动态拼的名字不算
        self.assertEqual(
            vc.step_produces({'request': {'extracts': [{'to': 'x'}], 'script': "env.set('t' + i, 1)"}}),
            {'x'},
        )


if __name__ == '__main__':
    unittest.main()
