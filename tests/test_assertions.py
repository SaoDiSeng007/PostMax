"""后端断言与提取执行语义测试（assert.js 执行部分移除后的唯一权威实现）。"""
from __future__ import annotations

import json
import unittest

from backend.engine import assertions
from backend.engine.regex_js import REGEX_TIMEOUT_SECONDS, RegexError, RegexMatcher


def make_resp(**over):
    base = {
        'status': 200,
        'time': 12,
        'size': 34,
        'headers': [{'key': 'Content-Type', 'value': 'application/json'}, {'key': 'X-Token', 'value': 'ht-1'}],
        'body': json.dumps({
            'data': {'token': 'abc123', 'items': [1, 2, 3], 'name': 'Tr-x', 'nested': {'id': 7}},
            'empty': [],
            'count': 3,
            'off': False,
        }),
    }
    base.update(over)
    return base


def run_one(a, resp=None):
    return assertions.run_assertions([a], make_resp() if resp is None else resp)[0]


def jp(path, op, expect):
    return {'target': 'json', 'path': path, 'op': op, 'expect': expect}


class TestAssertionSemantics(unittest.TestCase):
    def test_type_aliases_and_number_vs_integer(self):
        self.assertTrue(run_one(jp('data.token', 'type', 'str'))['ok'])
        self.assertTrue(run_one(jp('data.items', 'type', 'arr'))['ok'])
        self.assertTrue(run_one(jp('count', 'type', 'integer'))['ok'])
        self.assertTrue(run_one(jp('count', 'type', 'number'))['ok'])
        resp = make_resp(body='{"v": 3.5}')
        self.assertTrue(run_one(jp('v', 'type', 'number'), resp)['ok'])
        self.assertFalse(run_one(jp('v', 'type', 'integer'), resp)['ok'])
        self.assertFalse(run_one(jp('off', 'type', 'null'))['ok'])
        bad = run_one(jp('data.token', 'type', 'text'))
        self.assertFalse(bad['ok'])
        self.assertIn('string / number / integer', bad['reason'])

    def test_length_comparisons(self):
        self.assertTrue(run_one(jp('data.items', 'length', '3'))['ok'])
        self.assertTrue(run_one(jp('data.token', 'length', '6'))['ok'])
        self.assertTrue(run_one(jp('data', 'length', '4'))['ok'])
        self.assertTrue(run_one(jp('empty', 'length', '0'))['ok'])
        self.assertTrue(run_one(jp('data.items', 'length', '>0'))['ok'])
        self.assertFalse(run_one(jp('empty', 'length', '>0'))['ok'])
        self.assertTrue(run_one(jp('data.items', 'length', '<=3'))['ok'])
        self.assertIn('实际长度 3', run_one(jp('data.items', 'length', '2'))['reason'])
        self.assertIn('长度要写数字', run_one(jp('data.items', 'length', '三'))['reason'])
        self.assertIn('没有长度', run_one(jp('count', 'length', '1'))['reason'])

    def test_schema_validation(self):
        schema = json.dumps({
            'type': 'object',
            'required': ['token', 'items'],
            'properties': {
                'token': {'type': 'string', 'minLength': 3},
                'items': {'type': 'array', 'items': {'type': 'integer'}},
            },
        })
        self.assertTrue(run_one(jp('data', 'schema', schema))['ok'])
        self.assertIn('$ 缺字段 nope', run_one(jp('data', 'schema', json.dumps({'required': ['nope']})))['reason'])
        self.assertIn('的类型不是 array', run_one(jp('data', 'schema', '{"type":"array"}'))['reason'])
        self.assertIn('$.items[0]', run_one(jp('data', 'schema', '{"properties":{"items":{"items":{"type":"string"}}}}'))['reason'])
        self.assertTrue(run_one(jp('count', 'schema', '{"enum":[3,4]}'))['ok'])
        self.assertFalse(run_one(jp('count', 'schema', '{"minimum":5}'))['ok'])
        self.assertTrue(run_one(jp('data.token', 'schema', '{"pattern":"^[a-z]+\\\\d+$"}'))['ok'])
        self.assertIn('不是合法 JSON', run_one(jp('data', 'schema', '{ not json'))['reason'])
        self.assertIn('schema 是空的', run_one(jp('data', 'schema', ''))['reason'])
        self.assertIn('取不到值', run_one(jp('data.missing', 'schema', '{}'))['reason'])

    def test_regex_literal_flags_and_errors(self):
        self.assertTrue(run_one(jp('data.name', 'matches', '^Tr-'))['ok'])
        self.assertFalse(run_one(jp('data.name', 'matches', '^tr-'))['ok'])
        self.assertTrue(run_one(jp('data.name', 'matches', '/^tr-/i'))['ok'])
        # /g 标志不能改变「是否匹配」的语义，也不能把提取结果变成「第二段完整匹配」
        self.assertTrue(run_one(jp('data.name', 'matches', '/^tr-/gi'))['ok'])
        self.assertIn('正则写错了', run_one(jp('data.name', 'matches', '/(/'))['reason'])
        self.assertIn('正则写错了', run_one(jp('data.name', 'matches', '/abc/zz'))['reason'])

    def test_header_and_status_targets(self):
        self.assertTrue(run_one({'target': 'header', 'path': 'x-token', 'op': 'eq', 'expect': 'ht-1'})['ok'])
        self.assertTrue(run_one({'target': 'status', 'op': 'lt', 'expect': '300'})['ok'])
        no_resp = assertions.run_assertions([jp('data', 'eq', 'x')], None)[0]
        self.assertFalse(no_resp['ok'])
        self.assertEqual(no_resp['reason'], '没有响应')

    def test_label_truncation(self):
        long = json.dumps({'required': [f'k{i}' for i in range(12)]})
        r = run_one(jp('data', 'schema', long))
        self.assertLess(len(r['label']), 100)
        self.assertIn('…', r['label'])


class TestExtractSemantics(unittest.TestCase):
    def test_sources_and_regex(self):
        r = assertions.run_extracts([
            {'from': 'body', 'path': '$.data.token', 'to': 'tk'},
            {'from': 'header', 'path': 'x-token', 'to': 'htk'},
            {'from': 'status', 'to': 'code'},
        ], make_resp())
        self.assertTrue(all(x['ok'] for x in r))
        self.assertEqual([x['value'] for x in r], ['abc123', 'ht-1', 200])

        body = make_resp(body='token=ABC123;user=Tr-x')
        hit = assertions.run_extracts([{'from': 'text', 'path': '/token=([a-z0-9]+)/i', 'to': 'tk'}], body)[0]
        self.assertTrue(hit['ok'])
        self.assertEqual(hit['value'], 'ABC123')
        miss = assertions.run_extracts([{'from': 'text', 'path': '/token=([a-z0-9]+)/', 'to': 'tk'}], body)[0]
        self.assertFalse(miss['ok'])
        self.assertEqual(miss['reason'], '正文里没匹配到')

        # 带 /g 标志 + 捕获组：仍应取第一捕获组（与 JS 非全局 exec 语义一致）
        g_res = assertions.run_extracts([{'from': 'text', 'path': '/token=(\\w+);/gi', 'to': 'tk'}], body)[0]
        self.assertEqual(g_res['value'], 'ABC123')

        # 第一捕获组可选且未命中 → 值为 undefined（不当作空串成功）
        opt = assertions.run_extracts([{'from': 'text', 'path': '/(x)?token=(\\w+)/', 'to': 'tk'}], make_resp(body='token=ab'))[0]
        self.assertFalse(opt['ok'])

        bad_name = assertions.run_extracts([{'from': 'body', 'path': 'a', 'to': ' '}], make_resp())[0]
        self.assertFalse(bad_name['ok'])
        self.assertEqual(bad_name['reason'], '没填变量名')


class TestRegexEngineSafety(unittest.TestCase):
    def test_redos_is_interrupted_within_budget(self):
        m = RegexMatcher()
        with self.assertRaises(RegexError) as ctx:
            m.test_literal('/^(a+)+$/', 'a' * 40 + '!')
        self.assertIn('中止', str(ctx.exception))

    def test_bad_flag_and_syntax_rejected(self):
        m = RegexMatcher()
        for pat in ('/abc/zz', '/[unclosed/'):
            with self.assertRaises(RegexError):
                m.test_literal(pat, 'abc')

    def test_unicode_and_lookahead_supported_by_js_regexp(self):
        m = RegexMatcher()
        self.assertTrue(m.test_literal('/^中文(?=-)/u', '中文-1'))
        self.assertLess(REGEX_TIMEOUT_SECONDS, 1.0)


if __name__ == '__main__':
    unittest.main()
