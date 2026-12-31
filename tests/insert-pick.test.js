// ---------------------------------------------------------------------------
// 选中补全候选之后的「当场重开」问题
//
// 代码补全插的是 request.path 这种「点 + 标识符」，插完依然满足触发条件，
// 如果照常响应 insertText 自己发的那次 input，下拉会在回车选中的同一刻又弹出来。
// 这里把 useVarInsert 挂到一个假输入框上，把那次 input 模拟出来钉住行为。
//
// 跑：npm test
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./vue-loader.mjs', import.meta.url);

// caret.js 量光标要靠 window / document 造镜像节点；测试里只给够它算数字的部分
globalThis.window = {
  innerWidth: 1200,
  innerHeight: 900,
  getComputedStyle: () => ({ lineHeight: '16px' }),
};
globalThis.document = {
  body: { appendChild() {}, removeChild() {} },
  createElement: () => ({
    style: {},
    textContent: '',
    appendChild() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, height: 16 }),
  }),
  execCommand() { return true; },
};

const { useVarInsert } = await import('../frontend/js/useVarInsert.js');
const { scriptEditorSuggest } = await import('../frontend/js/scriptsuggest.js');

/** 光标停在末尾的假 textarea；execCommand 会选中 setSelectionRange 记下的区间 */
function fakeEditor(initial) {
  const el = {
    value: initial,
    selectionStart: initial.length,
    scrollLeft: 0,
    scrollTop: 0,
    clientWidth: 400,
    clientHeight: 180,
    tagName: 'TEXTAREA',
    focus() {},
    setSelectionRange(from, to) {
      this._from = from;
      this._to = to;
      this.selectionStart = from;
      this.selectionEnd = to;
    },
    getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 180, height: 180, width: 400 }),
  };
  return el;
}

/** useVarInsert 的事件绑法：浏览器里 @input 直接把事件递给 onInput */
function mount(el, vars) {
  let onInput;
  const api = useVarInsert({
    getVars: () => vars,
    getHost: () => el,
    commit: (text) => { el.value = text; },
    multiline: true,
    getSuggest: () => scriptEditorSuggest(),
  });
  onInput = api.onInput;

  // 模拟 execCommand('insertText')：真浏览器在改完文本 / 光标后会同步发一次 input
  document.execCommand = (cmd, _ui, inserted) => {
    if (cmd !== 'insertText') return false;
    const from = el._from ?? el.selectionStart;
    const to = el._to ?? el.selectionStart;
    el.value = el.value.slice(0, from) + inserted + el.value.slice(to);
    el.selectionStart = from + inserted.length;
    onInput({ target: el });
    return true;
  };
  return api;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('选中成员补全后，insertText 自己那次 input 不该把下拉再弹开', async () => {
  const el = fakeEditor('request.pa');
  const api = mount(el, {});

  api.onInput({ target: el });
  assert.equal(api.suggest.open, true);
  assert.equal(api.suggest.items[0].label, 'path');

  api.pick(api.suggest.items[0]);
  await settle();

  assert.equal(el.value, 'request.path');
  assert.equal(el.selectionStart, 'request.path'.length);
  assert.equal(api.suggest.open, false, '回车选中后下拉应该收起来');
});

test('抑制只针对那一次插入，之后接着敲字照常弹', async () => {
  const el = fakeEditor('request.pa');
  const api = mount(el, {});

  api.onInput({ target: el });
  api.pick(api.suggest.items[0]);
  await settle();
  assert.equal(api.suggest.open, false);

  // 用户继续改光标前的那一段 —— 这是一次真正的输入，不能吞掉
  el.value = 'request.m';
  el.selectionStart = el.value.length;
  api.onInput({ target: el });

  assert.equal(api.suggest.open, true);
  assert.deepEqual(api.suggest.items.map((it) => it.label), ['method']);
});

test('get(\'\') 的光标落进引号里，仍由 afterPick 接着弹变量候选', async () => {
  const el = fakeEditor("env.ge");
  const api = mount(el, { token: 'abc' });

  api.onInput({ target: el });
  assert.equal(api.suggest.items[0].label, 'get');
  api.pick(api.suggest.items[0]);
  await settle();

  assert.equal(el.value, "env.get('')");
  assert.equal(el.selectionStart, 9);
  assert.equal(api.suggest.open, true, '引号里接着补变量名，这一步不能被吞掉');
  assert.deepEqual(api.suggest.items.map((it) => it.label), ['token']);
});
