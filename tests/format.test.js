// ---------------------------------------------------------------------------
// 展示用纯函数（frontend/js/format.js）：字节数写法 + 大响应提示文案
//
// 同一份后端字段在接口页 / 历史详情 / 方案报告三处共用，文案和优先级都要一致：
// readCapped > readTimedOut > truncated > bodyClipped。
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatSize, truncateNotice } from '../frontend/js/format.js';

test('formatSize：缺失值写破折号', () => {
  assert.equal(formatSize(undefined), '—');
  assert.equal(formatSize(null), '—');
});

test('formatSize：B / KB / MB 三段边界', () => {
  assert.equal(formatSize(0), '0 B');
  assert.equal(formatSize(1023), '1023 B');
  assert.equal(formatSize(1024), '1.0 KB');
  assert.equal(formatSize(1536), '1.5 KB');
  assert.equal(formatSize(1024 * 1024 - 1), '1024.0 KB');
  assert.equal(formatSize(1024 * 1024), '1.0 MB');
  assert.equal(formatSize(1024 * 1024 * 1.5), '1.5 MB');
});

test('truncateNotice：没有响应或没触发任何截断时为空串', () => {
  assert.equal(truncateNotice(null), '');
  assert.equal(truncateNotice(undefined), '');
  assert.equal(truncateNotice({}), '');
  assert.equal(truncateNotice({ status: 200, bodyLimit: 1024, size: 100 }), '');
});

test('truncateNotice：读太大（readCapped）', () => {
  const text = truncateNotice({
    readCapped: true,
    bodyLimit: 1024,
    readLimit: 1024 * 1024,
    size: 2048,
  });
  assert.equal(text, '响应太大，只统计到 1.0 MB：界面显示开头 1.0 KB，后面的没再读。');
});

test('truncateNotice：读超时（readTimedOut）带秒数', () => {
  const text = truncateNotice({
    readTimedOut: true,
    readDeadline: 30,
    bodyLimit: 2048,
    size: 4096,
  });
  assert.equal(text, '读了 30 秒还没下完，已中止：界面只显示开头 2.0 KB（收到的部分 4.0 KB）。');
});

test('truncateNotice：读超时但没给时限时写「一」秒', () => {
  const text = truncateNotice({ readTimedOut: true, bodyLimit: 512, size: 0 });
  assert.equal(text, '读了 一 秒还没下完，已中止：界面只显示开头 512 B（收到的部分 0 B）。');
});

test('truncateNotice：界面只显示开头一段（truncated）', () => {
  const text = truncateNotice({ truncated: true, bodyLimit: 1024, size: 10000 });
  assert.equal(text, '响应体太大，这里只显示了开头的一部分（完整大小 9.8 KB）。');
});

test('truncateNotice：落盘时截过（bodyClipped）', () => {
  const text = truncateNotice({ bodyClipped: true, size: 2 * 1024 * 1024 });
  assert.equal(text, '这条记录只留了响应开头的一段（完整大小 2.0 MB），历史文件不能无限长。');
});

test('truncateNotice：同时命中多个原因时按固定优先级只报一条', () => {
  const all = { readCapped: true, readTimedOut: true, truncated: true, bodyClipped: true,
    bodyLimit: 1024, readLimit: 1024, readDeadline: 10, size: 2048 };
  assert.match(truncateNotice(all), /^响应太大/);

  const noCap = { readTimedOut: true, truncated: true, bodyClipped: true,
    bodyLimit: 1024, readDeadline: 10, size: 2048 };
  assert.match(truncateNotice(noCap), /^读了 10 秒/);

  const onlyTrunc = { truncated: true, bodyClipped: true, bodyLimit: 1024, size: 2048 };
  assert.match(truncateNotice(onlyTrunc), /^响应体太大/);

  const onlyClipped = { bodyClipped: true, size: 2048 };
  assert.match(truncateNotice(onlyClipped), /^这条记录只留了/);
});
