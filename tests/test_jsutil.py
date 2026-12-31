"""JS 语义辅助（backend/engine/jsutil.py）：字符串化 / 数字转换 / JSON 化 / truthy / 取值。

规则移植要对齐的是 JS 的行为，这里把容易踩坑的边界钉住：undefined 与 null 必须分开、
数组里的 null/undefined 转字符串变空、对象 JSON 化时 undefined 键要删掉、list 越界是 undefined。
"""
from __future__ import annotations

import math
import unittest

from backend.engine.jsutil import (
    UNDEFINED,
    is_undefined,
    js_get,
    js_json_dumps,
    js_number,
    js_str,
    js_truthy,
    json_clean,
)


class UndefinedTest(unittest.TestCase):
    def test_undefined_is_its_own_value_not_none(self):
        self.assertTrue(is_undefined(UNDEFINED))
        self.assertFalse(is_undefined(None))
        self.assertIsNot(UNDEFINED, None)

    def test_undefined_is_falsy_and_prints_like_js(self):
        self.assertFalse(bool(UNDEFINED))
        self.assertEqual(repr(UNDEFINED), 'undefined')


class JsStrTest(unittest.TestCase):
    def test_primitives(self):
        self.assertEqual(js_str(UNDEFINED), 'undefined')
        self.assertEqual(js_str(None), 'null')
        self.assertEqual(js_str(True), 'true')
        self.assertEqual(js_str(False), 'false')
        self.assertEqual(js_str('abc'), 'abc')
        self.assertEqual(js_str(3), '3')
        self.assertEqual(js_str(3.0), '3')
        self.assertEqual(js_str(3.5), '3.5')
        self.assertEqual(js_str(-0.0), '0')

    def test_special_numbers(self):
        self.assertEqual(js_str(float('nan')), 'NaN')
        self.assertEqual(js_str(float('inf')), 'Infinity')
        self.assertEqual(js_str(float('-inf')), '-Infinity')

    def test_small_floats_use_js_exponent_form(self):
        self.assertEqual(js_str(1e-7), '1e-7')
        self.assertEqual(js_str(1.5e-7), '1.5e-7')

    def test_array_joins_with_empty_string_for_null_and_undefined(self):
        self.assertEqual(js_str([1, None, 2, UNDEFINED, 'x', True]), '1,,2,,x,true')
        self.assertEqual(js_str([1, [2, 3]]), '1,2,3')
        self.assertEqual(js_str([]), '')

    def test_object_is_object_object(self):
        self.assertEqual(js_str({'a': 1}), '[object Object]')


class JsNumberTest(unittest.TestCase):
    def test_non_string_inputs(self):
        self.assertTrue(math.isnan(js_number(UNDEFINED)))
        self.assertEqual(js_number(None), 0.0)
        self.assertEqual(js_number(True), 1.0)
        self.assertEqual(js_number(False), 0.0)
        self.assertEqual(js_number(12), 12.0)
        self.assertEqual(js_number(1.25), 1.25)

    def test_strings(self):
        self.assertEqual(js_number(''), 0.0)
        self.assertEqual(js_number('   '), 0.0)
        self.assertEqual(js_number('12'), 12.0)
        self.assertEqual(js_number(' 3.5 '), 3.5)
        self.assertTrue(math.isnan(js_number('abc')))
        self.assertEqual(js_number('0x10'), 16.0)
        self.assertEqual(js_number('+0x10'), 16.0)
        self.assertEqual(js_number('-0x10'), -16.0)
        self.assertEqual(js_number('0b101'), 5.0)
        self.assertEqual(js_number('0o17'), 15.0)
        self.assertEqual(js_number('Infinity'), math.inf)
        self.assertEqual(js_number('-infinity'), -math.inf)

    def test_arrays_follow_js_number_coercion(self):
        self.assertEqual(js_number([]), 0.0)
        self.assertEqual(js_number([1]), 1.0)
        self.assertEqual(js_number(['5']), 5.0)
        self.assertTrue(math.isnan(js_number([1, 2])))
        self.assertTrue(math.isnan(js_number([None])))
        self.assertTrue(math.isnan(js_number({})))


class JsJsonDumpsTest(unittest.TestCase):
    def test_compact_and_keeps_unicode(self):
        self.assertEqual(js_json_dumps('中文\n"x"'), '"中文\\n\\"x\\""')
        self.assertEqual(js_json_dumps({'a': 1, 'b': 'x'}), '{"a":1,"b":"x"}')

    def test_top_level_scalars(self):
        self.assertEqual(js_json_dumps(UNDEFINED), 'null')
        self.assertEqual(js_json_dumps(None), 'null')
        self.assertEqual(js_json_dumps(True), 'true')
        self.assertEqual(js_json_dumps(False), 'false')
        self.assertEqual(js_json_dumps(2.0), '2')
        self.assertEqual(js_json_dumps(2.5), '2.5')
        self.assertEqual(js_json_dumps(float('nan')), 'null')
        self.assertEqual(js_json_dumps(float('inf')), 'null')

    def test_undefined_object_key_is_dropped_array_item_becomes_null(self):
        value = {'a': 1, 'b': UNDEFINED, 'c': [UNDEFINED, None, 2.0, 1.5, float('nan')]}
        self.assertEqual(js_json_dumps(value), '{"a":1,"c":[null,null,2,1.5,null]}')


class JsonCleanTest(unittest.TestCase):
    def test_removes_undefined_object_keys_and_nulls_array_items(self):
        value = {
            'keep': 1,
            'drop': UNDEFINED,
            'nested': {'x': UNDEFINED, 'y': 2},
            'list': [1, UNDEFINED, {'z': UNDEFINED}],
        }
        self.assertEqual(
            json_clean(value),
            {'keep': 1, 'nested': {'y': 2}, 'list': [1, None, {}]},
        )

    def test_top_level_and_plain_values(self):
        self.assertIsNone(json_clean(UNDEFINED))
        self.assertIsNone(json_clean(None))
        self.assertEqual(json_clean('x'), 'x')
        self.assertEqual(json_clean([UNDEFINED]), [None])


class JsTruthyTest(unittest.TestCase):
    def test_falsy_values(self):
        for value in (UNDEFINED, None, False, 0, 0.0, -0.0, float('nan'), ''):
            self.assertFalse(js_truthy(value), repr(value))

    def test_truthy_values(self):
        for value in (True, 1, -1, 0.5, '0', 'false', [], {}, [UNDEFINED]):
            self.assertTrue(js_truthy(value), repr(value))


class JsGetTest(unittest.TestCase):
    def test_dict_lookup_returns_undefined_when_missing(self):
        self.assertEqual(js_get({'a': 1}, 'a'), 1)
        self.assertTrue(is_undefined(js_get({'a': 1}, 'b')))
        self.assertTrue(is_undefined(js_get({}, None)))

    def test_list_index_by_int_or_digit_string(self):
        self.assertEqual(js_get([10, 20], 1), 20)
        self.assertEqual(js_get([10, 20], '0'), 10)
        self.assertTrue(is_undefined(js_get([10, 20], -1)))
        self.assertTrue(is_undefined(js_get([10, 20], 2)))
        self.assertTrue(is_undefined(js_get([10, 20], 'x')))
        self.assertTrue(is_undefined(js_get([10, 20], 1.5)))

    def test_string_index(self):
        self.assertEqual(js_get('abc', 1), 'b')
        self.assertEqual(js_get('abc', '2'), 'c')
        self.assertTrue(is_undefined(js_get('abc', 3)))
        self.assertTrue(is_undefined(js_get('abc', -1)))

    def test_nullish_base_raises_like_js_property_access(self):
        with self.assertRaises(TypeError):
            js_get(None, 'a')
        with self.assertRaises(TypeError):
            js_get(UNDEFINED, 'a')

    def test_other_bases_return_undefined(self):
        self.assertTrue(is_undefined(js_get(5, 'a')))
        self.assertTrue(is_undefined(js_get(True, 0)))


if __name__ == '__main__':
    unittest.main()
